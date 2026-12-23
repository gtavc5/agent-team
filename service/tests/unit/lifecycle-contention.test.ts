import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { it, expect } from "vitest";
import { testDirectory } from "./helpers/temp-directory";
import {
  LIFECYCLE_CHUNK_SIZE,
  readLifecycle,
  lifecycleWriter,
  type LifecycleRecord,
} from "../../src/session/lifecycle";
import { openPrivateDatabase, yaatLayout } from "../../src/storage/layout";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MARKERS: LifecycleRecord["marker"][] = ["stepStart", "firstDelta", "stepEnd"];

const rec = (i: number, at = 1_700_000_000_000 + i * 100): LifecycleRecord => ({
  turnId: `turn-${Math.floor(i / 6)}`,
  stepId: `step-${Math.floor(i / 3)}`,
  kind: "model",
  at,
  marker: MARKERS[i % 3],
  source: "pi",
  sessionId: "s1",
  ...(i % 3 === 2 ? { inferenceId: `inf-${i}`, model: "claude-sonnet-4-6" } : {}),
});

// These two journeys each open and commit over 1,000 SQLite writes on the runner filesystem.
const streamingTimeout = 30_000;

const writeAll = (dir: string, rows: LifecycleRecord[]) => {
  const write = lifecycleWriter({ dataDir: dir, workspaceId: "ws" }, "pi", () => "s1")!;
  // Keep a reader attached across the burst so SQLite doesn't tear down and recreate
  // the WAL on each write. Close it before measuring the checkpointed database.
  const { lifecycleFile, root } = yaatLayout(dir);
  using reader = openPrivateDatabase(lifecycleFile, undefined, root);
  for (const [index, { source: _s, sessionId: _sid, ...mark }] of rows.entries()) {
    write(mark);
    if (index === 0) reader.exec("SELECT 1 FROM lifecycle");
  }
};

function seedLegacyDb(dir: string, records: LifecycleRecord[]): string {
  const { stateDir, lifecycleFile } = yaatLayout(dir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  using db = new DatabaseSync(lifecycleFile);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE lifecycle (workspace TEXT NOT NULL, at INTEGER NOT NULL, identity TEXT NOT NULL, fact TEXT NOT NULL, UNIQUE (workspace, identity));
    CREATE INDEX lifecycle_workspace_time ON lifecycle(workspace, at);`);
  const ins = db.prepare("INSERT OR IGNORE INTO lifecycle VALUES(?,?,?,?)");
  db.exec("BEGIN");
  for (const r of records) {
    ins.run(
      "ws",
      r.at,
      JSON.stringify([r.source, r.sessionId, r.turnId, r.stepId, r.marker]),
      JSON.stringify(r),
    );
  }
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE);");
  return lifecycleFile;
}

it("waits for the initial exclusive schema transaction on the reader thread", async () => {
  const baseDir = testDirectory("stats-schema-");
  const dir = join(baseDir, "state");
  mkdirSync(dir);
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const {parentPort,workerData}=require('node:worker_threads');
 const db=new (require('node:sqlite').DatabaseSync)(workerData.file);
 db.exec('BEGIN EXCLUSIVE');parentPort.postMessage('locked');
 Atomics.wait(workerData.signal,0,0,2000);Atomics.wait(workerData.signal,0,1,20);db.close();`,
    { eval: true, workerData: { file: join(dir, "lifecycle.sqlite"), signal } },
  );
  try {
    await once(worker, "message");
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
    expect(readLifecycle(baseDir, "ws")).toEqual([]);
  } finally {
    await worker.terminate();
  }
});

it("retains a boundary after another writer holds the lifecycle database", async () => {
  const baseDir = testDirectory("stats-contention-");
  const write = lifecycleWriter({ dataDir: baseDir, workspaceId: "ws" }, "pi", () => "thread")!;
  const step = { turnId: "turn", stepId: "step", kind: "model" as const };
  write({ ...step, marker: "stepStart", at: 1 });
  {
    using db = new DatabaseSync(join(baseDir, "state", "lifecycle.sqlite"));
    db.exec("BEGIN IMMEDIATE");
    write({ ...step, marker: "firstDelta", at: 2 });
  }
  await expect
    .poll(() => readLifecycle(baseDir, "ws").map((m) => m.marker))
    .toEqual(["stepStart", "firstDelta"]);
});

it(
  "compacts streaming writes into zstd chunks, shrinks DB size, and preserves exact records",
  () => {
    const dir = testDirectory("stats-chunk-");
    const expected = Array.from({ length: LIFECYCLE_CHUNK_SIZE * 2 + 100 }, (_, i) => rec(i));
    writeAll(dir, expected);

    const file = yaatLayout(dir).lifecycleFile;
    using db = new DatabaseSync(file, { readOnly: true });
    const chunks = db
      .prepare("SELECT seq, payload FROM lifecycle_chunks WHERE workspace = 'ws' ORDER BY seq")
      .all() as Array<{ seq: number; payload: Uint8Array }>;
    expect(chunks.map((c) => c.seq)).toEqual([1, 2]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM lifecycle").get() as { n: number }).n).toBe(100);
    for (const { payload } of chunks) {
      expect(Buffer.from(payload.subarray(0, 4)).equals(ZSTD_MAGIC)).toBe(true);
      expect(JSON.parse(zstdDecompressSync(payload).toString("utf8"))).toHaveLength(
        LIFECYCLE_CHUNK_SIZE,
      );
    }
    expect(readLifecycle(dir, "ws")).toEqual(expected);
    expect(statSync(file).size).toBeLessThan(
      statSync(seedLegacyDb(testDirectory("stats-raw-"), expected)).size,
    );
  },
  streamingTimeout,
);

it("reads legacy DBs without lifecycle_chunks read-only and lazily compacts on next write", () => {
  const dir = testDirectory("stats-legacy-");
  const initial = Array.from({ length: LIFECYCLE_CHUNK_SIZE + 20 }, (_, i) => rec(i));
  const file = seedLegacyDb(dir, initial);

  expect(readLifecycle(dir, "ws")).toEqual(initial);
  {
    using ro = new DatabaseSync(file, { readOnly: true });
    expect(
      ro.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'lifecycle_chunks'").get(),
    ).toBeUndefined();
  }
  const extra = rec(initial.length);
  writeAll(dir, [extra]);
  using ro = new DatabaseSync(file, { readOnly: true });
  expect((ro.prepare("SELECT COUNT(*) AS n FROM lifecycle_chunks").get() as { n: number }).n).toBe(
    1,
  );
  expect((ro.prepare("SELECT COUNT(*) AS n FROM lifecycle").get() as { n: number }).n).toBe(21);
  expect(readLifecycle(dir, "ws")).toEqual([...initial, extra]);
});

it(
  "deduplicates across chunks, hot tail, and overflow, sorts out-of-order rows, and skips corrupt chunks",
  () => {
    const dir = testDirectory("stats-dedup-");
    const initial = Array.from({ length: LIFECYCLE_CHUNK_SIZE + 10 }, (_, i) => rec(i));
    const earlyChunk = rec(999_998, initial[0].at - 200);
    const more = Array.from({ length: LIFECYCLE_CHUNK_SIZE }, (_, i) => rec(initial.length + i));
    writeAll(dir, [
      ...initial,
      { ...initial[5], at: initial[5].at + 999_999 },
      earlyChunk,
      ...more,
      { ...initial[10], at: initial[10].at + 888_888 },
    ]);

    const overflowDir = yaatLayout(dir).lifecycleRecoveryDir("ws");
    mkdirSync(overflowDir, { recursive: true, mode: 0o700 });
    const earlyOverflow = rec(999_999, initial[0].at - 500);
    writeFileSync(
      join(overflowDir, "dup.json"),
      JSON.stringify({ ...initial[15], at: initial[15].at + 777_777 }),
    );
    writeFileSync(join(overflowDir, "early.json"), JSON.stringify(earlyOverflow));
    expect(readLifecycle(dir, "ws")).toEqual([earlyOverflow, earlyChunk, ...initial, ...more]);

    using rw = new DatabaseSync(yaatLayout(dir).lifecycleFile);
    rw.prepare("UPDATE lifecycle_chunks SET payload = ? WHERE workspace = 'ws' AND seq = 1").run(
      Buffer.from([0, 1]),
    );
    const surviving = new Set(readLifecycle(dir, "ws").map((r) => r.turnId));
    expect(
      [earlyOverflow.turnId, earlyChunk.turnId, more.at(-1)!.turnId].every((id) =>
        surviving.has(id),
      ),
    ).toBe(true);
  },
  streamingTimeout,
);
