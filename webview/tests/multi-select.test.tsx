import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { prepareAnnotations } from "../src/composer/annotationSend";
import { useMessagePicks } from "../src/composer/useMessagePicks";
import { ComposerDraftStore } from "../src/composer/draftStore";
import { ServerClient } from "../src/state/serverClient";
import { agent, workspace } from "./helpers/fixtures";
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

  it("isolates trailing instructions from quoted selections and recipient mentions", () => {
    const picks = [mk(1, "Preview"), mk(2, "Branch")];
    const note = "这两个位置是不是没对齐？不要修改。";
    const output = formatPicksMessage(picks, note);
    expect(output).toMatch(/\[1\][\s\S]*> Preview[\s\S]*\[2\][\s\S]*> Branch/);
    expect(output.endsWith(note)).toBe(true);
    expect(output.split(note)).toHaveLength(2);
    for (const selection of [picks, picks.slice(0, 1)]) {
      const bare = formatPicksMessage(selection, "@Bob");
      expect(bare.startsWith("@Bob\n")).toBe(true);
      expect(bare.endsWith(`> ${selection.at(-1)!.markdown}`)).toBe(true);
    }
    expect(formatPicksMessage([], note)).toBe(note);
  });

  it("protects the recipient from mentions inside quoted content", async () => {
    const agents = [
      agent("a", { name: "Alice" }),
      agent("b", { name: "Bob Smith", isDefault: false }),
    ];
    const picks = [mk(1, "@media")];
    const prepare = async (target: string | null) =>
      (await prepareAnnotations(picks, "", agents, target)).text;
    expect(await prepare(null)).toMatch(/^@Alice\b/);
    const inline = await prepareAnnotations(
      picks,
      "please @bob review",
      [...agents, agent("c", { name: "Bob", isDefault: false })],
      null,
    );
    expect(inline.text).toMatch(/^@Bob\b/);
    expect(await prepare("b")).toMatch(/^@b\b/);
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

it("leaves selection shortcuts to focused controls while keeping them active on the page", () => {
  const client = new ServerClient({ mode: "replay" });
  const ws = workspace("first");
  const store = new ComposerDraftStore({
    workspaceId: ws.id,
    selectedWsId: { current: ws.id },
    hasComposer: true,
    sealed: false,
    sendMessage: client.sendMessage,
    cancelQueued: client.cancelQueued,
    showError: client.showError,
    setNotice: () => {},
    dismissSuggestions: () => {},
  });
  const { container } = render(
    <>
      <select>
        <option>Branch</option>
      </select>
      <button>Back</button>
      <a href="#branch">Branch</a>
    </>,
  );
  const host = { current: null };
  const { result } = renderHook(() => useMessagePicks(ws, store, [], host));
  act(() => result.current.enterPickMode());
  for (const control of container.querySelectorAll<HTMLElement>("button, select, a")) {
    control.focus();
    fireEvent.keyDown(control, { key: "2" });
    fireEvent.keyDown(control, { key: "b" });
    expect(result.current.activeIntent).toBe("ask");
    expect(result.current.boxArmed).toBe(false);
    control.blur();
  }
  fireEvent.keyDown(document.body, { key: "2" });
  fireEvent.keyDown(document.body, { key: "b" });
  expect(result.current.activeIntent).toBe("adopt");
  expect(result.current.boxArmed).toBe(true);
});
