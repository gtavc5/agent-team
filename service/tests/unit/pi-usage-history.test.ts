import { SessionManager } from "@earendil-works/pi-coding-agent";
import { testDirectory } from "./helpers/temp-directory";
import { recordedMessages } from "./helpers/pi-recordings";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { it, expect } from "vitest";
import { loadUsagePricing } from "../../src/config/config";
import { createPiBranchedSession } from "../../src/session/pi-storage";
import { queryUsage } from "../usage-fixtures";
import { withLedger } from "../../src/usage/ledger";
import { importPiFile } from "../../src/usage/pi-history";
import { syncPi } from "../../src/usage/sync";

const queue = recordedMessages("single-queue-order");
const users = queue.filter((message) => message.role === "user");
const replies = queue.filter((message) => message.role === "assistant");

function appendCacheUsage(session: SessionManager, kind = "cache_warm") {
  return session.appendUsage(kind, "anthropic", "claude-sonnet-4-5", {
    input: 0,
    output: 0,
    cacheRead: 50000,
    cacheWrite: 0,
    totalTokens: 50000,
    cost: { input: 0, output: 0, cacheRead: 0.015, cacheWrite: 0, total: 0.015 },
  });
}

it("imports Pi UsageEntry records of any kind once per native entry, even on cursor replay", () => {
  const base = testDirectory("pi-usage-entry-");
  const session = SessionManager.create(base, join(base, "logs/pi-sessions/workspace"));
  const id = session.getSessionId();
  const file = session.getSessionFile()!;
  session.appendMessage(users[0]);
  const first = appendCacheUsage(session);
  const offset = statSync(file).size;
  const second = appendCacheUsage(session, "extension-defined");
  truncateSync(file, statSync(file).size - 1);

  // An older importer advanced past the first complete UsageEntry without recording it.
  const stat = statSync(file, { bigint: true });
  withLedger(base, (db) =>
    db.prepare("INSERT INTO pi_cursor VALUES(?,?,?,0)").run(id, `${stat.dev}:${stat.ino}`, offset),
  );
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toHaveLength(1); // The trailing entry has no newline yet.
  appendFileSync(file, "\n{broken-json\n");
  expect(syncPi(base)).toBe(1);
  expect(syncPi(base)).toBe(1); // Partial coverage latches after a corrupt complete line.
  expect(queryUsage(base)).toHaveLength(2);
  withLedger(base, (db) => db.prepare("DELETE FROM pi_cursor WHERE session=?").run(id));
  expect(syncPi(base)).toBe(1);

  expect(queryUsage(base)).toEqual(
    [first, second].map((entry) => ({
      id: JSON.stringify(["entry", id, entry.id]),
      source: "pi",
      sessionId: id,
      unit: "inference",
      timestamp: Date.parse(entry.timestamp),
      model: entry.model,
      channel: entry.provider,
      input: 0,
      output: 0,
      cacheRead: 50000,
      cacheWrite: 0,
      price: { kind: "api-equivalent", usd: 0.015 },
    })),
  );
});

it("imports fresh subagent usage with lineage, but not copied forks or symlinked runs", () => {
  const base = testDirectory("pi-subagent-usage-");
  const parent = join(
    base,
    "logs/pi-sessions/ws-sample/native_00000000-0000-4000-9000-111111111111",
  );
  const run = join(parent, "child", "run-0");
  const id = "00000000-0000-7000-8000-111111111112";
  const write = (dir: string, sessionId: string) => {
    mkdirSync(dir, { recursive: true });
    const session = SessionManager.inMemory(dir, {
      id: sessionId,
      parentSession: `${parent}.jsonl`,
    });
    session.appendMessage(replies[0]);
    // Preserve a partial child export with no provider, model or response ID.
    const { role, timestamp, usage } = replies[0];
    const entry = { ...session.getEntries()[0], message: { role, timestamp, usage } };
    const records = [session.getHeader(), entry].map((row) => JSON.stringify(row));
    writeFileSync(join(dir, "session.jsonl"), records.join("\n") + "\n");
  };
  write(run, id);
  write(join(parent, "forks", "run-0"), "00000000-0000-7000-8000-111111111113");
  const outside = join(base, "unmanaged");
  write(outside, "00000000-0000-7000-8000-111111111114");
  symlinkSync(outside, join(parent, "child", "run-1"), "junction");
  expect(syncPi(base)).toBe(0);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toMatchObject([
    { source: "pi", sessionId: id, input: 399, output: 16, model: null },
  ]);
  expect(
    withLedger(base, (db) => db.prepare("SELECT workspace FROM usage_workspace").all()),
  ).toEqual([{ workspace: "ws-sample" }]);
});

function branchedParentAndFork(base: string) {
  const dir = join(base, "logs/pi-sessions/ws-sample");
  const parent = SessionManager.create(dir, dir);
  const parentId = parent.getSessionId();
  const parentFile = parent.getSessionFile()!;
  const first = parent.appendMessage(users[0]);
  parent.appendMessage(replies[0]);
  appendCacheUsage(parent);
  const leafId = parent.appendCompaction("summary", first, replies[0].usage.totalTokens);
  const fork = createPiBranchedSession({
    source: { file: parentFile, id: parentId },
    cwd: dir,
    leafId,
    targetDir: dir,
  });
  return { parentId, parentFile, fork, leafId };
}

it("counts a fork's inherited parent usage once, then its own turn", () => {
  const base = testDirectory("pi-fork-usage-");
  const { parentId, parentFile, fork, leafId } = branchedParentAndFork(base);
  expect(JSON.parse(readFileSync(fork.file, "utf8").split("\n")[0])).toMatchObject({
    id: fork.id,
    yaatInheritedEndId: leafId,
  });

  expect(syncPi(base)).toBe(0);
  const parentOnly = queryUsage(base);
  expect(parentOnly).toMatchObject([
    { source: "pi", sessionId: parentId, input: 399, output: 16 },
    { source: "pi", sessionId: parentId, cacheRead: 50000 },
  ]);
  expect(parentOnly.filter((o) => o.sessionId === fork.id)).toEqual([]);

  const session = SessionManager.open(fork.file);
  session.appendMessage(users[1]);
  session.appendMessage(replies[1]);
  expect(syncPi(base)).toBe(0);
  const withForkTurn = queryUsage(base);
  expect(withForkTurn).toHaveLength(3);
  expect(withForkTurn.filter((o) => o.sessionId === fork.id)).toMatchObject([
    { input: 424, output: 8 },
  ]);

  const fresh = testDirectory("pi-fork-usage-fresh-");
  const freshDir = join(fresh, "logs/pi-sessions/ws-sample");
  mkdirSync(freshDir, { recursive: true });
  copyFileSync(parentFile, join(freshDir, basename(parentFile)));
  copyFileSync(fork.file, join(freshDir, basename(fork.file)));
  expect(syncPi(fresh)).toBe(0);
  const replayed = queryUsage(fresh);
  expect(replayed.filter((o) => o.sessionId === parentId)).toHaveLength(2);
  expect(replayed.filter((o) => o.sessionId === fork.id)).toMatchObject([
    { input: 424, output: 8 },
  ]);
});

it("keeps a truncated fork cursor at zero until the inherited boundary is seen", () => {
  const base = testDirectory("pi-fork-truncated-");
  const { fork } = branchedParentAndFork(base);
  const lines = readFileSync(fork.file, "utf8").split("\n");
  const truncated = join(base, "truncated.jsonl");
  // EOF just after the user entry, before the inherited checkpoint.
  writeFileSync(truncated, lines.slice(0, 2).join("\n") + "\n");
  const result = withLedger(base, (db) => {
    const imported = importPiFile(db, loadUsagePricing(base), truncated, fork.id);
    const cursor = db
      .prepare("SELECT offset FROM pi_cursor WHERE session=?")
      .get(fork.id) as unknown as { offset: number } | undefined;
    const observations = db
      .prepare("SELECT COUNT(*) AS total FROM observations WHERE session=?")
      .get(fork.id) as unknown as { total: number };
    return {
      imported,
      offset: Number(cursor?.offset ?? -1),
      observations: Number(observations.total),
    };
  });
  expect(result).toEqual({ imported: false, offset: 0, observations: 0 });

  // Keep the same inode when completing the inherited prefix and appending the new turn.
  appendFileSync(truncated, lines.slice(2).join("\n"));
  const session = SessionManager.open(truncated);
  session.appendMessage(users[1]);
  session.appendMessage(replies[1]);
  const recovered = withLedger(base, (db) => {
    const imported = importPiFile(db, loadUsagePricing(base), truncated, fork.id);
    const cursor = db
      .prepare("SELECT offset,partial FROM pi_cursor WHERE session=?")
      .get(fork.id) as unknown as { offset: number; partial: number } | undefined;
    const facts = db
      .prepare("SELECT input, output FROM observations WHERE session=?")
      .all(fork.id)
      .map((row) => ({ input: Number(row.input), output: Number(row.output) }));
    return {
      imported,
      offset: Number(cursor?.offset ?? -1),
      partial: Number(cursor?.partial ?? -1),
      fileSize: statSync(truncated).size,
      observations: facts,
    };
  });
  expect(recovered.imported).toBe(true);
  expect(recovered.partial).toBe(0);
  expect(recovered.offset).toBe(recovered.fileSize);
  expect(recovered.observations).toEqual([{ input: 424, output: 8 }]);
});
