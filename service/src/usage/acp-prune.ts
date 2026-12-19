import { lstatSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { withStoreLock } from "../acp-provider/acp/store-lock";
import { writeAtomicJson } from "../storage/atomic-write";
import { privateDirectoryExists, removePrivateDirectory, yaatLayout } from "../storage/layout";
import { readBounded } from "../storage/regular";
import { readWorkspaceMetadata } from "../workspace/state";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const retentionMs = 7 * 86400_000;
type RegistryRow = Record<string, unknown> & { acpSessionId: string };

const isUuid = (v: unknown): v is string =>
  typeof v === "string" && v.length === 36 && uuid.test(v);

// Fail closed on corrupt, symlinked, hard-linked, or unrecognized registry files.
function readRegistry(file: string, root: string): RegistryRow[] | undefined {
  try {
    const parsed: unknown = JSON.parse(
      readBounded(file, 2 * 1024 * 1024, "Oversized registry", root).bytes.toString(),
    );
    if (!Array.isArray(parsed)) return;
    if (
      (parsed as unknown[]).some(
        (r) =>
          !r ||
          typeof r !== "object" ||
          Array.isArray(r) ||
          !isUuid((r as Record<string, unknown>).acpSessionId),
      )
    )
      return;
    return parsed as RegistryRow[];
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
}

function scanWorkspaces(baseDir: string, cutoff: number) {
  const archived = new Set<string>();
  const protectedAcp = new Set<string>();
  const protectedPi = new Set<string>();
  for (const ws of readWorkspaceMetadata(baseDir)) {
    if (typeof ws.archivedAt === "number" && ws.archivedAt > 0 && ws.archivedAt < cutoff) {
      archived.add(ws.id);
      continue;
    }
    for (const agent of ws.agents) {
      if (isUuid(agent?.session?.sessionId)) protectedPi.add(agent.session.sessionId.toLowerCase());
      for (const retired of agent?.retiredSessions ?? []) {
        if (isUuid(retired?.sessionId)) protectedPi.add(retired.sessionId.toLowerCase());
        for (const id of retired?.acpSessionIds ?? []) {
          if (isUuid(id)) protectedAcp.add(id.toLowerCase());
        }
      }
    }
  }
  return { archived, protectedAcp, protectedPi };
}

function unbindDecision(
  rows: readonly RegistryRow[],
  sessionLower: string,
  owner: string,
  cutoff: number,
  protectedPi: ReadonlySet<string>,
  otherPiWorkspace: StatementSync,
): "none" | "unbind" | "veto" {
  const matching = rows.filter((r) => r.acpSessionId.toLowerCase() === sessionLower);
  if (!matching.length) return "none";
  let boundPi: string | undefined;
  for (const row of matching) {
    if (
      typeof row.lastActive !== "number" ||
      !Number.isFinite(row.lastActive) ||
      row.lastActive >= cutoff
    )
      return "veto";
    if (!isUuid(row.piSessionId)) return "veto";
    const piLower = row.piSessionId.toLowerCase();
    if (
      (boundPi && boundPi !== piLower) ||
      protectedPi.has(piLower) ||
      otherPiWorkspace.get(row.piSessionId, owner)
    )
      return "veto";
    boundPi = piLower;
  }
  return "unbind";
}

export function pruneArchivedAcp(baseDir: string, ledger: DatabaseSync): void {
  // SQLite's Windows VFS opens DB handles without FILE_SHARE_DELETE. Releasing
  // the verification lock to delete would allow new usage to be written.
  if (process.platform === "win32") return;
  const layout = yaatLayout(baseDir);
  const cutoff = Date.now() - retentionMs;
  const { archived, protectedAcp, protectedPi } = scanWorkspaces(baseDir, cutoff);
  if (!archived.size) return;
  const dir = layout.acpConversationsDir;
  try {
    if (
      !privateDirectoryExists(layout.acpProfileDir, layout.root) ||
      !privateDirectoryExists(dir, layout.root)
    )
      return;
  } catch {
    return;
  }
  const initialRegistry = readRegistry(layout.acpSessionRegistry, layout.root);
  if (!initialRegistry) return;
  // Prune only sessions with a complete cursor and one verified owning workspace;
  // unlinked/orphaned DBs and brain dirs cannot prove usage completeness online.
  const candidates = ledger.prepare(`
    SELECT c.session, c.idx, min(w.workspace) AS owner FROM acp_cursor c
    JOIN usage_workspace w ON w.session=c.session COLLATE NOCASE AND w.source='acp'
    WHERE c.partial=0 GROUP BY c.session HAVING count(*)=1`);
  const acpOwner = ledger.prepare(
    `SELECT count(*) AS n, min(workspace) AS owner FROM usage_workspace
      WHERE source='acp' AND session=? COLLATE NOCASE`,
  );
  const otherPiWorkspace = ledger.prepare(
    `SELECT 1 FROM usage_workspace
      WHERE source='pi' AND session=? COLLATE NOCASE AND workspace<>? LIMIT 1`,
  );
  const fork = ledger
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acp_fork'")
    .get()
    ? ledger.prepare("SELECT inherited_through FROM acp_fork WHERE session=?")
    : undefined;
  const fact = ledger.prepare(
    `SELECT 1 FROM observations WHERE source='acp' AND session=? AND id=?
      AND timestamp IS NOT NULL AND model IS NOT NULL`,
  );
  for (const { session, idx, owner } of candidates.all()) {
    if (!isUuid(session) || typeof owner !== "string" || !archived.has(owner)) continue;
    const sessionLower = session.toLowerCase();
    if (protectedAcp.has(sessionLower)) continue;
    try {
      if (
        unbindDecision(
          initialRegistry,
          sessionLower,
          owner,
          cutoff,
          protectedPi,
          otherPiWorkspace,
        ) === "veto"
      )
        continue;
      const stem = join(dir, session);
      const files = [".db", ".db-wal", ".db-shm", ".meta"].map((s) => stem + s);
      const stats = files.map((f) => lstatSync(f, { throwIfNoEntry: false }));
      if (
        !stats[0] ||
        stats.some((s) => s && (!s.isFile() || s.nlink !== 1 || s.mtimeMs >= cutoff)) ||
        lstatSync(stem + ".db-journal", { throwIfNoEntry: false })
      )
        continue;
      const inherited = fork?.get(session)?.inherited_through ?? -1;
      if (
        typeof idx !== "number" ||
        typeof inherited !== "number" ||
        !Number.isSafeInteger(inherited) ||
        inherited < -1 ||
        inherited > idx
      )
        continue;
      const complete = (db: DatabaseSync) => {
        if (db.prepare("SELECT max(idx) AS tail FROM gen_metadata").get()?.tail !== idx)
          return false;
        for (const row of db.prepare("SELECT idx FROM gen_metadata").iterate()) {
          if (typeof row.idx !== "number" || !Number.isSafeInteger(row.idx) || row.idx < 0)
            return false;
          if (row.idx > inherited && !fact.get(session, String(row.idx))) return false;
        }
        return true;
      };
      {
        // A write-capable WAL connection can checkpoint on close even after a veto.
        using reader = new DatabaseSync(files[0], { readOnly: true });
        if (!complete(reader)) continue;
      }
      // Keep the exclusive lock through unlink. Filesystems that deny deleting an
      // open DB defer it to offline maintenance instead of reopening a writer race.
      using db = new DatabaseSync(pathToFileURL(files[0]).href + "?mode=rw");
      db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
      if (!complete(db)) continue;
      const current = lstatSync(files[0]);
      if (current.ino !== stats[0].ino || current.dev !== stats[0].dev || current.mtimeMs >= cutoff)
        continue;
      // Re-verify ownership and atomically unbind expired entries before mutating WAL or unlinking.
      if (!privateDirectoryExists(layout.acpProfileDir, layout.root)) continue;
      const cleared = withStoreLock(layout.acpSessionRegistry, () => {
        if (!privateDirectoryExists(layout.acpProfileDir, layout.root)) return false;
        const fresh = readRegistry(layout.acpSessionRegistry, layout.root);
        if (!fresh) return false;
        const own = scanWorkspaces(baseDir, cutoff);
        const row = acpOwner.get(session);
        if (
          !own.archived.has(owner) ||
          own.protectedAcp.has(sessionLower) ||
          row?.n !== 1 ||
          row.owner !== owner
        )
          return false;
        const decision = unbindDecision(
          fresh,
          sessionLower,
          owner,
          cutoff,
          own.protectedPi,
          otherPiWorkspace,
        );
        if (decision === "veto") return false;
        if (decision === "unbind") {
          writeAtomicJson(
            layout.acpSessionRegistry,
            fresh.filter((r) => r.acpSessionId.toLowerCase() !== sessionLower),
            () => {
              if (!privateDirectoryExists(layout.acpProfileDir, layout.root))
                throw Error("ACP profile directory changed");
            },
          );
        }
        return true;
      });
      if (!cleared) continue;
      // Switch a verified WAL to rollback mode under exclusive locking. SQLite
      // retires its own WAL/SHM and leaves a complete DB if any later removal fails.
      db.exec("COMMIT");
      if (db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") continue;
      for (const [i, file] of files.entries()) {
        if (!i) continue;
        const now = lstatSync(file, { throwIfNoEntry: false });
        if (!now) continue;
        const prior = stats[i];
        if (
          !prior ||
          !now.isFile() ||
          now.nlink !== 1 ||
          now.dev !== prior.dev ||
          now.ino !== prior.ino
        )
          throw Error("Conversation sidecar changed");
        unlinkSync(file);
      }
      unlinkSync(files[0]);
      const brainDir = join(layout.acpBrainDir, session);
      if (dirname(brainDir) === layout.acpBrainDir) {
        try {
          removePrivateDirectory(brainDir, layout.root);
        } catch {
          // Symlinked or inaccessible brain directories defer without affecting other sessions.
        }
      }
    } catch {
      // Missing files, SQLite locks and Windows sharing violations defer maintenance.
    }
  }
}
