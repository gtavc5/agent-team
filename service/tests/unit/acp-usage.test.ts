import {
  copyFileSync,
  existsSync,
  utimesSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { testDirectory } from "./helpers/temp-directory";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAcpSessionId } from "../../src/session/acp/checkpoint-reminder";
import { withLedger } from "../../src/usage/ledger";
import { syncAcp, syncSources } from "../../src/usage/sync";
import { queryUsage } from "../usage-fixtures";
import { type AcpUsageRow, discoverAcpUsageSources, readAcpUsage } from "../../src/usage/acp";

const piId = "00000000-0000-0000-0000-000000000001";
const otherPi = "00000000-0000-7000-8000-000000000002";
const acpId = "26e2c834-0000-0000-0000-000000000001";
const otherAcp = "be7d71fc-0000-0000-0000-000000000002";
const model = "gemini-4-neon-high";
const sensitive = "private-transcript-placeholder";

function varint(value: number | bigint): Buffer {
  const bytes = [];
  let remaining = BigInt(value);
  do {
    bytes.push(Number(remaining & 0x7fn) | (remaining > 127n ? 128 : 0));
    remaining >>= 7n;
  } while (remaining);
  return Buffer.from(bytes);
}

function scalar(field: number, value: number | bigint): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function nested(field: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
}

// Reconstructed from diagnostic fields only; no native database or transcript is copied.
function metadata(seconds: number, nanos: number, ...usage: Buffer[]): Buffer {
  return nested(
    1,
    nested(1, Buffer.from(sensitive)),
    nested(4, ...usage),
    nested(9, nested(4, scalar(1, seconds), scalar(2, nanos))),
    nested(21, Buffer.from(model)),
  );
}

let home: string;
let registry: string;
let conversations: string;

beforeEach(() => {
  home = testDirectory("acp-usage-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("AGENT_TEAM_BASE_DIR", join(home, ".yaat"));
  registry = join(home, ".yaat/state/pi-home/antigravity-acp-provider/sessions.json");
  const hostGemini = join(home, ".pi/agent/antigravity-acp-provider/gemini");
  conversations = join(hostGemini, "antigravity-acp/conversations");
  mkdirSync(dirname(registry), { recursive: true });
  mkdirSync(conversations, { recursive: true });
  symlinkSync(hostGemini, join(dirname(registry), "gemini"), "junction");
  writeRegistry([
    { piSessionId: piId, acpSessionId: acpId, acpModelId: "stale-model", cwd: sensitive },
    { piSessionId: otherPi, acpSessionId: otherAcp },
  ]);
});

afterEach(() => vi.unstubAllEnvs());

function writeRegistry(entries: unknown): void {
  writeFileSync(registry, JSON.stringify(entries));
}

function source(id = piId) {
  const discovery = discoverAcpUsageSources({ piSessionIds: [id] });
  if (discovery.status !== "ok" || discovery.sources.length !== 1)
    throw new Error("Missing source");
  return discovery.sources[0];
}

function createDb(id: string, rows: Array<[number, Buffer, number?]>): string {
  const path = join(conversations, `${id}.db`);
  using db = new DatabaseSync(path);
  db.exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
           CREATE TABLE transcript (text TEXT); INSERT INTO transcript VALUES ('${sensitive}');`);
  const insert = db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)");
  for (const [idx, blob, size = blob.length] of rows) insert.run(idx, blob, size);
  return path;
}

describe("discoverAcpUsageSources", () => {
  it("exposes only allowlisted Pi bindings, not registry content or unbound databases", () => {
    writeFileSync(join(conversations, "unbound.db"), sensitive);
    expect(discoverAcpUsageSources({ piSessionIds: [piId, "unbound"] })).toEqual({
      status: "ok",
      sources: [{ piSessionId: piId, acpSessionId: acpId }],
    });
    expect(readAcpUsage({ ...source() })).toEqual({ status: "invalid-source" });
  });

  it("rejects invalid and conflicting bindings for both consumers", () => {
    const binding = (piSessionId: string, acpSessionId: string) => ({ piSessionId, acpSessionId });
    const own = binding(piId, acpId);
    for (const entries of [
      [binding(piId, "../../secret")],
      [binding("invalid", acpId)],
      [own, binding(piId, otherAcp), own],
      [own, binding(otherPi, acpId.toUpperCase())],
    ]) {
      writeRegistry(entries);
      const ids = entries.map((row) => row.piSessionId);
      expect(discoverAcpUsageSources({ piSessionIds: ids })).toEqual({ status: "ok", sources: [] });
      for (const pi of ids)
        expect(readAcpSessionId(dirname(dirname(registry)), pi)).toBeUndefined();
    }
  });

  it("rejects invalid or oversized registries and reports missing files", () => {
    const discover = () => discoverAcpUsageSources({ piSessionIds: [piId] });
    for (const invalid of [sensitive, Buffer.alloc(2 * 1024 * 1024 + 1)]) {
      writeFileSync(registry, invalid);
      expect(discover()).toEqual({ status: "invalid-registry" });
    }
    rmSync(registry);
    expect(discover()).toEqual({ status: "missing" });
  });
});

describe("readAcpUsage", () => {
  function page(
    nextAfterIdx: number,
    rows: Partial<AcpUsageRow>[],
    { skippedRows = 0, hasMore = false } = {},
  ) {
    return { status: "ok", rows, nextAfterIdx, hasMore, skippedRows };
  }
  function counters(
    idx: number,
    timestampMs: number,
    tokens: Partial<Omit<AcpUsageRow, "idx" | "modelId" | "timestampMs">>,
  ) {
    return {
      idx,
      modelId: model,
      timestampMs,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      ...tokens,
    };
  }
  it("decodes and reopens native ACP counters once per bound session without pricing or exposing text", () => {
    const base = join(home, ".yaat");
    const sessions = join(base, "logs/pi-sessions/ws-sample");
    const parent = join(sessions, `sample_${piId}.jsonl`);
    const run = join(sessions, `sample_${piId}`, "child-run", "run-0");
    mkdirSync(run, { recursive: true });
    for (const [pi, acp, idx, input, output, cache] of [
      [piId, acpId, 1, 75065, 323, 0],
      [otherPi, otherAcp, 70, 23325, 207, 143166],
    ] as const) {
      const child = pi === otherPi;
      writeFileSync(
        child ? join(run, "session.jsonl") : parent,
        [
          { type: "session", version: 3, id: pi, parentSession: child ? parent : undefined },
          {
            type: "message",
            id: "assistant",
            message: {
              role: "assistant",
              api: "antigravity-acp",
              model,
              timestamp: 1795578754153,
              usage: { input, output, cacheRead: cache, cacheWrite: 0 },
            },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      const blob = metadata(
        1795578754,
        153589659,
        scalar(2, input),
        scalar(3, output),
        scalar(5, cache),
        scalar(9, 99),
        scalar(10, 99),
      );
      const file = createDb(acp, [[idx, blob]]);
      const before = readFileSync(file);
      expect(readAcpUsage(source(pi), { afterIdx: idx - 1 })).toEqual(
        page(idx, [
          counters(idx, 1795578754153, {
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cache,
          }),
        ]),
      );
      expect(readFileSync(file)).toEqual(before);
    }
    expect(syncSources(base)).toBe(0);
    const rows = queryUsage(base);
    expect(rows.map((row) => row.source)).toEqual(["acp", "acp"]);
    expect(rows.map((r) => r.price)).toEqual(Array(2).fill({ kind: "unpriced", usd: null }));
    const bindings = withLedger(base, (db) =>
      db
        .prepare(
          "SELECT session, workspace FROM usage_workspace WHERE source='acp' ORDER BY session",
        )
        .all(),
    );
    expect(bindings).toEqual(
      [acpId, otherAcp].map((session) => ({ session, workspace: "ws-sample" })),
    );
    expect(JSON.stringify(rows)).not.toContain(sensitive);
    expect(syncAcp(base)).toBe(0);
    expect(queryUsage(base)).toEqual(rows);
  });

  it("pages from idx zero, advancing over malformed, mismatched, or oversized rows", () => {
    createDb(acpId, [
      [8, Buffer.alloc(4 * 1024 * 1024 + 1)],
      [0, metadata(1, 0, scalar(4, 27))],
      [2, Buffer.from([10, 4, 2])],
      [3, metadata(1, 0, scalar(3, 1n << 53n))],
      [5, metadata(1, 0), 1],
      [10, nested(1, nested(4, scalar(2, 4)))],
    ]);
    const binding = source();
    expect(readAcpUsage(binding, { limit: 5 })).toEqual(
      page(8, [counters(0, 1000, { cacheWriteTokens: 27 })], { skippedRows: 4, hasMore: true }),
    );
    expect(readAcpUsage(binding, { afterIdx: 8, limit: 1 })).toMatchObject(
      page(10, [{ idx: 10, inputTokens: 4, timestampMs: null, modelId: null }]),
    );
    expect(readAcpUsage(binding, { afterIdx: 10 })).toEqual(page(10, []));
  });

  it("decodes agy acp rows written with size = 0 while still enforcing the blob size cap", () => {
    createDb(acpId, [
      [0, metadata(2, 0, scalar(2, 120), scalar(3, 45), scalar(5, 300)), 0],
      [1, Buffer.alloc(4 * 1024 * 1024 + 1), 0],
      [2, metadata(3, 0, scalar(2, 10)), 1],
    ]);
    expect(readAcpUsage(source())).toEqual(
      page(2, [counters(0, 2000, { inputTokens: 120, outputTokens: 45, cacheReadTokens: 300 })], {
        skippedRows: 2,
      }),
    );
  });

  it("reports redacted errors without opening missing, symlinked, or invalid databases", () => {
    const binding = source();
    expect(readAcpUsage(binding, { limit: 101 })).toEqual({ status: "invalid-query" });
    expect(readAcpUsage(binding, { afterIdx: NaN })).toEqual({ status: "invalid-query" });
    expect(readAcpUsage(binding)).toEqual({ status: "missing" });
    const target = createDb(otherAcp, []);
    const path = join(conversations, `${acpId}.db`);
    symlinkSync(target, path);
    expect(readAcpUsage(binding)).toEqual({ status: "unavailable" });
    rmSync(path);
    writeFileSync(path, sensitive);
    expect(readAcpUsage(binding)).toEqual({ status: "unavailable" });
  });
});

describe("archived ACP pruning after ingestion", () => {
  it("requires an old archive, complete cursor, unlocked DB and released registry binding", () => {
    const base = join(home, ".yaat"),
      ws = "ws-sample";
    const sessions = join(base, "logs/pi-sessions", ws);
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `sample_${piId}.jsonl`),
      JSON.stringify({ type: "session", version: 3, id: piId }) + "\n",
    );
    const file = createDb(acpId, [[1, metadata(42, 0, scalar(2, 5))]]);
    const meta = file.slice(0, -3) + ".meta";
    writeFileSync(meta, "");
    const old = new Date(Date.now() - 40 * 86400_000);
    for (const f of [file, meta]) utimesSync(f, old, old);
    const cache = join(base, "cache");
    mkdirSync(join(cache, "workspaces"), { recursive: true });
    writeFileSync(join(cache, "index.json"), JSON.stringify({ workspaceIds: [ws] }));
    const archive = (archivedAt: number | null) =>
      writeFileSync(
        join(cache, "workspaces", ws + ".json"),
        JSON.stringify({ id: ws, archivedAt, agents: [] }),
      );
    archive(+old);
    expect(syncAcp(base)).toBe(0);
    expect(existsSync(file)).toBe(true);
    writeRegistry([]);
    archive(null);
    syncAcp(base);
    expect(existsSync(file)).toBe(true);
    archive(+old);
    for (const [partial, idx] of [
      [1, 1],
      [0, 0],
    ]) {
      withLedger(base, (db) =>
        db.prepare("UPDATE acp_cursor SET partial=?, idx=?").run(partial, idx),
      );
      syncAcp(base);
      expect(existsSync(file)).toBe(true);
    }
    withLedger(base, (db) => db.exec("UPDATE acp_cursor SET idx=1"));
    const locked = new DatabaseSync(file);
    locked.exec("BEGIN IMMEDIATE");
    try {
      syncAcp(base);
      expect(existsSync(file)).toBe(true);
    } finally {
      locked.close();
    }
    const other = createDb(otherAcp, []);
    const nonUuid = join(conversations, "unknown.db");
    writeFileSync(nonUuid, "");
    if (process.platform !== "win32") {
      symlinkSync(other, file + "-wal");
      syncAcp(base);
      expect(existsSync(file)).toBe(true);
      rmSync(file + "-wal");
    }
    // Copy a quiescent, committed WAL before its last connection checkpoints it.
    const staged = join(home, "staged.db");
    copyFileSync(file, staged);
    {
      using writer = new DatabaseSync(staged);
      writer.exec(
        "PRAGMA journal_mode=WAL; INSERT INTO gen_metadata SELECT 2,data,size FROM gen_metadata WHERE idx=1",
      );
      for (const suffix of ["", "-wal", "-shm"]) {
        copyFileSync(staged + suffix, file + suffix);
        utimesSync(file + suffix, old, old);
      }
    }
    const wal = readFileSync(file + "-wal");
    syncAcp(base);
    expect(readFileSync(file + "-wal")).toEqual(wal);
    writeRegistry([{ piSessionId: piId, acpSessionId: acpId }]);
    expect(syncAcp(base)).toBe(0);
    writeRegistry([]);
    const hostRegistry = join(home, ".pi/agent/antigravity-acp-provider/sessions.json");
    writeFileSync(hostRegistry, JSON.stringify([{ acpSessionId: acpId }]));
    syncAcp(base);
    expect(existsSync(file)).toBe(true);
    rmSync(hostRegistry);
    rmSync(registry);
    for (const f of [file, file + "-wal", file + "-shm"])
      if (existsSync(f)) utimesSync(f, old, old);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(syncAcp(base)).toBe(0);
      for (const f of [file, meta, file + "-wal", file + "-shm"]) expect(existsSync(f)).toBe(true);
    } finally {
      platform.mockRestore();
    }
    syncAcp(base);
    for (const f of [file, meta, file + "-wal", file + "-shm"])
      expect(existsSync(f)).toBe(process.platform === "win32");
    expect(existsSync(other)).toBe(true);
    expect(existsSync(nonUuid)).toBe(true);
    expect(syncAcp(base)).toBe(0);
  });
});
