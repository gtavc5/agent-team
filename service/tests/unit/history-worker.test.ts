// Exercise the bundled index worker and the SQL subprocess it calls.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Worker } from "worker_threads";
import { buildSync } from "esbuild";
import { historyMessage as msg, setupHistory } from "./helpers/history";
import type { SearchQuery } from "../../src/workspace/history-index";
import type { Message } from "../../src/workspace/types";

let out: string;
let workerFile: string;
beforeAll(() => {
  out = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-worker-build-"));
  workerFile = path.join(out, "history-worker.js");
  buildSync({
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node26",
    entryPoints: [path.resolve(__dirname, "../../src/workspace/history-worker.ts")],
    outfile: workerFile,
    logLevel: "silent",
  });
});
afterAll(() => fs.rmSync(out, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Internals = { workerFile: string; worker: Worker | null };

function setup() {
  const { history: threaded, save, openIndex } = setupHistory();
  const local = openIndex("index-local.db");
  const internals = threaded as unknown as Internals;
  internals.workerFile = workerFile;
  save("w1", history);
  return { threaded, local, save, worker: () => internals.worker };
}

async function withStartedWorker() {
  const fixture = setup();
  await fixture.threaded.search({ terms: ["zebra"], limit: 1 });
  return fixture;
}

const w1 = {
  id: "w1",
  name: "w",
  cwd: "/tmp",
  project: null,
  role: null,
  created_at: 1,
  last_active: 2,
  archived_at: null,
};

const history: Message[] = [
  msg("m1", "the zebra crossing", 1),
  msg("m2", "Found it.", 2, {
    events: [
      {
        kind: "tool_use",
        content: "**Bash** `ctest`",
        toolName: "Bash",
        toolUseId: "t1",
        toolResult: "ok 1\nFAILED zebra\nok 3",
      },
    ],
  }),
];

describe("the history index in its worker thread", () => {
  it("answers every kind of question as it does in-process, errors included", async () => {
    const { threaded, local, worker } = setup();
    const search: SearchQuery = { terms: ["zebra"], kinds: ["said", "tool_output"], limit: 10 };
    const hits = await threaded.search(search);
    expect(worker()).not.toBeNull();
    expect(hits).toEqual(await local.search(search));
    expect(hits.hits.map((h) => `${h.message} ${h.kind}`)).toEqual(["m2 tool_output", "m1 said"]);
    const [{ entry }] = hits.hits;
    expect(await threaded.read(entry, 2, 1)).toEqual(await local.read(entry, 2, 1));
    expect(await threaded.read(999, 1, 1)).toBeNull();
    expect(await threaded.entries("w1", ["m2"])).toEqual(await local.entries("w1", ["m2"]));
    expect(await threaded.sql("select count(*) as n from messages", [w1], 5)).toEqual({
      columns: ["n"],
      rows: [{ n: 2 }],
      truncated: false,
    });
    await expect(threaded.search({ terms: [], regex: "(", limit: 1 })).rejects.toThrow(
      "Invalid regular expression",
    );
    await expect(threaded.sql("drop table main.entries", [w1], 5)).rejects.toThrow("readonly");
    // Still answering after an error.
    expect((await threaded.search({ terms: ["crossing"], limit: 1 })).hits).toHaveLength(1);
  });

  it("kills an SQL query that runs too long, and answers the next", async () => {
    const { threaded, worker } = await withStartedWorker();
    const first = worker()!;
    const entriesReplied = new Promise<void>((r) => first.once("message", () => r()));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const slow = threaded.sql(
        "with recursive c(x) as (select 1 union all select x + 1 from c where x < 300000000) select count(*) as n from c",
        [w1],
        1,
      );
      const failed = expect(slow).rejects.toThrow("took longer than 20 s");
      // Wait until entries() finishes and sql() spawns the process with its 20s kill timer.
      await entriesReplied;
      while (vi.getTimerCount() === 0) await new Promise((r) => setImmediate(r));
      vi.advanceTimersByTime(20_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
    // Killed, not left to finish (that takes minutes).
    expect((await threaded.sql("select 1 as n", [w1], 1)).rows).toEqual([{ n: 1 }]);
    expect(worker()).toBe(first);
  }, 30_000);

  it("fails what a worker that stopped was asked, and starts a new one for the next question", async () => {
    const { threaded, worker } = setup();
    const pending = threaded.search({ terms: ["zebra"], limit: 1 });
    const first = worker()!;
    expect(first).not.toBeNull();
    const failed = expect(pending).rejects.toThrow("The history index stopped; ask again");
    await first.terminate();
    await failed;
    expect((await threaded.search({ terms: ["zebra"], limit: 5 })).hits).toHaveLength(2);
    expect(worker()).not.toBe(first);
  });

  it("reports worker memory without spawning an idle worker", async () => {
    const { threaded, worker } = setup();
    expect(await threaded.memoryUsage()).toEqual({ active: false, mode: "idle" });
    expect(worker()).toBeNull();

    await threaded.search({ terms: ["zebra"], limit: 1 });
    expect(worker()).not.toBeNull();

    const stats = await threaded.memoryUsage();
    expect(stats.active).toBe(true);
    expect(stats.mode).toBe("worker");
    expect(stats.memory?.heapUsed).toBeGreaterThan(0);
    expect(stats.v8?.usedHeapSize).toBeGreaterThan(0);
  });

  it("fails what is pending when closed", async () => {
    const { threaded } = await withStartedWorker();
    const pending = threaded.search({ terms: ["zebra"], limit: 1 });
    const failed = expect(pending).rejects.toThrow("The history index was closed");
    await threaded.close();
    await failed;
  });
});
