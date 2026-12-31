import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { describe, it, expect, vi, onTestFinished } from "vitest";
import * as fs from "fs";
import { DatabaseSync } from "node:sqlite";
import { childTrace, historyMessage as msg, setupHistory as setup } from "./helpers/history";
import { entriesOf, type SearchQuery } from "../../src/workspace/history-index";
import { HistoryService } from "../../src/workspace/history-service";
import { sidebarHits } from "../../src/server/palette-search";
import { historyIndexFile, historyOf } from "../../src/workspace/state";
import { summarizeResidentMessage } from "../../src/workspace/summary";
import type { StreamEvent } from "../../src/session/types";

it("does not revive previously cancelled reviewer assignments when reopening history", () => {
  const { base, save } = setup();
  const review = { sessionId: "reviewer", mode: "report_challenge" as const, maxRounds: 2 };
  const scope = { assignmentId: "m1", taskIds: ["t2"], issueIds: [] };
  const cancelled = { ...scope, review, reviewCancelled: "user_stop" };
  const active = { ...scope, assignmentId: "m2", review };
  save("w1", [
    msg("m1", "Do t2", 1, { kind: "user", agentId: null, assignment: cancelled }),
    msg("m2", "Check t2", 2, { kind: "user", agentId: null, assignment: active }),
  ]);
  expect(
    historyOf(base)
      .load("w1")
      .map((m) => m.assignment),
  ).toEqual([scope, active]);
  expect(historyOf(base).loadMessage("w1", "m1")?.assignment).toEqual(scope);
});

it("restores background placement for older thinking rows before summarizing history", () => {
  const { base, save } = setup();
  // Anonymized projection excerpt, Dec 5, stream rows 5838–5843.
  const activity: StreamEvent = {
    kind: "thinking",
    content: "\n[Antigravity tool: Running view_file — in_progress]\n",
    durationMs: 65,
    contentOffset: 7,
  };
  save("w1", [msg("m1", "当前测试/生产比为 `1:1`。", 1, { events: [activity] })]);
  expect(historyOf(base).load("w1")[0].events).toEqual([
    { ...activity, backgroundToolActivity: true },
  ]);
});

it("protects full rows in history.db from summary writes and point-reads single messages", () => {
  const { base } = setup();
  const db = historyOf(base);
  const full = msg("m1", "done", 1, {
    events: [
      {
        kind: "tool_use",
        content: "**Bash**\nrun",
        toolName: "Bash",
        toolUseId: "t1",
        toolResult: "full-output",
      },
      { kind: "thinking", content: "full-thinking" },
    ],
  });
  const second = msg("m2", "second", 2);
  expect(db.save("w1", [full, second], "all")).toBe(true);

  const summary = summarizeResidentMessage(full);
  expect(summary.detail).toBe("summary");

  // Full-table save ("all") skips read-only summaries without overwriting or deleting them.
  expect(db.save("w1", [summary, second], "all")).toBe(false);
  expect(db.loadMessage("w1", "m1")).toEqual(full);
  expect(db.loadMessage("w1", "missing")).toBeUndefined();

  // Marking a summary dirty or saving a brand-new summary fails fast.
  expect(() => db.save("w1", [summary, second], new Set(["m1"]))).toThrow(
    /Refusing to overwrite full message with summary/,
  );
  const brandNew = summarizeResidentMessage(
    msg("m3", "new", 3, { events: [{ kind: "thinking", content: "secret" }] }),
  );
  expect(() => db.save("w1", [summary, second, brandNew], "all")).toThrow(
    /Refusing to persist summary-only message/,
  );
  // Original full rows survive the rolled-back failed saves intact.
  expect(db.load("w1")).toEqual([full, second]);
});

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
function historySql(history: HistoryService, ...ids: string[]) {
  const sessions = ids.map((id) => ({ ...sqlSession, id }));
  return async (query: string) => (await history.sql(query, sessions, 20)).rows;
}

describe("the search index", () => {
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
    expect(await find(history, "zebra")).toEqual(["w1/m1"]);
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

it("keeps unchanged legacy JSON and hashes stable alongside compressed saves", async () => {
  const { base, history, save } = setup();
  const store = historyOf(base);
  const legacy = msg("legacy", "old 日本語");
  const other = msg("other", "new 日本語", Date.now());
  using db = new DatabaseSync(store.file);
  const json = JSON.stringify(legacy);
  const hash = (body: string) => createHash("sha1").update(body).digest("base64");
  db.prepare("insert into messages values ('s','legacy',0,1,'agent','done',?,?)").run(
    hash(json),
    json,
  );
  save("s", [legacy, other]);
  const rows = () => db.prepare("select body, hash from messages order by seq").all();
  expect(rows()[0]).toEqual({ body: json, hash: hash(json) });
  expect(zstdDecompressSync(rows()[1].body as Uint8Array).toString()).toBe(JSON.stringify(other));
  store.forget("s");
  expect(store.load("s")).toEqual([legacy, other]);
  expect(store.save("s", [legacy, other], "all")).toBe(false);
  expect(
    (await history.search({ terms: ["日本語"], limit: 5 })).hits.map((h) => h.message),
  ).toEqual(["other", "legacy"]);
  const edited = { ...legacy, content: "edited" };
  save("s", [edited, other]);
  expect(rows()[0].hash).toBe(hash(JSON.stringify(edited)));
  expect(zstdDecompressSync(rows()[0].body as Uint8Array).toString()).toBe(JSON.stringify(edited));
  expect(store.load("s")).toEqual([edited, other]);
});

it("demotes entries by age across mixed sessions without changing entry ids, calls or paging", async () => {
  const day = 86400_000;
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => clock.mockRestore());

  const { base, save, history } = setup();
  const t0 = now - 2 * day;
  const output = (id: string, ts: number, marker = "Zebra") =>
    msg(id, "sidebar prose", ts, {
      events: [
        {
          kind: "tool_use",
          toolName: "mcp__Run",
          content: "**Run** cat Über",
          toolResult: `before\n${marker} ςςς\nafter`,
        },
      ],
    });
  const olderMsgs = [output("cold", t0), output("older", t0 - 1, "zebra")];
  save("a", olderMsgs);
  save("b", [output("warm", now), output("interleaved", t0 - 1)]);
  const q = { terms: ["zebra"], kinds: ["tool_output"], limit: 20 } satisfies SearchQuery;
  const initial = await history.search(q);
  const ids = initial.hits.map((h) => h.entry);
  expect(initial.hits.map((h) => h.message)).toEqual(["warm", "cold", "interleaved", "older"]);
  using db = new DatabaseSync(historyIndexFile(base), { readOnly: true });
  const count = (source: string) => db.prepare(`select count(*) n from ${source}`).get()?.n;
  const fts = "entries_fts('zebra')";
  expect(count(fts)).toBe(4);
  const warm = db.prepare("select body from entry_bodies where id = ?").get(ids[0])!;
  expect(zstdDecompressSync(warm.body as Uint8Array).toString()).toBe("before\nZebra ςςς\nafter");

  // Advance +2d: t0 entries are now 4d old (tool_output >3d cold; said/tool_call <7d warm),
  // while "warm" in session b is 2d old (still warm). Appending a recent message to session a
  // must not keep its 4d-old tool_output warm.
  now += 2 * day;
  const recent = msg("recent", "recent", now);
  save("a", [...olderMsgs, recent]);
  expect(await history.search(q)).toEqual(initial);
  expect(count(fts)).toBe(1);
  expect(count("cold_chunks")).toBe(2);
  expect(count("entries where session='b' and chunk_id is null and kind='tool_output'")).toBe(1);
  expect(count("entries where session='b' and chunk_id is not null and kind='tool_output'")).toBe(
    1,
  );
  expect(count("entries where session='a' and chunk_id is null and kind='tool_call'")).toBe(2);
  expect(count("said_fts('sidebar')")).toBe(4);
  for (const [offset, entry] of ids.entries()) {
    const page = await history.search({ ...q, limit: 1, offset });
    expect(page.hits.map((h) => h.entry)).toEqual([entry]);
    expect(page.more).toBe(offset + 1 < ids.length);
    expect((await history.read(entry, 2, 2, 6))?.lines).toEqual(["ςςς", "after"]);
  }
  const find = async (over: Partial<SearchQuery>) =>
    (await history.search({ ...q, ...over })).hits.map((h) => h.message);
  expect(await find({ since: t0 + 1 })).toEqual(["warm"]);
  const scoped = { until: t0 + 1, sessions: ["a"], call: "über", tool: "run" };
  expect(await find({ ...scoped, terms: ["σσσ", "zebra"], depth: "main" })).toEqual([
    "cold",
    "older",
  ]);
  const exact = { caseSensitive: true };
  const regex = await find({ ...exact, terms: [], regex: "^Zebra" });
  expect(regex).toEqual(["warm", "cold", "interleaved"]);
  expect(await find(exact)).toEqual(["older"]);
  const or = { terms: [], clauses: [["σσσ", "Z"], ["nope"]], regex: "^zebra" };
  expect(await find({ ...or, limit: 2, offset: 1 })).toEqual(["cold", "interleaved"]);
  const context = await history.search({ ...q, sessions: ["a"], context: 1 });
  expect(context.hits[0].lines.map((l) => l.match)).toEqual([false, true, false]);
  expect(context.hits[0].call?.head).toBe("cat Über");
  expect(await sidebarHits(history, "sidebar", [{ id: "a", name: "a" }], 5)).toHaveLength(2);
  const sql = historySql(history, "a", "b");
  const grouped = "select kind,count(*) n,sum(lines) l from entries group by kind order by kind";
  expect(await sql(grouped)).toEqual([
    { kind: "said", n: 5, l: 5 },
    { kind: "tool_call", n: 4, l: 4 },
    { kind: "tool_output", n: 4, l: 12 },
  ]);
  const tools = "select tool,max(ts) t from entries where tool is not null group by tool";
  expect(await sql(tools)).toEqual([{ tool: "mcp__Run", t: t0 + 2 * day }]);
  const matches = "select rowid from entries_fts where entries_fts match 'zebra'";
  const texts = await sql(
    `select text from entries where id in (${matches}) order by ts desc,id desc`,
  );
  expect(texts.map((row) => row.text)).toEqual(
    initial.hits.map((h) => `before\n${h.lines[0].text}\nafter`),
  );
  const json = "select json_extract(body,'$.content') c from messages where id='cold'";
  expect(await sql(json)).toEqual([{ c: "sidebar prose" }]);

  // Advance +4d more: t0 entries are now 8d old (all kinds cold), "warm" is 6d old
  // (tool_output cold, tool_call/said still warm), and adding a fresh message never re-warms cold rows.
  now += 4 * day;
  save("a", [...olderMsgs, recent, msg("newest", "newest", now)]);
  expect(await history.search(q)).toEqual(initial);
  expect(count(fts)).toBe(0);
  expect(
    count("entries where session='a' and message in ('cold','older') and chunk_id is null"),
  ).toBe(0);
  expect(
    count("entries where session='b' and message='warm' and chunk_id is null and kind='tool_call'"),
  ).toBe(1);
  expect(count("said_fts('sidebar')")).toBe(4);
});

it("enforces 3d tool_output vs 7d other warm windows and prunes cold non-said formula_fts aliases", async () => {
  const day = 86400_000;
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => clock.mockRestore());

  const { base, save, history } = setup();
  const makeMsg = (id: string, ts: number) =>
    msg(id, `prose ${id} α → β \\to`, ts, {
      events: [
        { kind: "thinking", content: `thought ${id} ∑` },
        {
          kind: "tool_use",
          toolName: "Bash",
          content: `**Bash** \`calc ${id} ×\``,
          toolResult: `out ${id} ∇`,
        },
      ],
    });
  // Single active long-lived session with 1d (all warm), 5d (tool_output cold, others warm),
  // and 9d (all entries cold; said kept in said_fts + formula_fts).
  save("lead", [
    makeMsg("m9", now - 9 * day),
    makeMsg("m5", now - 5 * day),
    makeMsg("m1", now - 1 * day),
  ]);
  const palette = (query: string) =>
    sidebarHits(history, query, [{ id: "lead", name: "lead" }], 20, {
      palette: true,
      projectScoped: true,
    }).then((hits) => hits.map((h) => `${h.messageId}:${h.kind}`));

  expect(await palette("\\to")).toEqual(["m1:said", "m5:said", "m9:said"]);
  expect(await palette("\\nabla")).toEqual(["m1:tool_output"]);
  expect(await palette("\\sum")).toEqual(["m1:thinking", "m5:thinking"]);
  expect(await palette("\\times")).toEqual(["m1:tool_call", "m5:tool_call"]);

  // Direct non-palette search still finds cold entries across all ages.
  expect(
    (await history.search({ terms: ["out m5"], kinds: ["tool_output"], limit: 5 })).hits.map(
      (h) => h.message,
    ),
  ).toEqual(["m5"]);
  expect(
    (await history.search({ terms: ["out m9"], kinds: ["tool_output"], limit: 5 })).hits.map(
      (h) => h.message,
    ),
  ).toEqual(["m9"]);

  using db = new DatabaseSync(historyIndexFile(base), { readOnly: true });
  const formulaRows = () =>
    db
      .prepare(
        `select e.message, e.kind, e.chunk_id is not null as cold
         from entries e where e.id in (select rowid from formula_fts('"\\to"')
           union select rowid from formula_fts('"\\nabla"')
           union select rowid from formula_fts('"\\sum"')
           union select rowid from formula_fts('"\\times"'))
         order by e.message, e.kind`,
      )
      .all();
  expect(formulaRows()).toEqual([
    { message: "m1", kind: "said", cold: 0 },
    { message: "m1", kind: "thinking", cold: 0 },
    { message: "m1", kind: "tool_call", cold: 0 },
    { message: "m1", kind: "tool_output", cold: 0 },
    { message: "m5", kind: "said", cold: 0 },
    { message: "m5", kind: "thinking", cold: 0 },
    { message: "m5", kind: "tool_call", cold: 0 },
    { message: "m9", kind: "said", cold: 1 },
  ]);

  // Advance +3d so balance() demotes m1 tool_output (now 4d) and m5 non-tool_output (now 8d).
  now += 3 * day;
  expect(await palette("\\to")).toEqual(["m1:said", "m5:said", "m9:said"]);
  expect(await palette("\\nabla")).toEqual([]);
  expect(await palette("\\sum")).toEqual(["m1:thinking"]);
  expect(await palette("\\times")).toEqual(["m1:tool_call"]);
  expect(formulaRows()).toEqual([
    { message: "m1", kind: "said", cold: 0 },
    { message: "m1", kind: "thinking", cold: 0 },
    { message: "m1", kind: "tool_call", cold: 0 },
    { message: "m5", kind: "said", cold: 1 },
    { message: "m9", kind: "said", cold: 1 },
  ]);
  // Palette elsewhere counts must not double-count cold `said` rows matching both formula_fts and literal text.
  const fallback = await history.search({
    palette: true,
    terms: ["\\to"],
    kinds: ["tool_output"],
    limit: 5,
  });
  expect(fallback.hits).toEqual([]);
  expect(fallback.elsewhere).toEqual({ said: 3 });
});

it("preserves SQLite text comparison and UTF-8 boundaries in both tiers", async () => {
  const { save, history } = setup();
  for (const [id, ts] of [
    ["warm", Date.now()],
    ["cold", 1],
  ] as const)
    save(id, [msg("number", "123", ts), msg("cut", "\ud83dabc", ts)]);
  const result = await history.search({ terms: ["�abc"], limit: 10 });
  expect(result.hits.map((hit) => hit.session)).toEqual(["warm", "cold"]);
  const sql = historySql(history, "warm", "cold");
  const matches = "select count(*) n from entries_fts where entries_fts match";
  expect(await sql("select count(*) n from entries where text=123")).toEqual([{ n: 2 }]);
  expect(await sql(`${matches} '"�abc"'`)).toEqual([{ n: 2 }]);
  expect(await sql(`${matches} 'abc OR 123'`)).toEqual([{ n: 4 }]);
  const cold = historySql(history, "cold");
  expect(await cold(`${matches} 'abc'`)).toEqual([{ n: 1 }]);
});
