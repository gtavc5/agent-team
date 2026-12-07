import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { yaatLayout } from "../storage/layout";
import { join } from "node:path";
import { loadUsagePricing, type UsagePricingConfig } from "../config/config";
import { discoverAcpUsageSources, readAcpUsage } from "./acp";
import { insertObservation, maintainUsageLedger, withLedger } from "./ledger";
import { pruneArchivedAcp } from "./acp-prune";
import { importPiFile } from "./pi-history";
import {
  readPiSessionId,
  recordWorkspaceBinding,
  storedCodexWorkspaceBindings,
  verifiesPiSession,
} from "./workspace-bindings";

function entries(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

type ManagedPiSession = { file: string; workspaceId?: string | null; subagent?: boolean };

function managedSessions(baseDir: string): Map<string, ManagedPiSession> {
  const sessions = new Map<string, ManagedPiSession>();
  const root = yaatLayout(baseDir).piSessionsDir;
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return sessions;
  for (const dir of entries(root)) {
    if (!dir.isDirectory()) continue;
    const workspaceId = dir.name === "local" ? null : dir.name;
    const add = (id: string, file: string, subagent = false) => {
      const previous = sessions.get(id);
      // Conflicting managed directories prove no owner. Prefer the primary file over a copy.
      sessions.set(id, {
        ...(subagent && previous?.subagent === false ? previous : { file, subagent }),
        workspaceId:
          previous?.workspaceId === undefined || previous.workspaceId === workspaceId
            ? workspaceId
            : null,
      });
    };
    for (const file of entries(join(root, dir.name))) {
      const path = join(root, dir.name, file.name);
      if (file.isFile()) {
        const id = /_([0-9a-f-]{36})\.jsonl$/i.exec(file.name)?.[1];
        if (!id) continue;
        if (verifiesPiSession(path, id)) add(id, path);
        else if (!sessions.has(id)) sessions.set(id, { file: path });
      } else if (file.isDirectory() && /_[0-9a-f-]{36}$/i.test(file.name)) {
        // Fresh runs use <parent>/<run-id>/run-N/session.jsonl; fork exports do not.
        for (const runId of entries(path)) {
          if (!runId.isDirectory() || runId.name === "forks") continue;
          for (const run of entries(join(path, runId.name))) {
            if (!run.isDirectory() || !/^run-\d+$/.test(run.name)) continue;
            const child = join(path, runId.name, run.name, "session.jsonl");
            const id = readPiSessionId(child, true);
            if (id) add(id, child, true);
          }
        }
      }
    }
  }
  return sessions;
}

// Only bind Codex sessions that already emitted at least one ledger fact so unused workspace
// placeholders do not pollute `usage_workspace` cardinality checks.
function syncCodexWorkspaceBindings(baseDir: string): void {
  const bindings = storedCodexWorkspaceBindings(baseDir);
  if (!bindings.size) return;
  withLedger(baseDir, (db) => {
    const existing = db.prepare(`SELECT 1 FROM observations WHERE source='codex' AND session=?
      UNION ALL SELECT 1 FROM journey WHERE source='codex' AND session=? LIMIT 1`);
    for (const [sessionId, workspaceId] of bindings) {
      if (workspaceId && existing.get(sessionId, sessionId))
        recordWorkspaceBinding(db, "codex", sessionId, workspaceId);
    }
  });
}

export function syncSources(baseDir: string): number {
  const prices = loadUsagePricing(baseDir);
  maintainUsageLedger(baseDir, prices);
  syncCodexWorkspaceBindings(baseDir);
  const sessions = managedSessions(baseDir);
  return syncManagedPi(baseDir, sessions, prices) + syncManagedAcp(baseDir, sessions, prices);
}

export function syncPi(baseDir: string): number {
  return syncManagedPi(baseDir, managedSessions(baseDir), loadUsagePricing(baseDir));
}

function syncManagedPi(
  baseDir: string,
  sessions: Map<string, ManagedPiSession>,
  prices: UsagePricingConfig,
): number {
  if (!sessions.size) return 0;
  return withLedger(baseDir, (db) => {
    let incomplete = 0;
    for (const [id, { file, workspaceId, subagent }] of sessions) {
      try {
        if (!importPiFile(db, prices, file, id, subagent)) incomplete++;
        if (workspaceId) recordWorkspaceBinding(db, "pi", id, workspaceId);
      } catch {
        incomplete++;
      }
    }
    return incomplete;
  });
}

export function syncAcp(baseDir: string): number {
  return syncManagedAcp(baseDir, managedSessions(baseDir), loadUsagePricing(baseDir));
}

// Earlier cursors can point past valid inferences from an unsupported envelope.
const ACP_PARSER_GENERATION = 1;

function syncManagedAcp(
  baseDir: string,
  sessions: Map<string, ManagedPiSession>,
  prices: UsagePricingConfig,
): number {
  const discovery = discoverAcpUsageSources({
    dataDir: baseDir,
    piSessionIds: sessions.keys(),
  });
  if (discovery.status !== "ok" && discovery.status !== "missing") return 1;
  const sources = discovery.status === "ok" ? discovery.sources : [];
  return withLedger(baseDir, (db) => {
    let incomplete = 0;
    // A legacy writer can advance the cursor after a release rollback. Its new idx
    // no longer matches the decoder checkpoint, so the next upgrade replays it.
    const readCursor = db.prepare(`
      SELECT c.idx, c.partial, d.generation FROM acp_cursor c
      LEFT JOIN acp_cursor_decoder d ON d.session=c.session AND d.idx=c.idx
      WHERE c.session=?
    `);
    const writeCursor = db.prepare("INSERT OR REPLACE INTO acp_cursor VALUES (?,?,?)");
    const writeDecoder = db.prepare("INSERT OR REPLACE INTO acp_cursor_decoder VALUES (?,?,?)");
    for (const source of sources) {
      const session = source.acpSessionId;
      const workspaceId = sessions.get(source.piSessionId)?.workspaceId;
      if (workspaceId) recordWorkspaceBinding(db, "acp", session, workspaceId);
      const cursor = readCursor.get(session);
      let replay = Boolean(cursor && cursor.generation !== ACP_PARSER_GENERATION);
      let partial = !replay && Boolean(cursor?.partial);
      let afterIdx = replay ? -1 : Number(cursor?.idx ?? -1);
      // Commit in 16-row pages so large ACP backfills yield the SQLite write lock between pages
      // and advance `acp_cursor` atomically with inserted observations.
      while (true) {
        const page = readAcpUsage(source, { afterIdx, limit: 16 });
        if (page.status !== "ok") {
          partial = true;
          break;
        }
        if (page.nextAfterIdx === afterIdx && !replay) break;
        partial ||=
          page.skippedRows > 0 ||
          page.rows.some((row) => row.timestampMs === null || row.modelId === null);
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const row of page.rows)
            insertObservation(
              db,
              {
                source: "acp",
                sessionId: session,
                piSessionId: source.piSessionId,
                channel: "antigravity-acp",
                unit: "inference",
                id: String(row.idx),
                timestamp: row.timestampMs,
                model: row.modelId,
                input: row.inputTokens,
                cacheRead: row.cacheReadTokens,
                cacheWrite: row.cacheWriteTokens,
                output: row.outputTokens,
                price: { kind: "unpriced", usd: null },
              },
              prices,
            );
          const current = readCursor.get(session);
          const currentDecoder = current?.generation === ACP_PARSER_GENERATION;
          if (!currentDecoder || Number(current.idx) <= page.nextAfterIdx) {
            partial ||= currentDecoder && Boolean(current.partial);
            writeCursor.run(session, page.nextAfterIdx, Number(partial));
            writeDecoder.run(session, page.nextAfterIdx, ACP_PARSER_GENERATION);
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        replay = false;
        afterIdx = page.nextAfterIdx;
        if (!page.hasMore) break;
      }
      if (partial) incomplete++;
    }
    pruneArchivedAcp(baseDir, db);
    return incomplete;
  });
}
