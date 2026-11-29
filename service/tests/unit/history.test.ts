import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import { DatabaseSync } from "node:sqlite";
import { childTrace, historyMessage as msg, setupHistory as setup } from "./helpers/history";
import { entriesOf } from "../../src/workspace/history-index";
import { HistoryService, sidebarHits } from "../../src/workspace/history-service";
import { historyIndexFile, historyOf } from "../../src/workspace/state";
import type { StreamEvent } from "../../src/session/types";

describe("the sidebar's search", () => {
  const sessions = [
    { id: "w1", name: "clice" },
    { id: "w2", name: "new crash" },
  ];
  it("matches all words in visible text and not tools, system rows or child output", async () => {
    const { history, save } = setup();
    save("w1", [
      msg("m1", "parser crash", 100),
      msg("s1", "crash system", 999, { kind: "system" }),
    ]);
    save("w2", [
      msg("m2", "new crash", 200),
      msg("m3", "green", 300, {
        events: [
          { kind: "tool_use", content: "Read", toolResult: "crash" },
          childTrace("k", "look", [{ kind: "text", content: "the crash" }]),
        ],
      }),
    ]);
    for (const [query, ids, limit] of [
      ["CRASH", ["m2", "m1"]],
      ["crash", ["m2"], 1],
      ["crash parser", ["m1"]],
      ["crash nonexistent", []],
      ["new crash", ["m2"]],
      ["clice crash", ["m1"]],
      ["clice", []],
      ["   ", []],
    ] as const)
      expect(
        (await sidebarHits(history, query, sessions, limit ?? 50)).map((h) => h.messageId),
        query,
      ).toEqual(ids);
  });

  it("gives a short one-line snippet around the first match", async () => {
    const { history, save } = setup();
    save("w4", [msg("mL", `${"x".repeat(500)} needle here ${"y".repeat(500)}\nnext line`, 50)]);
    const [hit] = await sidebarHits(history, "needle", [{ id: "w4", name: "long" }], 5);
    expect(hit).toMatchObject({ workspaceId: "w4", workspaceName: "long", timestamp: 50 });
    expect(hit.snippet).toContain("needle");
    expect(hit.snippet).not.toContain("\n");
    expect(hit.snippet.length).toBeLessThan(120);
    expect(hit.snippet.startsWith("...")).toBe(true);
    expect(hit.snippet.endsWith("...")).toBe(true);
  });
});

it("indexes legacy tool inputs and strips terminal formatting from correlated outputs", () => {
  const events: StreamEvent[] = [
    {
      kind: "tool_use",
      content: "**Edit** `/a.cpp`\n```diff\n- x\n+ y\n```",
      toolInput: { tool: "Edit", file_path: "/a.cpp", old_string: "x", new_string: "y" },
    },
    { kind: "tool_use", content: "**Read** `/x`", toolUseId: "read" },
    { kind: "tool_result", content: "\x1b[31ma\x1b[0m\nb", toolUseId: "read" },
    { kind: "notice", content: "skill text", level: "skill" },
  ];
  const entries = entriesOf(msg("m", "Hello", 1, { events }));
  expect(entries.map((e) => [e.kind, e.tool, e.text])).toEqual([
    ["said", null, "Hello"],
    ["tool_call", "Edit", "/a.cpp\n- x\n+ y"],
    ["tool_call", "Read", "/x"],
    ["tool_output", "Read", "a\nb"],
  ]);
  expect(entries[entries[3].call!].tool).toBe("Read");
});

describe("the search index", () => {
  const sqlSession = {
    id: "w1",
    name: "one",
    cwd: "/tmp",
    project: null,
    role: null,
    created_at: 1,
    last_active: 3,
    archived_at: null,
  };
  const find = (history: HistoryService, word: string) =>
    history
      .search({ terms: [word], limit: 10 })
      .then((r) => r.hits.map((h) => `${h.session}/${h.message}`));

  it("follows the history: edits, removals, and a turn only once it is over", async () => {
    const { history, save, base } = setup();
    const turn = msg("m2", "still thinking about zebras", 2, { status: "streaming" });
    save("w1", [msg("m1", "zebra one", 1), turn]);
    expect(await find(history, "zebra")).toEqual(["w1/m1"]);
    save("w1", [msg("m1", "giraffe one", 1), { ...turn, status: "done" }]);
    expect(await find(history, "zebra")).toEqual(["w1/m2"]);
    expect(await find(history, "giraffe")).toEqual(["w1/m1"]);
    save("w1", [msg("m1", "giraffe one", 1)]);
    expect(await find(history, "zebra")).toEqual([]);
    historyOf(base).delete("w1");
    history.changed();
    expect(await find(history, "giraffe")).toEqual([]);
    // Private, its side files too.
    for (const f of [historyIndexFile(base), `${historyIndexFile(base)}-wal`]) {
      if (process.platform !== "win32") expect(fs.statSync(f).mode & 0o077).toBe(0);
    }
  });

  it("never gives an entry's number to another one", async () => {
    const { history, save } = setup();
    save("w1", [msg("m1", "zebra one", 1)]);
    const [{ entry }] = (await history.search({ terms: ["zebra"], limit: 1 })).hits;
    save("w1", [msg("m1", "zebra one, edited", 1), msg("m2", "zebra two", 2)]);
    expect(await history.read(entry, 1, 1)).toBeNull();
    const now = (await history.search({ terms: ["zebra"], limit: 5 })).hits.map((h) => h.entry);
    expect(now.every((n) => n > entry)).toBe(true);
  });

  it.each(["missing", "corrupt", "unversioned"])("rebuilds a %s derived index", async (kind) => {
    const { history, save, base } = setup();
    save("w1", [msg("m1", "zebra one", 1)]);
    expect(await find(history, "zebra")).toEqual(["w1/m1"]);
    await history.close();
    const file = historyIndexFile(base);
    if (kind === "corrupt") fs.writeFileSync(file, "not a database at all");
    else if (kind === "missing") fs.rmSync(file);
    else {
      using db = new DatabaseSync(file);
      db.exec("pragma user_version = 0");
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await find(history, "zebra")).toEqual(["w1/m1"]);
    log.mockRestore();
  });

  it("answers SQL read-only, a fresh connection each time, up to a number of rows", async () => {
    const { history, save } = setup();
    save("w1", [msg("m1", "one", 1), msg("m2", "two", 2), msg("m3", "three", 3)]);
    const w1 = sqlSession;
    const r = await history.sql("select message from entries order by ts", [w1], 2);
    expect(r).toEqual({
      columns: ["message"],
      rows: [{ message: "m1" }, { message: "m2" }],
      truncated: true,
    });
    await history.sql("detach database history", [w1], 5);
    expect((await history.sql("select count(*) as n from messages", [w1], 5)).rows).toEqual([
      { n: 3 },
    ]);
    // Only the sessions given.
    expect((await history.sql("select count(*) as n from messages", [], 5)).rows).toEqual([
      { n: 0 },
    ]);
    await expect(history.sql("drop table main.entries", [w1], 5)).rejects.toThrow("readonly");
  });

  it("times every call and task it was measured for, for SQL to add up", async () => {
    const { history, save } = setup();
    const events: StreamEvent[] = [
      { kind: "tool_use", content: "**Bash** `make`", toolName: "Bash", durationMs: 4200 },
      { kind: "tool_use", content: "**Bash** `ls`", toolName: "Bash", durationMs: 30 },
      { kind: "tool_use", content: "**Read** `/x`", toolName: "Read" },
      childTrace("b1", "sleep 6", [], { agentType: "shell", durationMs: 6000 }),
    ];
    save("w1", [msg("m1", "built", 1, { events })]);
    const w1 = sqlSession;
    const r = await history.sql(
      `select kind, tool, count(*) as n, sum(duration_ms) as ms from entries
       where kind in ('tool_call', 'subagent') group by kind, tool order by kind, tool`,
      [w1],
      10,
    );
    // A call from before it was measured counts, with no time.
    expect(r.rows).toEqual([
      { kind: "subagent", tool: "shell", n: 1, ms: 6000 },
      { kind: "tool_call", tool: "Bash", n: 2, ms: 4230 },
      { kind: "tool_call", tool: "Read", n: 1, ms: null },
    ]);
  });
});
