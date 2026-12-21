import { render } from "@testing-library/react";
import { CodeCard } from "../src/chat/CodeCard";
import { buildTextIndex, extractAnchorMarkdown } from "../src/composer/textInk";
import { describe, it, expect } from "vitest";
import {
  applyTextHighlight,
  formatPicksMessage,
  movePick,
  recolorPick,
  type PickItem,
} from "../src/composer/multiSelect";
describe("highlighter pure helpers", () => {
  const mk = (
    i: number,
    md: string,
    intent: PickItem["intent"] = "ask",
    author = "Alice",
  ): PickItem => ({
    key: `k${i}`,
    messageId: `m${i}`,
    blockPath: `c:0.${i}`,
    kind: "text",
    intent,
    author,
    markdown: md,
    preview: md,
  });

  const mkAnchorPick = (
    start: number,
    end: number,
    full: string,
    intent: PickItem["intent"],
  ): PickItem => {
    const exact = full.slice(start, end);
    return {
      key: `text:m1:${start}:${end}`,
      messageId: "m1",
      blockPath: null,
      kind: "text",
      intent,
      author: "Alice",
      markdown: exact,
      preview: exact,
      anchor: {
        messageId: "m1",
        start,
        end,
        exact,
        prefix: full.slice(Math.max(0, start - 24), start),
        suffix: full.slice(end, end + 24),
      },
    };
  };

  it("keeps quoted text and notes in their original language within English annotations", () => {
    const picks = [mk(1, "顶部"), mk(2, "工具栏", "fix"), mk(3, "方案", "adopt")];
    const note = "比较第一项和第二项";
    const output = formatPicksMessage(picks, note, undefined, "snapshot.json");
    for (const pick of picks) {
      expect(output).toContain(`> ${pick.markdown}`);
      expect(
        formatPicksMessage([pick], "", undefined, "snapshot.json").replace(pick.markdown, ""),
      ).not.toMatch(/\p{Script=Han}/u);
    }
    expect(output).toContain(note);
    expect(output.match(/\p{Script=Han}+/gu)?.sort()).toEqual(
      [...picks.map((p) => p.markdown), note].sort(),
    );
  });

  it("allows for imprecise selections and possible dictation without changing the user's limits", () => {
    const picks = [mk(1, "Preview"), mk(2, "Branch")];
    const note = "这两个位置是不是没对齐？不要修改。";
    const output = formatPicksMessage(picks, note);
    expect(output).toMatch(/\[1\][\s\S]*> Preview[\s\S]*\[2\][\s\S]*> Branch/);
    expect(output.endsWith(note)).toBe(true);
    expect(output).toMatch(/transcription/i);
    for (const selection of [picks, picks.slice(0, 1)]) {
      const bare = formatPicksMessage(selection, "@Bob");
      expect(bare).toMatch(/approximate/i);
      expect(bare).not.toMatch(/transcription|additional notes/i);
    }
    expect(formatPicksMessage([], note)).toBe(note);
  });

  it("groups by intent while retaining item numbers and an explicit recipient", () => {
    const output = formatPicksMessage(
      [mk(1, "@media"), mk(2, "proposal", "adopt"), mk(3, "typo", "fix")],
      "@Bob note",
      "Alice",
      "snapshot.json",
    );
    expect(output).toMatch(
      /^@Bob[\s\S]*\[2\][\s\S]*proposal[\s\S]*\[3\][\s\S]*typo[\s\S]*\[1\][\s\S]*@media[\s\S]*snapshot.json[\s\S]*note/,
    );
    expect(formatPicksMessage([mk(1, "@Bob")], "", "Alice")).toMatch(/^@Alice\b/);
  });
  it("merges same-intent overlaps and splits/replaces different-intent over-paints cleanly", () => {
    const full = "alpha beta gamma delta";
    const first = mkAnchorPick(0, 10, full, "ask"); // "alpha beta"
    const second = mkAnchorPick(6, 16, full, "ask"); // "beta gamma"
    const merged = applyTextHighlight([first], second);
    expect(merged).toHaveLength(1);
    expect(merged[0].anchor?.exact).toBe("alpha beta gamma");

    // Painting middle with coral ("fix") splits the amber highlight into left + right without stacking!
    const middleFix = mkAnchorPick(6, 10, full, "fix"); // "beta"
    const split = applyTextHighlight(merged, middleFix);
    expect(split.map((p) => [p.intent, p.anchor?.exact.trim()])).toEqual([
      ["ask", "alpha"],
      ["ask", "gamma"],
      ["fix", "beta"],
    ]);

    // Recoloring middleFix back to ask merges all three back into one clean span!
    const rejoined = recolorPick(split, middleFix.key, "ask");
    expect(rejoined).toHaveLength(1);
    expect(rejoined[0].intent).toBe("ask");
  });

  it("reorders picks cleanly without mutating the source array", () => {
    const list = [mk(1, "a"), mk(2, "b"), mk(3, "c")];
    expect(movePick(list, 1, -1).map((p) => p.key)).toEqual(["k2", "k1", "k3"]);
    expect(movePick(list, 1, 1).map((p) => p.key)).toEqual(["k1", "k3", "k2"]);
    expect(movePick(list, 0, -1)).toBe(list);
    expect(movePick(list, 2, 1)).toBe(list);
  });
});

it("quotes only selected source when a stroke ends inside a code card", () => {
  const { container, unmount } = render(
    <div className="message-content">
      <p>Pick here</p>
      <CodeCard label="HTML" lang="html" source="shown hidden-marker" preProps={{}}>
        <code>shown hidden-marker</code>
      </CodeCard>
    </div>,
  );
  const index = buildTextIndex(container)!;
  const result = extractAnchorMarkdown(index, 0, index.text.indexOf("shown") + 5);
  expect(result.markdown).toContain("shown");
  expect(result.markdown).not.toContain("hidden-marker");
  unmount();
});
