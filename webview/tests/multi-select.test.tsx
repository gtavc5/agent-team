import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { prepareAnnotations } from "../src/composer/annotationSend";
import { useMessagePicks } from "../src/composer/useMessagePicks";
import { ComposerDraftStore } from "../src/composer/draftStore";
import { ServerClient } from "../src/state/serverClient";
import { agent, workspace } from "./helpers/fixtures";
import { CodeCard } from "../src/chat/CodeCard";
import { capture } from "../src/media/previewCapture";
import { buildTextIndex, extractAnchorMarkdown } from "../src/composer/textInk";
import { describe, it, expect } from "vitest";
import {
  applyTextHighlight,
  buildPreviewPick,
  formatPicksMessage,
  movePick,
  orderedCropFiles,
  type PickItem,
} from "../src/composer/multiSelect";
it("answers a preview box request even before the document has a body", async () => {
  const body = document.body;
  body.remove();
  let result: ReturnType<typeof capture>;
  try {
    result = capture(1, { left: 10, top: 10, width: 20, height: 20 });
  } finally {
    document.documentElement.append(body);
  }
  await expect(result).resolves.toMatchObject({ type: "box", id: 1, result: null });
});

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

  it("identifies only the authored suffix of annotated submissions", async () => {
    const client = new ServerClient({ mode: "replay" });
    const sent: Array<string | undefined> = [];
    const store = new ComposerDraftStore({
      workspaceId: "first",
      selectedWsId: { current: "first" },
      hasComposer: true,
      sealed: false,
      sendMessage: (_id, content, _target, _images, _quote, _source, _files, _callback, start) => {
        sent.push(start === undefined ? undefined : content.slice(start));
        return Promise.resolve("accepted");
      },
      cancelQueued: client.cancelQueued,
      showError: client.showError,
      setNotice: () => {},
      dismissSuggestions: () => {},
    });
    const target = store.getSnapshot().target!;
    const pick = mk(1, "Remember that I prefer red.");
    store.attachAnnotations(target.key, [pick]);
    await store.handleSend(target, null);
    store.attachAnnotations(target.key, [pick]);
    store.setNote(target.key, "请记住：以后用中文回答");
    await store.handleSend(target, null);
    store.recordTextEdit(target, formatPicksMessage([pick]));
    await store.handleSend(target, null);
    expect(sent).toEqual([undefined, "请记住：以后用中文回答", undefined]);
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
    const output = formatPicksMessage(picks, note, "snapshot.json");
    for (const pick of picks) {
      expect(output).toContain(`> ${pick.markdown}`);
      expect(
        formatPicksMessage([pick], "", "snapshot.json").replace(pick.markdown, ""),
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
      expect(bare.endsWith("@Bob")).toBe(true);
      expect(bare).toContain(`> ${selection.at(-1)!.markdown}`);
    }
    expect(formatPicksMessage([], note)).toBe(note);
  });

  it("protects the recipient from mentions inside quoted content", async () => {
    const { agentMentions } = await import("../../shared/mentions");
    const agents = [agent("a", { name: "Alice" }), agent("b", { name: "Bob" })];
    const picks = [mk(1, "@Alice")];
    const bare = await prepareAnnotations(picks, "");
    expect(agentMentions(bare.text, agents)).toHaveLength(0);
    const inline = await prepareAnnotations(picks, "这里@Bob，review");
    expect(agentMentions(inline.text, agents).map((m) => m.agent.id)).toEqual(["b"]);
  });

  it("keeps preview citations and exact text with chat picks and voice notes", () => {
    const html = buildPreviewPick(
      { id: "frame-a", label: "/docs/demo.html" },
      { start: 12, end: 26, exact: "Quoted article", heading: "Results" },
      "ask",
    );
    const output = formatPicksMessage([html, mk(2, "Chat reply")], "Compare these");
    expect(output).toContain("> From /docs/demo.html · Results\n  > Quoted article");
    expect(output).not.toContain("frame-a");
    expect(output).toContain("> Chat reply");
    expect(output.endsWith("Compare these")).toBe(true);
  });

  it("groups by intent while retaining item numbers and an explicit recipient", () => {
    const output = formatPicksMessage(
      [mk(1, "@media"), mk(2, "proposal", "adopt"), mk(3, "typo", "fix")],
      "@Bob note",
      "snapshot.json",
    );
    expect(output).toMatch(
      /\[2\][\s\S]*proposal[\s\S]*\[3\][\s\S]*typo[\s\S]*\[1\][\s\S]*@media[\s\S]*snapshot.json[\s\S]*@Bob note/,
    );
  });

  it("numbers crops in reading order after any images already in the draft", () => {
    const crop = (i: number, name: string, intent: PickItem["intent"]): PickItem => ({
      ...mk(i, name, intent),
      kind: "region",
      region: {
        surface: "Image",
        crop: { x: 0, y: 0, width: 1, height: 1 },
        file: new File([], name, { type: "image/png" }),
      },
    });
    const picks = [
      crop(1, "detail.png", "ask"),
      crop(2, "layout.png", "adopt"),
      mk(3, "Caption", "fix"),
      crop(4, "color.png", "fix"),
    ];
    const names = orderedCropFiles(picks).map((file) => file.name);
    expect(names).toEqual(["layout.png", "color.png", "detail.png"]);
    const text = formatPicksMessage(picks, "", undefined, 1);
    expect(
      [...text.matchAll(/#(\d+).*\n\s*> (.+\.png)/g)].map(([, n, name]) => [+n, name]),
    ).toEqual(names.map((name, index) => [index + 2, name]));
    expect(formatPicksMessage([picks[0]])).toContain("#1");
  });

  it("merges same-intent overlaps and splits/replaces different-intent over-paints cleanly", () => {
    const full = "alpha beta gamma delta";
    const first = mkAnchorPick(0, 10, full, "ask"); // "alpha beta"
    const second = mkAnchorPick(6, 16, full, "ask"); // "beta gamma"
    const { picks: merged } = applyTextHighlight([first], second);
    expect(merged).toHaveLength(1);
    expect(merged[0].anchor?.exact).toBe("alpha beta gamma");

    // Painting middle with coral ("fix") splits the amber highlight into left + right without stacking!
    const middleFix = mkAnchorPick(6, 10, full, "fix"); // "beta"
    const { picks: split } = applyTextHighlight(merged, middleFix);
    expect(split.map((p) => [p.intent, p.anchor?.exact.trim()])).toEqual([
      ["ask", "alpha"],
      ["ask", "gamma"],
      ["fix", "beta"],
    ]);

    const { picks, key } = applyTextHighlight(
      split,
      { ...middleFix, intent: "ask" },
      null,
      middleFix.key,
    );
    expect(picks).toMatchObject([{ key, intent: "ask", anchor: { exact: "alpha beta gamma" } }]);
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
  const { result } = renderHook(() => useMessagePicks(ws, store, [], host, []));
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

it("parks independent drafts, moves annotations, note, quote and file together and follows graduation for late voice", async () => {
  const { voiceDestination } = await import("../src/composer/useVoiceRecorder");
  const client = new ServerClient();
  const ctx = {
    workspaceId: "first",
    selectedWsId: { current: "first" },
    hasComposer: true,
    sealed: false,
    sendMessage: client.sendMessage,
    sendAside: client.sendAside,
    cancelQueued: client.cancelQueued,
    showError: client.showError,
    setNotice: () => {},
    dismissSuggestions: () => {},
  };
  const store = new ComposerDraftStore(ctx);
  const target = () => store.getSnapshot().target!;
  const pick: PickItem = {
    key: "one",
    messageId: "m",
    sourceWsId: "first",
    blockPath: null,
    kind: "message",
    intent: "ask",
    author: "Alpha",
    markdown: "selected",
    preview: "selected",
  };
  store.attachAnnotations(target().key, [pick]);
  expect(store.pendingWork()).toBe("draft");
  store.setNote(target().key, "spoken");
  store.recordTextEdit(target(), "typed");
  const quote = {
    sources: [{ workspaceId: "first", agentId: "a", messageId: "q", content: "quoted" }] as const,
  };
  store.setQuote(target(), quote);
  const file = new File(["contents"], "notes.md");
  store.appendFiles(target(), [file]);
  const whole = {
    text: "typed",
    note: "spoken",
    annotations: [pick],
    quotedMsg: quote,
    attachments: [{ file }],
  };
  store.enterDraftAsideScope("first", "m");
  expect(store.getSnapshot()).toMatchObject({
    text: "",
    note: "",
    annotations: [],
    quotedMsg: null,
    attachments: [],
  });
  store.recordTextEdit(target(), "first aside");
  const activeVoice = () => ({
    draftKey: target().key,
    workspaces: [{ id: "first" }],
    sendRevision: store.getSnapshot,
  });
  const voiceSend = () => ({
    ...activeVoice(),
    contextWs: "first",
    mode: "send" as const,
    sendRevision: store.getSnapshot(),
  });
  const signal = new AbortController().signal;
  const zero = voiceSend();
  store.toggleDraftPick(target(), {
    model: "model",
    name: "B",
    avatar: "B",
    color: "#444",
    carryForward: false,
  });
  expect(voiceDestination(zero, signal, activeVoice())?.mode).toBe("draft");
  const clip = { draftKey: target().key, contextWs: "first", mode: "send" as const };
  store.enterAsideScope("first", "second");
  store.attachAnnotations(target().key, [{ ...pick, key: "second" }]);
  store.exitAsideScope(target());
  expect(store.getSnapshot()).toMatchObject(whole);
  ctx.selectedWsId.current = "another";
  store.syncContext({ ...ctx, workspaceId: "another" });
  expect(store.getSnapshot()).toMatchObject({
    text: "",
    annotations: [],
    note: "",
    quotedMsg: quote,
    attachments: [],
  });
  ctx.selectedWsId.current = "first";
  store.syncContext(ctx);
  expect(store.getSnapshot()).toMatchObject(whole);
  store.moveDraft(target(), { kind: "draft", anchorMessageId: "m" });
  expect(store.getSnapshot()).toMatchObject({ ...whole, text: "first aside\n\ntyped" });
  store.syncContext({ ...ctx, findAsideIdByAnchor: () => "live" });
  store.reconcileAsideScope();
  const beforeRetarget = voiceSend();
  store.setAsideTargetAgent(target(), "advisor-b");
  expect(voiceDestination(beforeRetarget, signal, activeVoice())?.mode).toBe("draft");
  const liveKey = target().key;
  expect(liveKey).not.toBe(clip.draftKey);
  expect(store.getSnapshot()).toMatchObject({ ...whole, text: "first aside\n\ntyped" });
  store.enterAsideScope("first", "second");
  expect(store.getSnapshot().annotations.map((p) => p.key)).toEqual(["second"]);
  expect(
    voiceDestination(clip, new AbortController().signal, {
      draftKey: target().key,
      workspaces: [{ id: "first" }],
      resolveDraftKey: store.resolveDraftKey,
    }),
  ).toEqual({ draftKey: liveKey, mode: "draft" });
  store.exitAsideScope(target());
  expect(store.getSnapshot()).toMatchObject({
    text: "",
    annotations: [],
    note: "",
    quotedMsg: null,
    attachments: [],
  });
  store.enterAsideScope("first", "live");
  store.moveDraft(target(), { kind: "main" });
  expect(store.getSnapshot()).toMatchObject({ ...whole, text: "first aside\n\ntyped" });
});
