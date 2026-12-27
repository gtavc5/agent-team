import { describe, it, expect } from "vitest";
import { historyMessage as msg, setupHistory as setup } from "./helpers/history";
import { sidebarHits } from "../../src/server/palette-search";
import { HistoryService } from "../../src/workspace/history-service";
import type { SearchQuery } from "../../src/workspace/history-index";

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

  it("keeps short scoped terms in prose, but finds equivalent formulae at original offsets", async () => {
    const { history, save } = setup();
    save("w", [
      msg("math", `${"∑".repeat(80)} ∇f`, Date.now(), {
        events: [{ kind: "tool_use", content: "Bash", toolResult: "xy ∇f ∑" }],
      }),
      msg("tex", "xy \\nabla f", Date.now() + 1),
    ]);
    const search = (query: string) =>
      sidebarHits(history, query, [{ id: "w", name: "alpha" }], 20, {
        palette: true,
        projectScoped: true,
      });
    expect((await search("alpha xy")).map((h) => h.messageId)).toEqual(["tex"]);
    expect((await search("\\sum")).map((h) => h.snippet)).toContain("xy ∇f ∑");
    for (const q of ["∇", "\\nabla"]) {
      const hits = await search(q);
      expect(hits.map((h) => h.snippet)).toEqual([
        "xy \\nabla f",
        expect.stringContaining("∇f"),
        "xy ∇f ∑",
      ]);
    }
  });
});
