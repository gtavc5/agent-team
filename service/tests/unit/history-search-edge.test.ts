// The search index's edges: paging over sessions searched apart (a word
// that is a session's name), and what a word or pattern matches.
import { describe, it, expect } from "vitest";
import { historyMessage as msg, setupHistory as setup } from "./helpers/history";
import { HistoryService } from "../../src/workspace/history-service";
import type { SearchQuery } from "../../src/workspace/history-index";

describe("a short word over many sessions", () => {
  it("finds the newest of the sessions asked for, as over a few", async () => {
    const { history, save } = setup();
    const sessions = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, name: `s${i}` }));
    for (const [i, s] of sessions.entries()) {
      save(s.id, [msg(`${s.id}-a`, "ok", i * 10), msg(`${s.id}-b`, "not this", i * 10 + 1)]);
    }
    save("other", [msg("other-a", "ok", 1000)]);
    const found = async (among: typeof sessions) =>
      (await history.searchNamed({ terms: ["ok"], limit: 5 }, among)).hits.map((h) => h.message);
    expect(await found(sessions)).toEqual(["s29-a", "s28-a", "s27-a", "s26-a", "s25-a"]);
    expect(await found(sessions.slice(0, 3))).toEqual(["s2-a", "s1-a", "s0-a"]);
  });
});

describe("searching sessions apart, a word being a session's name", () => {
  const sessions = [
    { id: "s1", name: "clice" },
    { id: "s2", name: "agent-team" },
    { id: "s3", name: "clice-extra" },
  ];
  it("pages through every group in one order, nothing skipped or repeated", async () => {
    const { history, save } = setup();
    save("s1", [msg("a", "crash one", 1), msg("c", "crash three", 3), msg("t1", "crash tie", 7)]);
    save("s2", [
      msg("b", "clice crash two", 2),
      msg("e", "clice crash five", 5),
      msg("x", "crash, not the name", 6),
      msg("t2", "clice crash tie", 7),
    ]);
    save("s3", [msg("d", "crash four", 4)]);
    const search = (limit: number, offset = 0) =>
      history.searchNamed({ terms: ["clice", "crash"], limit, offset }, sessions);
    const all = await search(50);
    const ids = all.hits.map((h) => h.message);
    expect(ids.slice(2)).toEqual(["e", "d", "c", "b", "a"]);
    expect(new Set(ids.slice(0, 2))).toEqual(new Set(["t1", "t2"]));
    expect(all.more).toBe(false);
    for (const limit of [1, 2, 3]) {
      const paged: string[] = [];
      for (let offset = 0; offset < ids.length; offset += limit) {
        const r = await search(limit, offset);
        paged.push(...r.hits.map((h) => h.message));
        expect(r.more).toBe(offset + limit < ids.length);
      }
      expect(paged, `limit ${limit}`).toEqual(ids);
    }
  });
});

describe("what a word or a pattern matches", () => {
  const find = async (history: HistoryService, q: Omit<SearchQuery, "limit">) =>
    (await history.search({ limit: 20, ...q })).hits.map((h) => h.message);

  function withText() {
    const s = setup();
    s.save("w", [
      msg("upper", "Ab cd\nTemplateResolver failed", 1),
      msg("lower", "ab cd\ntemplateresolver ok", 2),
      msg("quote", 'she said "hi" to std::vector<int> with -Wall (c++) a*b NEAR OR', 3),
      msg("de", "Überprüfung der Straße", 4),
      msg("multi", "FAILED: Parser.Partial\nok\nFAILED: Lexer.Other", 5),
    ]);
    return s;
  }

  it("matches short words, literal FTS syntax and Unicode in the requested case", async () => {
    const { history } = withText();
    for (const [terms, ids, caseSensitive] of [
      [["AB"], ["lower", "upper"]],
      [["Ab"], ["upper"], true],
      [
        ["ab", "TEMPLATERESOLVER"],
        ["lower", "upper"],
      ],
      [["ab", "templateresolver"], ["lower"], true],
      ...["ÜBERPRÜFUNG", "STRAßE", "üb"].map((term) => [[term], ["de"]] as const),
      ...['"hi"', "std::vector<int>", "-Wall", "(c++)", "a*b", "NEAR", "OR"].map(
        (term) => [[term], ["quote"]] as const,
      ),
    ] as const)
      expect(await find(history, { terms: [...terms], caseSensitive }), terms.join(" ")).toEqual(
        ids,
      );
  });

  it("an output by its call's text, letters beyond ASCII in any case", async () => {
    const { history, save } = setup();
    save("w", [
      msg("run", "", 1, {
        events: [
          {
            kind: "tool_use",
            toolName: "Bash",
            content: "**Bash**\n```bash\ncat Überblick.md\n```",
            toolResult: "inhalt der datei",
          },
        ],
      }),
    ]);
    expect(await find(history, { terms: ["inhalt"], call: "überBLICK" })).toEqual(["run"]);
    expect(await find(history, { terms: ["inhalt"], call: "Übersicht" })).toEqual([]);
  });

  it("a pattern with words: both must match, the lines shown are the pattern's", async () => {
    const { history } = withText();
    const r = await history.search({ terms: ["lexer"], regex: "^failed: \\w+\\.", limit: 5 });
    expect(r.hits.map((h) => [h.message, h.lines.map((l) => l.n), h.moreLines])).toEqual([
      ["multi", [1, 3], 0],
    ]);
    expect(await find(history, { terms: [], regex: "^failed:", caseSensitive: true })).toEqual([]);
    expect(await find(history, { terms: ["partial"], regex: "Lexer\\.Other$" })).toEqual(["multi"]);
  });
});
