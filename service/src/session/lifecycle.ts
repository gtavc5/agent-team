import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { writeAtomicJson } from "../storage/atomic-write";
import { yaatLayout, ensurePrivateDir, openPrivateDatabase } from "../storage/layout";
import { readRegularDirFilesUnderRoot, withReadOnlySqliteUnderRoot } from "../storage/regular";

export const LIFECYCLE_CHUNK_SIZE = 512;
const ZSTD_LEVEL = 3;

export interface LifecycleRecord {
  turnId: string;
  stepId: string;
  kind: "user" | "model" | "tool" | "compaction";
  at: number;
  marker:
    | "stepStart"
    | "firstDelta"
    | "stepEnd"
    | "toolStart"
    | "toolResult"
    | "compaction"
    | "nativeEntry";
  source: "pi" | "codex";
  sessionId?: string;
  trigger?: string;
  inferenceId?: string;
  piMessageKey?: string;
  piCompactionEntryId?: string;
  durationMs?: number;
  toolCallId?: string;
  model?: string;
  promptTokens?: number;
}

const identity = (f: LifecycleRecord) =>
  JSON.stringify([f.source, f.sessionId, f.turnId, f.stepId, f.marker]);

export function readLifecycle(baseDir: string, workspaceId: string): LifecycleRecord[] {
  const rows: LifecycleRecord[] = [];
  const seen = new Set<string>();
  const add = (row: unknown) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    const record = row as LifecycleRecord;
    const key = identity(record);
    if (!seen.has(key)) {
      seen.add(key);
      rows.push(record);
    }
  };
  for (const row of readStored(baseDir, workspaceId)) add(row);
  const layout = yaatLayout(baseDir);
  const overflow = layout.lifecycleRecoveryDir(workspaceId);
  try {
    readRegularDirFilesUnderRoot(
      layout.root,
      overflow,
      (name) => name.endsWith(".json"),
      (_name, bytes) => {
        try {
          add(JSON.parse(bytes.toString("utf8")));
        } catch {
          return;
        }
      },
      { maxFileBytes: 1024 * 1024 },
    );
  } catch {
    // Recovery overflow is best-effort; the stored rows are still returned below.
  }
  return rows.sort((a, b) => a.at - b.at);
}

function readStored(baseDir: string, workspaceId: string): LifecycleRecord[] {
  const { root, lifecycleFile: path } = yaatLayout(baseDir);
  try {
    return withReadOnlySqliteUnderRoot(root, path, (db) => {
      const tables = new Set(
        (
          db
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('lifecycle', 'lifecycle_chunks')",
            )
            .all() as Array<{ name: string }>
        ).map((row) => String(row.name)),
      );
      const rows: LifecycleRecord[] = [];
      if (tables.has("lifecycle_chunks")) {
        for (const { payload } of db
          .prepare("SELECT payload FROM lifecycle_chunks WHERE workspace = ? ORDER BY seq")
          .all(workspaceId) as Array<{ payload: unknown }>) {
          if (!(payload instanceof Uint8Array) || payload.byteLength === 0) continue;
          try {
            const parsed: unknown = JSON.parse(zstdDecompressSync(payload).toString("utf8"));
            if (Array.isArray(parsed)) rows.push(...(parsed as LifecycleRecord[]));
          } catch {
            continue;
          }
        }
      }
      if (tables.has("lifecycle")) {
        for (const { fact } of db
          .prepare("SELECT fact FROM lifecycle WHERE workspace = ? ORDER BY at, rowid")
          .all(workspaceId) as Array<{ fact: unknown }>) {
          rows.push(JSON.parse(String(fact)) as LifecycleRecord);
        }
      }
      return rows;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw error;
  }
}

function compactBatch(db: DatabaseSync, workspaceId: string): boolean {
  if (
    !db
      .prepare("SELECT 1 FROM lifecycle WHERE workspace = ? LIMIT 1 OFFSET ?")
      .get(workspaceId, LIFECYCLE_CHUNK_SIZE - 1)
  ) {
    return false;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const batch = db
      .prepare("SELECT rowid, fact FROM lifecycle WHERE workspace = ? ORDER BY at, rowid LIMIT ?")
      .all(workspaceId, LIFECYCLE_CHUNK_SIZE) as Array<{ rowid: number | bigint; fact: string }>;
    if (batch.length < LIFECYCLE_CHUNK_SIZE) {
      db.exec("ROLLBACK");
      return false;
    }
    const records = batch.map((row) => JSON.parse(String(row.fact)) as LifecycleRecord);
    const payload = zstdCompressSync(Buffer.from(JSON.stringify(records)), {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
    });
    db.prepare(
      `INSERT INTO lifecycle_chunks (workspace, seq, payload)
       VALUES (?, COALESCE((SELECT MAX(seq) FROM lifecycle_chunks WHERE workspace = ?), 0) + 1, ?)`,
    ).run(workspaceId, workspaceId, payload);
    const placeholders = batch.map(() => "?").join(",");
    db.prepare(`DELETE FROM lifecycle WHERE rowid IN (${placeholders})`).run(
      ...batch.map((row) => row.rowid),
    );
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if SQLite already aborted the transaction.
    }
    throw error;
  }
}

type Mark = Omit<LifecycleRecord, "source" | "sessionId">;

export function lifecycleWriter(
  config: { dataDir?: string; workspaceId?: string },
  source: LifecycleRecord["source"],
  session: () => string | null,
): ((mark: Mark, nativeSessionId?: string) => void) | undefined {
  const { dataDir, workspaceId } = config;
  if (!dataDir || !workspaceId) return;
  const layout = yaatLayout(dataDir);
  let initialized = false;
  let warned = false;
  let writes = 0;
  return (mark, nativeSessionId) => {
    const sessionId = nativeSessionId ?? session() ?? undefined;
    const fact: LifecycleRecord = { ...mark, source, sessionId };
    let inserted = false;
    try {
      using db = openPrivateDatabase(layout.lifecycleFile, undefined, layout.root);
      if (!initialized) {
        db.exec(`PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS lifecycle (
              workspace TEXT NOT NULL, at INTEGER NOT NULL, identity TEXT NOT NULL, fact TEXT NOT NULL,
              UNIQUE (workspace, identity)
            );
            CREATE INDEX IF NOT EXISTS lifecycle_workspace_time ON lifecycle(workspace, at);
            CREATE TABLE IF NOT EXISTS lifecycle_chunks (
              workspace TEXT NOT NULL, seq INTEGER NOT NULL, payload BLOB NOT NULL,
              PRIMARY KEY (workspace, seq)
            );`);
        initialized = true;
      }
      db.prepare("INSERT OR IGNORE INTO lifecycle VALUES(?,?,?,?)").run(
        workspaceId,
        mark.at,
        identity(fact),
        JSON.stringify(fact),
      );
      inserted = true;
      writes += 1;
      if (writes === 1 || writes >= LIFECYCLE_CHUNK_SIZE) {
        try {
          // Reset to 0 after compacting so a legacy backlog drains 1 chunk/write without blocking.
          writes = compactBatch(db, workspaceId) ? 0 : 1;
        } catch {
          // Compaction is best-effort: the event is already persisted in `lifecycle`.
          writes = 1;
        }
      }
    } catch {
      if (inserted) return;
      // Never wait for a SQLite writer on the stream thread. A separate atomic record
      // survives a process exit; stats readers union it by the same idempotency key.
      try {
        const dir = layout.lifecycleRecoveryDir(workspaceId);
        ensurePrivateDir(dir, layout.root);
        writeAtomicJson(join(dir, `${randomUUID()}.json`), fact);
      } catch {
        if (!warned) console.warn("[lifecycle] Could not persist session boundary");
        warned = true;
      }
    }
  };
}
