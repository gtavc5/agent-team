import { testDirectory } from "./helpers/temp-directory";
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, expect } from "vitest";
import { piUsage } from "../../src/session/usage-observation";
import { queryUsage, queryJourney } from "../usage-fixtures";
import { recordUsage, withLedger } from "../../src/usage/ledger";
import { syncPi } from "../../src/usage/sync";

it("joins live and persisted Pi evidence once, resuming after an incomplete line", () => {
  const base = testDirectory("pi-usage-");
  const id = "00000000-0000-4000-9000-111111111111";
  const folder = join(base, "logs", "pi-sessions", "workspace");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `sample_${id}.jsonl`);
  const msg = {
    role: "assistant",
    provider: "example",
    model: "fixture",
    responseId: "ref",
    timestamp: 100,
    usage: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4, cost: { total: 0.01 } },
  };
  const line = (v: unknown) => JSON.stringify(v) + "\n";
  writeFileSync(
    path,
    line({ type: "session", version: 3, id }) +
      line({ type: "message", id: "entry", message: msg }) +
      line({ type: "message", id: "entry2", message: { ...msg, responseId: undefined } }) +
      line({ type: "message", id: "acp", message: { ...msg, provider: "antigravity-acp" } }) +
      '{"type":"compact',
  );
  recordUsage(base, piUsage(id, msg)!);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toHaveLength(2);
  expect(queryJourney(base)).toEqual([]);
  appendFileSync(path, 'ion","id":"native-entry","timestamp":"2026-01-01T00:00:00Z"}\n');
  expect(syncPi(base)).toBe(0);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toHaveLength(2);
  expect(queryJourney(base)).toEqual([
    {
      source: "pi",
      sessionId: id,
      id: "native-entry",
      kind: "compaction",
      name: "Context compaction",
      timestamp: Date.UTC(2026, 0, 1),
    },
  ]);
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
    writeFileSync(
      join(dir, "session.jsonl"),
      [
        { type: "session", version: 3, id: sessionId, parentSession: `${parent}.jsonl` },
        {
          type: "message",
          id: "assistant",
          message: {
            role: "assistant",
            timestamp: 100,
            usage: { input: 20, output: 30, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
  };
  write(run, id);
  write(join(parent, "forks", "run-0"), "00000000-0000-7000-8000-111111111113");
  const outside = join(base, "unmanaged");
  write(outside, "00000000-0000-7000-8000-111111111114");
  symlinkSync(outside, join(parent, "child", "run-1"), "junction");
  expect(syncPi(base)).toBe(0);
  expect(syncPi(base)).toBe(0);
  expect(queryUsage(base)).toMatchObject([{ source: "pi", sessionId: id, input: 20, output: 30 }]);
  expect(
    withLedger(base, (db) => db.prepare("SELECT workspace FROM usage_workspace").all()),
  ).toEqual([{ workspace: "ws-sample" }]);
});
