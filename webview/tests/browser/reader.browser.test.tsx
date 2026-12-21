import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type {} from "@vitest/browser-playwright";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import journey from "../../../service/tests/corpus/anon-journey.jsonl?raw";
import { readTracePage } from "../../../shared/subagent-trace";
import { loadMath, MdBlock } from "../../src/chat/markdown";
import { EventItem } from "../../src/chat/messages";
import { collectSnapshot } from "../../src/dev/debugSnapshot";
import { TranscriptReader } from "../../src/viewport/transcriptReader";
import { buildFrames, DEMO_WS_ID, frameDelay, LAYOUT_TURN_ID } from "../../src/dev/replayFixture";
import type { Message, StreamEvent, Workspace } from "../../src/domain/client";
import { FakeSocket, initFrame, searchReply } from "../fakeSocket";
import {
  box,
  cleanupSocketApp,
  contentsRange,
  emulateMotion,
  emulateTouch,
  get,
  hits,
  hover,
  mountSocketApp,
  socketReceiver,
  styleOf,
  tapCenter,
} from "../helpers/appBrowserKit";
import { nextPaint, rowOffset, scrollGap, scrollTo, themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import { agent as makeAgent, message, subagentEvent, workspace } from "../helpers/fixtures";
import { Transcript } from "../helpers/transcriptBrowserKit";
import "../../src/fonts/sarasa-mono-sc/regular/result.css";
import "../../src/fonts/sarasa-mono-sc/bold/result.css";
import "../../src/styles.css";

const agent = makeAgent("a", { name: "Alice" });
const chat = workspace("w", { name: "Reader workspace", agents: [agent] });
const other = workspace("other", { name: "Other workspace", agents: [agent] });
const prompt = (index: number, fields: Partial<Message> = {}) =>
  message(`m${index}`, {
    timestamp: 1000 + index,
    content: `Reply ${index}\n\n${"A paragraph of work in progress. ".repeat(4)}`,
    ...fields,
  });
const quote = (index: number, messageId: string) =>
  prompt(index, {
    kind: "user",
    forwardRef: {
      messageId,
      fromAgent: agent.name,
      fromAvatar: agent.avatar,
      preview: "Quoted reply",
    },
  });
const row = (id: string) => get(`#msg-${id}`);
const history = (count: number, start = 0) =>
  Array.from({ length: count }, (_, i) => prompt(start + i));
const jump = () => page.getByRole("button", { name: "Jump to latest" }).query();
const enter = () => userEvent.keyboard("{Enter}");
const click = (element: Element) => page.elementLocator(element).click();
const bottom = (scroll: HTMLElement) => expect.poll(() => scrollGap(scroll)).toBeLessThanOrEqual(1);
async function scrollAndPaint(scroll: HTMLElement, top: number) {
  scrollTo(scroll, top);
  await nextPaint();
}
const fakeTimeouts = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
const advance = (ms: number) => void act(() => vi.advanceTimersByTime(ms));

function reconnect(sock: FakeSocket, workspaces: Workspace[]) {
  fakeTimeouts();
  act(() => sock.drop());
  advance(2000);
  vi.useRealTimers();
  const fresh = FakeSocket.instances.at(-1)!;
  expect(fresh).not.toBe(sock);
  act(() => {
    fresh.open();
    fresh.receive(initFrame(workspaces));
  });
  return fresh;
}

async function boot(width: number, theme: string, workspaces = [chat]) {
  await themedViewport(width, 844, theme);
  const { sock, view } = mountSocketApp(undefined, initFrame(workspaces));
  await document.fonts.ready;
  return { scroll: get(".messages"), sock, view, ...socketReceiver(sock, chat.id) };
}

async function chooseWorkspace(name: string) {
  if (innerWidth < 768) await page.elementLocator(get(".mobile-menu-btn")).click();
  await page.getByText(name, { exact: true }).click();
}

function expectVisibleRow(scroll: HTMLElement, id: string) {
  const bounds = box(scroll);
  const rect = box(row(id));
  expect(rect.top).toBeGreaterThanOrEqual(bounds.top - 1);
  expect(rect.bottom).toBeLessThanOrEqual(bounds.bottom + 1);
}

afterEach(async () => {
  cleanupSocketApp();
  document.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  await emulateMotion();
});

it("keeps the reader's anchor through keyboard resize and an older page", async () => {
  const { scroll, historyPage } = await boot(390, "dark");
  // The browser runner owns body; apply its production viewport height to our fixed host.
  scroll.closest<HTMLElement>("#root")!.style.height = "var(--app-height, 100dvh)";
  const vv = window.visualViewport!;
  const height = vi.spyOn(vv, "height", "get");
  const resize = async (h: number) => {
    height.mockReturnValue(h);
    vv.dispatchEvent(new Event("resize"));
    await nextPaint();
  };
  try {
    historyPage(chat.id, history(20, 20), { hasMore: true });
    await bottom(scroll);
    const fullHeight = scroll.clientHeight;
    const rail = get(".header-rail");
    expect(box(rail).height).toBeGreaterThan(0);
    await resize(innerHeight - 260);
    expect(box(rail).height).toBe(0);
    expect(scroll.clientHeight).toBeLessThan(fullHeight);
    await bottom(scroll);
    await resize(innerHeight);
    expect(box(rail).height).toBeGreaterThan(0);
    await scrollAndPaint(scroll, 0);
    const offset = rowOffset(scroll, row("m20"));
    get("textarea").focus({ preventScroll: true });
    await resize(innerHeight - 260);
    historyPage(chat.id, history(20), { before: 1020, hasMore: false });
    await nextPaint();
    expect(row("m19")).not.toBeNull();
    expect(Math.abs(rowOffset(scroll, row("m20")) - offset)).toBeLessThanOrEqual(2);
  } finally {
    height.mockRestore();
    vv.dispatchEvent(new Event("resize"));
    await nextPaint();
  }
});

const readerViewports = [
  { width: 1280, theme: "light" },
  { width: 390, theme: "dark" },
];

const tallReply = () =>
  Array.from({ length: 30 }, () => "Tall reply text. ".repeat(60)).join("\n\n");

it("retains a short history reader when widening clamps scroll before ResizeObserver", async () => {
  const { scroll, historyPage } = await boot(390, "light");
  scroll.style.overflowAnchor = "none";
  const messages = history(30);
  messages[13] = prompt(13, { content: tallReply() });
  historyPage(chat.id, messages, { hasMore: false });
  await bottom(scroll);
  const offset = () => rowOffset(scroll, row("m14"));
  await scrollAndPaint(scroll, scroll.scrollTop + offset() - 50);
  expect(offset()).toBeCloseTo(50, 0);
  const snapshot = collectSnapshot();
  const visibleRows = [...scroll.querySelectorAll<HTMLElement>("[data-transcript-row] > [id]")];
  const clone = new DOMParser().parseFromString(snapshot.html, "text/html");
  expect(clone.getElementById("msg-m14")).toBeTruthy();
  expect(clone.querySelector("[data-transcript-row]:empty")).toBeNull();
  expect(clone.getElementById(visibleRows[0].id)).toBeNull();
  for (const [edge, item] of [
    ["first", visibleRows[0]],
    ["last", visibleRows.at(-1)!],
  ] as const) {
    const saved = snapshot.elements.find(
      (e) => e.selector === `.messages :${edge}-transcript-item`,
    )!.rect;
    expect(saved.top).toBe(Math.round(box(item).top * 10) / 10);
    expect(saved.height).toBe(Math.round(box(item).height * 10) / 10);
  }
  window.addEventListener("resize", () => fireEvent.scroll(scroll), { once: true });
  await page.viewport(1280, 844);
  await nextPaint();
  expectVisibleRow(scroll, "m14");
  expect(box(row("m13")).bottom - box(scroll).top).toBeCloseTo(0, 0);
});

it("holds a mounted reader through the width-observer transaction", async () => {
  const messages = history(20);
  messages[0] = prompt(0, { content: "Width-sensitive reader text ".repeat(5) });
  const ws = workspace("resize-reader", { messages, messagesLoaded: true });
  const host = document.createElement("div");
  host.className = "messages";
  host.style.cssText =
    "position:fixed;inset:0 auto auto 0;width:800px;height:320px;overflow-anchor:none;z-index:10000";
  const content = document.createElement("div");
  content.className = "messages-content";
  for (const msg of messages) {
    const item = document.createElement("div");
    item.className = "message";
    item.id = `msg-${msg.id}`;
    item.dataset.transcriptRow = item.id;
    // Isolate the delta to m0's real two-line, 21px-per-line reflow.
    if (msg.id !== "m0") {
      item.style.height = "60px";
      item.style.overflow = "hidden";
    }
    const body = document.createElement("div");
    body.className = "message-body message-content";
    body.textContent = msg.content;
    item.append(body);
    content.append(item);
  }
  host.append(content);
  document.body.append(host);
  const reader = new TranscriptReader({
    appRef: { current: null },
    activeWsId: ws.id,
    activeWs: ws,
    connected: true,
    snapshotReady: true,
    connectionEpoch: 0,
    hasError: false,
    loadMessages: () => false,
    setNotice: () => {},
  });
  let detach = () => {};
  try {
    reader.messagesContainerRef.current = host;
    reader.selectWindow().content.current = content;
    detach = reader.attachHost();
    reader.onLayoutCommit();
    await nextPaint();
    // Settle setup geometry; the test resize below remains deliberately uncommitted.
    reader.selectWindow();
    reader.onLayoutCommit();
    await nextPaint();
    const anchor = row("m10");
    scrollTo(host, host.scrollTop + rowOffset(host, anchor) - 48);
    reader.onMessagesScrollTrack();
    await nextPaint();
    const anchored = rowOffset(host, anchor);
    expect(Math.abs(anchored - 48)).toBeLessThanOrEqual(3);
    const beforeHeight = box(row("m0")).height;
    const beforeWidth = content.clientWidth;
    host.style.width = "320px";
    await nextPaint();
    expect(content.clientWidth).toBeLessThan(beforeWidth);
    expect(box(row("m0")).height).toBeGreaterThan(beforeHeight + 3);
    expect(Math.abs(rowOffset(host, anchor) - anchored)).toBeLessThanOrEqual(3);
  } finally {
    detach();
    reader.dispose();
    host.remove();
  }
});

it.each([
  { width: 1280, theme: "light", closePending: false },
  { width: 390, theme: "dark", closePending: true },
])(
  "keeps the same reader through paging, detail, eviction and reconnect ($width)",
  async ({ width, theme, closePending }) => {
    const { scroll, sock, receive, historyPage } = await boot(width, theme, [chat, other]);
    // Exercise the application's anchor, not Chromium's native overflow correction.
    scroll.style.overflowAnchor = "none";
    const summary = {
      kind: "tool_use",
      toolName: "Bash",
      toolUseId: "reading-tool",
      content: "**Bash**",
      bodyLength: 2000,
      resultLength: 2000,
      contentOffset: 0,
    };
    // The anon-pilot long-history journey has a separate, real Hub/SQLite witness.
    // Here vary row heights and inject one inclusive page edge at the Browser seam.
    const messages = Array.from({ length: 415 }, (_, index) => {
      const i = index - 50;
      if (i === 364) return quote(i, "m160");
      if (i === 160)
        return prompt(i, {
          detail: "summary",
          events: [summary],
          content: "**Readable** detail anchor",
        });
      return prompt(i, {
        content: `Reply ${i}\n\n${"Variable-height reading text. ".repeat((index % 12) + 1)}`,
      });
    });
    const newest = width < 768 ? 25 : 50;
    async function serve(socket: FakeSocket, before?: number, since = 0) {
      const request = () =>
        socket
          .frames()
          .slice(since)
          .reverse()
          .find(({ type, workspaceId }) => type === "load_messages" && workspaceId === chat.id);
      await expect.poll(() => request()?.limit).toBe(before === undefined ? newest : 50);
      expect(request()?.before).toBe(before);
      const end =
        before === undefined ? messages.length : messages.findIndex((m) => m.timestamp === before);
      const start = Math.max(0, end - (before === undefined ? newest : 50));
      socketReceiver(socket).historyPage(
        chat.id,
        messages.slice(start, before === undefined ? end : end + 1),
        {
          before: before ?? null,
          hasMore: start > 0,
        },
      );
      await nextPaint();
      return messages[start];
    }
    const bounded = () =>
      expect(scroll.querySelectorAll("[data-transcript-row]").length).toBeLessThanOrEqual(45);
    const y = (id: string) => rowOffset(scroll, row(id));
    const hold = (id: string, prior: number) =>
      expect(Math.abs(y(id) - prior)).toBeLessThanOrEqual(3);
    let oldest = await serve(sock);
    await bottom(scroll);

    async function prepend(socket: FakeSocket) {
      const since = socket.frames().length;
      scrollTo(scroll, 0);
      const previous = oldest;
      const before = y(previous.id);
      oldest = await serve(socket, previous.timestamp, since);
      hold(previous.id, before);
      bounded();
    }
    for (let i = 0; i < 7; i++) await prepend(sock);
    const latest = async () => {
      fireEvent.click(jump()!);
      await bottom(scroll);
      expect(row("m364")).not.toBeNull();
    };
    await latest();
    expect(row("m160")).toBeNull();
    get("#msg-m364 .forward-ref").focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(row("m160"));
    expectVisibleRow(scroll, "m160");
    bounded();

    const anchor = "m162";
    await scrollAndPaint(scroll, scroll.scrollTop + y(anchor) + 9);
    const anchored = y(anchor);
    const steps = () => get<HTMLButtonElement>("#msg-m160 .step-header button");
    fireEvent.click(steps());
    expect(sock.frames("load_message_details")).toEqual([
      expect.objectContaining({ messageId: "m160", workspaceId: chat.id }),
    ]);
    // While the large reply is still in flight, keep the reader's last choice.
    const result = get("#msg-m160 .btn-diff");
    fireEvent.click(result);
    expect(result.getAttribute("aria-busy")).toBe("true");
    if (closePending) fireEvent.click(result);
    const content = "**Bash**\n```bash\n" + "echo sample\n".repeat(50) + "```";
    receive({
      type: "message_details",
      messageId: "m160",
      events: [{ ...summary, content, toolResult: "result" }],
    });
    await nextPaint();
    hold(anchor, anchored);
    expect(row("m160").textContent).toContain("echo sample");
    expect(row("m160").querySelector(".event-result")?.textContent).toBe(
      closePending ? undefined : "result",
    );

    const paragraph = get("#msg-m160 .message-content p");
    get("textarea").focus();
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(contentsRange(paragraph));
    scrollTo(scroll, scroll.scrollHeight);
    await expect.poll(() => row(anchor)).toBeNull();
    expect(selection.toString()).toBe("Readable detail anchor");
    const clipboardData = new DataTransfer();
    fireEvent(
      get("#msg-m160 .message-content p"),
      new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }),
    );
    expect(clipboardData.getData("text/plain")).toBe("**Readable** detail anchor");
    selection.removeAllRanges();

    scrollTo(scroll, scroll.scrollTop * 0.75);
    await expect.poll(() => row("m160")).toBeNull();
    await latest();
    fireEvent.click(get("#msg-m364 .forward-ref"));
    await expect.poll(() => steps()?.getAttribute("aria-expanded")).toBe("true");
    await scrollAndPaint(scroll, scroll.scrollTop + y(anchor) - anchored);
    fireEvent.click(steps());
    await nextPaint();
    hold(anchor, anchored);

    const nextWidth = width === 390 ? 1280 : 390;
    const beforeWidth = get(".messages-content").clientWidth;
    await page.viewport(nextWidth, 844);
    await nextPaint();
    expect(get(".messages-content").clientWidth).not.toBe(beforeWidth);
    hold(anchor, anchored);
    await page.viewport(width, 844);
    await nextPaint();
    hold(anchor, anchored);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

    await chooseWorkspace(other.name);
    historyPage(other.id, [prompt(600)], { hasMore: false });
    expect(row("m600").textContent).toContain("Reply 600");
    const returnRequest = sock.frames().length;
    await chooseWorkspace(chat.name);
    await serve(sock, undefined, returnRequest);
    expect(row(anchor).textContent).toContain("Reply 162");
    hold(anchor, anchored);
    const input = get<HTMLTextAreaElement>("textarea");
    fireEvent.change(input, { target: { value: "half a thought" } });
    input.setSelectionRange(4, 4);

    const fresh = reconnect(sock, [chat, other]);
    await serve(fresh);
    expect(row(anchor).textContent).toContain("Reply 162");
    hold(anchor, anchored);
    expect(input).toMatchObject({ value: "half a thought", selectionStart: 4 });

    await latest();
    await prepend(fresh);
    const first = get("[data-window-first] .message");
    const index = messages.findIndex(({ id }) => `msg-${id}` === first.id);
    expect(index).toBeGreaterThan(0);
    const previous = messages[index - 1].id;
    expect(row(previous)).toBeNull();
    get(".btn-quote", first).focus({ preventScroll: true });
    await userEvent.tab({ shift: true });
    expect(document.activeElement?.closest(".message")).toBe(row(previous));
    expect(row(previous)).not.toBeNull();
    bounded();

    // Focus and selection can change after the last explicit window move.
    await scrollAndPaint(scroll, scroll.scrollHeight / 2);
    const leading = get("[data-window-first]");
    const control = get(".btn-quote", leading);
    const selected = get(".message-content p", leading.nextElementSibling!);
    const focusedMessage = control.closest(".message")!.id;
    control.focus({ preventScroll: true });
    selection.removeAllRanges();
    selection.addRange(contentsRange(selected));
    await scrollAndPaint(scroll, scroll.scrollTop + 320);
    socketReceiver(fresh, chat.id).append(prompt(365));
    expect(document.activeElement?.closest(".message")?.id).toBe(focusedMessage);
    expect(selection.toString()).toBe(selected.textContent);
    bounded();
  },
);

it.each(readerViewports)(
  "scrolls past both ends of a windowed tall reply without a jump ($width)",
  async ({ width, theme }) => {
    const { scroll, sock, historyPage, append, receive } = await boot(width, theme, [chat, other]);
    scroll.style.overflowAnchor = "none";
    const tall = prompt(45, { content: tallReply() });
    const resizingReply = prompt(76, { status: "streaming" });
    const messages = history(90);
    messages[45] = tall;
    if (width === 1280) {
      messages[76] = resizingReply;
      messages[88] = quote(88, resizingReply.id);
    }
    messages[89] = quote(89, tall.id);
    historyPage(chat.id, messages, { hasMore: true });
    await bottom(scroll);
    scrollTo(scroll, 0);
    expect(sock.frames()).toContainEqual(
      expect.objectContaining({ type: "load_messages", before: messages[0].timestamp }),
    );
    scrollTo(scroll, scroll.scrollHeight);
    await bottom(scroll);
    expect(row(tall.id)).toBeNull();
    fireEvent.click(get("#msg-m89 .forward-ref"));
    await nextPaint();
    const reply = () => row(tall.id);
    const bottomOffset = () => box(reply()).bottom - box(scroll).top;
    expect(reply()).not.toBeNull();
    expect(box(reply()).height).toBeGreaterThan(scroll.clientHeight * 2);
    expect(rowOffset(scroll, reply())).toBeLessThan(0);
    expect(bottomOffset()).toBeGreaterThan(scroll.clientHeight);
    expect(row("m46")).toBeNull();

    const expectAfterTall = (offset = 60) => {
      expect(bottomOffset()).toBeCloseTo(offset, 0);
      expectVisibleRow(scroll, "m46");
    };
    // Leave a sliver of the tall row visible, so the viewport top is not in the spacer.
    await scrollAndPaint(scroll, scroll.scrollTop + bottomOffset() - 60);
    expectAfterTall();
    expect(row("m44")).toBeNull();

    historyPage(chat.id, history(50, -50), { before: messages[0].timestamp, hasMore: false });
    await nextPaint();
    expectAfterTall();

    await chooseWorkspace(other.name);
    historyPage(other.id, [prompt(99)], { hasMore: false });
    await chooseWorkspace(chat.name);
    historyPage(chat.id, messages, { hasMore: true });
    await page.viewport(width, 960);
    await nextPaint();
    expectAfterTall();
    if (width === 390) {
      // Deliver Chromium's layout-clamped scroll before ResizeObserver commits the new width.
      window.addEventListener("resize", () => fireEvent.scroll(scroll), { once: true });
      await page.viewport(1280, 960);
      await nextPaint();
      expectAfterTall(0);
    }

    await scrollAndPaint(scroll, scroll.scrollTop + rowOffset(scroll, reply()) - 100);
    expect(row("m44"), "the row above the tall reply must replace the top spacer").not.toBeNull();
    expect(box(row("m44")).bottom).toBeGreaterThan(box(scroll).top);
    expect(rowOffset(scroll, reply())).toBeCloseTo(100, 0);

    // A scrollbar drag can also land with the whole viewport inside the spacer.
    const landing = scroll.scrollHeight - scroll.clientHeight - 500;
    expect(landing - scroll.scrollTop).toBeGreaterThan(
      box("[data-window-last]").bottom - box(scroll).top,
    );
    const expectCovered = () => {
      expect(box("[data-window-first]").top).toBeLessThanOrEqual(box(scroll).top);
      expect(box("[data-window-last]").bottom).toBeGreaterThanOrEqual(box(scroll).bottom);
      expect(scroll.querySelectorAll("[data-transcript-row]").length).toBeLessThanOrEqual(45);
    };
    await scrollAndPaint(scroll, landing);
    expectCovered();
    expect(500 - scroll.scrollTop).toBeLessThanOrEqual(
      box("[data-window-first]").top - box(scroll).bottom,
    );
    await scrollAndPaint(scroll, 500);
    expectCovered();

    if (width !== 1280) return;
    scrollTo(scroll, scroll.scrollHeight);
    await bottom(scroll);
    const jump = () => fireEvent.click(get("#msg-m88 .forward-ref"));
    jump();
    await scrollAndPaint(scroll, scroll.scrollTop - 20);
    scrollTo(scroll, scroll.scrollHeight);
    await bottom(scroll);
    const wrapper = row(resizingReply.id).closest<HTMLElement>("[data-transcript-row]")!;
    wrapper.style.height = "2400px";
    await nextPaint();
    append(prompt(90));
    expect(row("m90")).not.toBeNull();
    await bottom(scroll);
    expectVisibleRow(scroll, "m90");
    expect(box("[data-window-first]").top).toBeLessThanOrEqual(box(scroll).top);

    jump();
    await nextPaint();
    await scrollAndPaint(scroll, scroll.scrollTop + rowOffset(scroll, row(resizingReply.id)) + 20);
    expect(row("m77")).toBeNull();
    receive({
      type: "message_done",
      messageId: resizingReply.id,
      status: "done",
      content: resizingReply.content,
    });
    expect(row("m77")).toBeNull();
    const top = scroll.scrollTop;
    wrapper.style.height = "100px";
    await nextPaint();
    expectVisibleRow(scroll, "m77");
    expectCovered();
    expect(scroll.scrollTop).toBe(top);
  },
);

it("retries the cursor for a missing reader anchor after reconnect without following the new tail", async () => {
  const { scroll, sock, historyPage } = await boot(1280, "light");
  scroll.style.overflowAnchor = "none";
  const priorHistory = history(30);
  historyPage(chat.id, priorHistory, { hasMore: false });
  await bottom(scroll);
  const offset = () => rowOffset(scroll, row("m10"));
  await scrollAndPaint(scroll, scroll.scrollTop + offset() + 17);
  const original = offset();
  expect(original).toBeCloseTo(-17, 0);

  const newer = history(50, 50);
  const before = newer[0].timestamp;
  const requests = (socket: FakeSocket) =>
    socket.frames("load_messages").filter((f) => f.workspaceId === chat.id && f.before === before);
  const show = (socket: FakeSocket) =>
    socketReceiver(socket).historyPage(chat.id, newer, { before: null, hasMore: true });
  show(sock);
  expect(row("m10")).toBeNull();
  expect(requests(sock)).toHaveLength(1);
  const next = reconnect(sock, [chat]);
  await expect.poll(() => requests(next).length).toBe(1);
  show(next);
  // Let the newest page paint at the top of its spacer before backfill arrives.
  await scrollAndPaint(scroll, 0);
  expect(requests(next)).toHaveLength(1);
  scrollTo(scroll, scroll.scrollHeight);
  expect(jump()).toBeNull();
  socketReceiver(next).historyPage(chat.id, [...priorHistory, ...history(20, 30)], {
    before,
    hasMore: false,
  });
  await nextPaint();
  expect(row("m10").textContent).toContain("Reply 10");
  expect(Math.abs(offset() - original)).toBeLessThanOrEqual(3);
  expect(jump()).not.toBeNull();
});

it("JR: holds an intersecting tall reply on stream and recorded re-entry, but reveals a new tail", async () => {
  const { scroll, append, streamText, historyPage, view } = await boot(1280, "light", [
    chat,
    other,
  ]);
  const rows = history(12);
  rows.push(prompt(12, { status: "streaming", content: "Tall readable reply.\n\n".repeat(34) }));
  historyPage(chat.id, rows, { hasMore: false });
  await bottom(scroll);
  scrollTo(scroll, 0);
  expect(box(row("m12")).top).toBeGreaterThanOrEqual(box(scroll).bottom);
  await expect.poll(jump, { message: "JR01_OFFSCREEN" }).not.toBeNull();
  const growAt = async (top: number) => {
    scrollTo(scroll, top);
    await expect.poll(jump, { message: "JR02_VISIBLE" }).toBeNull();
    expect(scrollGap(scroll)).toBeGreaterThan(150);
    const locked = scroll.scrollTop;
    const before = scroll.scrollHeight;
    streamText("m12", "\n\nTail extension.\n\n".repeat(12));
    await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(before);
    await nextPaint();
    expect(scroll.scrollTop, "JR03_LOCKED").toBe(locked);
    expect(jump()).toBeNull();
    return locked;
  };
  await growAt(scroll.scrollTop + box(row("m12")).top - box(scroll).bottom + 100);
  const held = await growAt(scroll.scrollTop + rowOffset(scroll, row("m12")) + 120);
  const actions = (JSON.parse(journey) as { actions: string[] }).actions.slice(0, 2);
  expect(actions).toEqual(["workspace.switch", "workspace.switch"]);
  // The action tape does not record destinations; assign two local fixture rooms.
  for (const target of actions.map((_, index) => [other, chat][index])) {
    await chooseWorkspace(target.name);
    if (target === other) historyPage(other.id, [prompt(99)], { hasMore: false });
  }
  await nextPaint();
  expect(scroll.scrollTop, "JR04_RETURN").toBeCloseTo(held, 0);
  expect(jump()).toBeNull();

  append(prompt(13, { status: "streaming", content: "Newer message below the viewport." }));
  await expect.poll(jump, { message: "JR05_NEW_TAIL" }).not.toBeNull();
  expect(scroll.scrollTop).toBeCloseTo(held, 0);
  const button = view.getByRole("button", { name: /Jump to latest/ });
  const style = styleOf(button);
  for (const behind of ["black", "white"]) {
    expect(
      paintedContrast(style.color, [behind, style.backgroundColor], { validateColors: true }),
    ).toBeGreaterThanOrEqual(4.5);
  }
  get("textarea").focus();
  for (let i = 0; i < 6 && document.activeElement !== button; i++)
    await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(button);
  expect(button.matches(":focus-visible")).toBe(true);
  await userEvent.keyboard("{Enter}");
  await bottom(scroll);
  expectVisibleRow(scroll, "m13");
  expect(jump()).toBeNull();
});

it("anchors the first visible row when an older page crosses the window threshold during live growth", async () => {
  const { scroll, sock, historyPage, append } = await boot(390, "dark");
  const recent = history(20);
  historyPage(chat.id, [...recent, quote(20, "m19")], { hasMore: true });
  await bottom(scroll);
  scroll.style.overflowAnchor = "none";
  fireEvent.click(get("#msg-m20 .forward-ref"));
  expect(document.activeElement).toBe(row("m19"));
  await nextPaint();
  const beforeRequest = sock.frames().length;
  scrollTo(scroll, 40);
  expect(sock.frames().slice(beforeRequest)).toContainEqual(
    expect.objectContaining({ type: "load_messages", before: recent[0].timestamp }),
  );
  const offset = () => rowOffset(scroll, row("m0"));
  const before = offset();
  append(prompt(99, { content: "New content below.\n\n".repeat(20) }));
  await nextPaint();
  expect(offset()).toBe(before);
  historyPage(chat.id, history(50, -50), { before: recent[0].timestamp, hasMore: true });
  await nextPaint();
  expect(Math.abs(offset() - before)).toBeLessThanOrEqual(3);
  expect(get("[data-window-first]")).not.toBeNull();
  expect(scroll.querySelectorAll("[data-transcript-row]").length).toBeLessThanOrEqual(45);
});

it.each(readerViewports)(
  "scopes reading expansions to their workspace and carries the picked quote ($width)",
  async ({ width, theme }) => {
    await emulateMotion("no-preference");
    const { historyPage } = await boot(width, theme, [chat, other]);
    const trace = (content: string): StreamEvent[] => [{ kind: "thinking", content }];
    const source = prompt(1, { agentId: agent.id, content: "Reader reply" });
    historyPage(chat.id, [{ ...source, events: trace("Reasoning in the reader room") }]);
    fireEvent.click(get("#msg-m1 .trace-header-toggle"));
    expect(row("m1").textContent).toContain("Reasoning in the reader room");
    const [entering] = get(".chat-fold-body").getAnimations();
    entering.pause();
    fireEvent.click(get("#msg-m1 .btn-quote"));
    expect(get("button.quote-bar-content")).not.toBeNull();

    await chooseWorkspace(other.name);
    historyPage(other.id, [prompt(1, { events: trace("Other room reasoning") })], {
      hasMore: true,
    });
    expect(entering.playState).toBe("idle");
    const toggle = get("#msg-m1 .trace-header-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(row("m1").textContent).not.toContain("Reasoning in the reader room");
    const crossSession = get("div.quote-bar-content");
    expect(get(".quote-bar-agent", crossSession).textContent).toContain(agent.name);
    expect(get(".quote-bar-preview", crossSession).textContent).toBe("Reader reply");
    await expect.element(crossSession).toBeVisible();
    await page.elementLocator(toggle).click();
    expect(row("m1").textContent).toContain("Other room reasoning");

    await chooseWorkspace(chat.name);
    expect(get("button.quote-bar-content").textContent).toContain("Reader reply");
  },
);

it("lets the reader cancel a pending quote seek and focus the actual search result instead", async () => {
  await emulateMotion("reduce");
  const { scroll, sock, receive, historyPage } = await boot(390, "dark");
  const rows = history(18);
  rows[3] = prompt(3, {
    content: "Report\n\n```json\n" + JSON.stringify({ body: "x".repeat(30000) }) + "\n```",
  });
  historyPage(chat.id, [...rows, quote(18, "m-2")], { hasMore: true });
  await bottom(scroll);
  await page.elementLocator(get("#msg-m18 .forward-ref")).click();
  expect(sock.frames().at(-1)).toMatchObject({ type: "load_messages", before: rows[0].timestamp });
  fireEvent.wheel(scroll, { deltaY: -80 });
  scrollTo(scroll, 270);
  scroll.style.overflowAnchor = "none";
  const prior = rowOffset(scroll, row("m3"));
  historyPage(chat.id, [prompt(-2)], { before: rows[0].timestamp, hasMore: false });
  await nextPaint();
  expect(row("m-2")).not.toBeNull();
  expect(get(".message-highlight")).toBeNull();
  expect(document.activeElement).not.toBe(row("m-2"));
  expect(Math.abs(rowOffset(scroll, row("m3")) - prior)).toBeLessThanOrEqual(3);

  // Open both panes while docked, then narrow the window. The sheet hides the menu button.
  await page.viewport(1280, 844);
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  await page.elementLocator(get("#msg-m3 .raw-excerpt-btn")).click();
  await page.viewport(390, 844);
  await expect.element(page.getByRole("complementary", { name: "Message text" })).toBeVisible();
  await userEvent.keyboard("{Control>}b{/Control}");
  const search = page.getByPlaceholder("Search messages…");
  await search.fill("needle");
  await expect.poll(() => sock.frames("search")).toEqual([{ type: "search", query: "needle" }]);
  receive(searchReply("needle", chat, { ...rows[7], content: "needle" }));
  await click(get(".search-result-item"));
  await expect
    .element(page.getByRole("complementary", { name: /^(Changes|Message text)$/ }))
    .not.toBeInTheDocument();
  expect([...document.querySelectorAll(".message-highlight")]).toEqual([row("m7")]);
  expect(document.activeElement).not.toBe(row("m7"));
  expectVisibleRow(scroll, "m7");
  await click(get(".mobile-menu-btn"));
  await expect.element(search).toHaveValue("needle");
  await expect.element(page.elementLocator(get(".search-results"))).toBeVisible();
  await search.fill("");
  expect(get(".search-results")).toBeNull();
  await expect.element(page.elementLocator(get(".task-list"))).toBeVisible();
});

it("keeps the mobile composer and transcript anchored without a one-pixel auto-scroll", async () => {
  const { scroll, historyPage } = await boot(390, "light");
  historyPage(chat.id, history(18), { hasMore: false });
  await bottom(scroll);
  const input = get<HTMLTextAreaElement>("textarea");
  const height = scroll.clientHeight;
  fireEvent.change(input, { target: { value: "A longer draft\n".repeat(10) } });
  await expect.poll(() => scroll.clientHeight).toBeLessThan(height);
  await bottom(scroll);
  fireEvent.change(input, { target: { value: "A shorter draft" } });
  await expect.poll(() => scroll.clientHeight).toBe(height);
  await bottom(scroll);
  await nextPaint();
  scroll.style.overflowAnchor = "none";
  const before = scroll.scrollTop;
  input.style.height = `${parseFloat(styleOf(input).height) + 1}px`;
  expect(scroll.clientHeight).toBe(height - 1);
  await nextPaint();
  expect(scroll.scrollTop).toBe(before);
  scrollTo(scroll, 200);
  fireEvent.change(input, { target: { value: "A longer draft\n".repeat(10) } });
  await expect.poll(() => scroll.clientHeight).toBeLessThan(height - 1);
  await nextPaint();
  expect(scroll.scrollTop).toBe(200);
});

it.each([
  { width: 390, theme: "light" },
  { width: 1280, theme: "dark" },
])(
  "keeps the folded demo reply stable through thought, tool and settlement ($width)",
  async ({ width, theme }) => {
    await themedViewport(width, 800, theme);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const frames = buildFrames();
    const room = frames.find(
      (frame) =>
        frame.type === "workspace_created" && (frame.workspace as Workspace).id === DEMO_WS_ID,
    )!.workspace as Workspace;
    const { sock } = mountSocketApp(room.id, initFrame([room]));
    const { receive, historyPage } = socketReceiver(sock);
    historyPage(room.id, []);
    const framesForTurn = frames.slice(
      frames.findIndex(
        (frame) => frame.type === "new_message" && (frame.message as Message).id === LAYOUT_TURN_ID,
      ),
    );
    let replayAt = (framesForTurn[0].message as Message).waitingSince!;
    vi.setSystemTime(replayAt);
    const replay = async () => {
      const frame = framesForTurn.shift()!;
      advance(replayAt - Date.now());
      receive(frame);
      await nextPaint();
      replayAt += frameDelay(frame);
    };
    while ((framesForTurn[0].event as StreamEvent | undefined)?.kind !== "thinking_delta")
      await replay();
    await document.fonts.ready;
    const query = (selector: string) => get(selector, row(LAYOUT_TURN_ID));
    const height = () => box(query(".step-header")).height;
    const initialHeight = height();
    expect(initialHeight).toBeGreaterThan(0);
    expect(query(".turn-footer")).toBeNull();

    await replay(); // thinking starts, even before a body arrives
    expect(query(".chip-live").textContent).toBe("Thinking 0s");
    expect(height()).toBe(initialHeight);
    await replay(); // first reasoning text, still folded
    expect(query(".chip-live").textContent).toBe("Thinking 6s");
    expect(box(query(".chip-live")).right).toBeLessThanOrEqual(
      box(query(".step-header")).right + 0.5,
    );
    expect(query(".events-list")).toBeNull();
    await replay(); // thinking end
    await replay(); // persisted thinking
    expect(query(".step-summary").textContent).toBe("1 thinking, 4 tool calls");
    expect(query(".chip-live")).toBeNull();
    const beforeTool = replayAt;
    await replay();
    advance(beforeTool + 3000 - Date.now());
    expect(query(".turn-footer").textContent).toBe("RunTests 3s");
    await replay(); // agent activity takes precedence
    expect(query(".turn-footer").textContent).toBe("Checking layout 3s");
    expect(height()).toBe(initialHeight);
    const strip = query(".step-tools");
    await nextPaint();
    if (width === 390) {
      expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
      expect(strip.hasAttribute("data-fade-end")).toBe(true);
      scrollTo(strip, 0);
      strip.scrollLeft = strip.scrollWidth;
      fireEvent.scroll(strip);
      expect(strip.hasAttribute("data-fade-start")).toBe(true);
      expect(strip.hasAttribute("data-fade-end")).toBe(false);
    } else {
      expect(strip.scrollWidth).toBe(strip.clientWidth);
    }
    while (framesForTurn.length) await replay();
    expect(query(".turn-footer")).toBeNull();
    expect(query(".message-content").textContent).toContain(
      "The fixtures cover the waiting, thinking, and tool phases.",
    );
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

const traceRows = (length: number) =>
  Array.from({ length }, (_, i) => ({ kind: "thinking", content: `Trace row ${i}.` }));

const traceTask = (taskId: string, events: StreamEvent[]) => ({
  kind: "subagent_start",
  content: "",
  subagent: { taskId, description: taskId, events },
});
const y = (el: Element) => box(el).top;
const maxTop = (el: HTMLElement) => el.scrollHeight - el.clientHeight;
const placeIn = (scroll: HTMLElement) => (el: HTMLElement, offset: number) =>
  scrollAndPaint(scroll, scroll.scrollTop + rowOffset(scroll, el) - offset);
const hold = (el: Element, before: number) =>
  expect(Math.abs(y(el) - before)).toBeLessThanOrEqual(1);
// Seek real Chromium animations, independent of the runner's frame rate.
async function seekFold(group: HTMLElement, progress: number, reduce = false) {
  const motion = group.getAnimations({ subtree: true });
  expect(motion.length === 0).toBe(reduce);
  for (const anim of motion) {
    if (progress === 1) anim.finish();
    else {
      anim.pause();
      anim.currentTime = progress * Number(anim.effect!.getComputedTiming().endTime);
    }
  }
  await nextPaint();
}

it.each([
  { count: 2, width: 390, theme: "dark", clamp: false, reduce: false },
  { count: 80, width: 1280, theme: "light", clamp: false, reduce: false },
  { count: 80, width: 390, theme: "dark", clamp: true, reduce: false },
  { count: 80, width: 390, theme: "dark", clamp: false, reduce: true },
])(
  "anchors the clicked step edge ($count steps, clamp=$clamp, reduce=$reduce)",
  async ({ count, width, theme, clamp, reduce }) => {
    await emulateMotion(reduce ? "reduce" : "no-preference");
    expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(reduce);
    const { scroll, historyPage, append } = await boot(width, theme);
    const events = [{ kind: "tool_use", content: "**Read** path.ts" }, ...traceRows(count - 1)];
    const before = clamp ? [] : history(80, -68);
    historyPage(chat.id, [...before, prompt(12, { events }), ...history(45, 13), quote(58, "m12")]);
    fireEvent.click(get("#msg-m58 .forward-ref"));
    await nextPaint();
    const group = get("#msg-m12 .step-group");
    const head = get(".step-header", group),
      toggle = get("button", head),
      prose = get("#msg-m12 .message-content > div > p");
    const body = () => get(".events-list", group);
    async function sample(progress: number, target: Element, expected: number) {
      await seekFold(group, progress, reduce);
      if (clamp && target === prose && !scroll.scrollTop)
        expect(y(prose)).toBeLessThanOrEqual(expected + 1);
      else hold(target, expected);
    }
    const place = placeIn(scroll);
    await place(head, 56);
    const top = y(head),
      folded = y(prose);
    for (const edge of ["top", "bottom"]) {
      fireEvent.click(toggle);
      await sample(0, head, top);
      await sample(0.5, head, top);
      const middle = y(prose);
      if (!reduce) expect(middle - folded).toBeGreaterThan(1);
      await sample(0.995, head, top);
      const first = get(".event", group),
        almost = y(first);
      await sample(1, head, top);
      hold(first, almost);
      if (count === 80) expect(box(body()).height).toBeGreaterThan(3000);
      if (!reduce)
        expect(middle - folded).toBeLessThan(Math.min(box(body()).height, scroll.clientHeight));
      const footer = get(".trace-collapse", group),
        tail = body().querySelectorAll<HTMLElement>(".event")[count - 1];
      if (edge === "bottom") {
        await place(footer, scroll.clientHeight / 2);
        if (width === 390) expect(box(footer).height).toBeGreaterThanOrEqual(44);
        if (count === 80) expect(box(toggle).bottom).toBeLessThan(box(scroll).top);
      }
      if (edge === "bottom" && count === 80 && !clamp) {
        append(prompt(59));
        await nextPaint();
      }
      const anchor = edge === "bottom" ? prose : head,
        start = y(anchor),
        last = y(tail);
      if (edge === "bottom" && reduce) {
        footer.focus();
        await enter();
        expect(toggle.matches(":focus-visible")).toBe(true);
      } else fireEvent.click(edge === "bottom" ? footer : toggle);
      await sample(0, anchor, start);
      if (edge === "bottom" && !reduce) {
        hold(tail, last);
        await expect.element(tail).toBeInViewport({ ratio: 0.99 });
      }
      await sample(0.5, anchor, start);
      if (!reduce && edge === "bottom") expect(y(tail)).toBeGreaterThan(last + 1);
      if (!reduce && edge === "top") {
        const closing = y(prose);
        expect(closing - folded).toBeLessThan(middle - folded);
        fireEvent.click(toggle);
        hold(prose, closing);
        fireEvent.click(toggle);
      }
      await sample(0.85, anchor, start);
      await sample(1, anchor, start);
      expect(body()).toBeNull();
      if (edge === "bottom") {
        expect(document.activeElement).toBe(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        if (clamp) {
          expect(scroll.scrollTop).toBe(0);
          expect(box(toggle).top).toBeGreaterThanOrEqual(box(scroll).top - 1);
          expect(box(toggle).bottom).toBeLessThanOrEqual(box(scroll).bottom + 1);
        }
      }
    }
    if (width === 1280) {
      fireEvent.click(toggle);
      await seekFold(group, 1);
      const footer = get(".trace-collapse", group);
      await place(footer, scroll.clientHeight / 2);
      fireEvent.click(footer);
      await seekFold(group, 0.5);
      fireEvent.click(jump()!);
      await nextPaint();
      expect(scrollGap(scroll)).toBeLessThanOrEqual(1);
    }
  },
);

it.each([false, true])(
  "holds the visible step and trailing text while collapsing a long trace (reduce=%s)",
  async (reduce) => {
    await emulateMotion(reduce ? "reduce" : "no-preference");
    const { scroll, historyPage, streamText } = await boot(1280, "light");
    historyPage(chat.id, [
      ...history(12),
      prompt(12, { events: traceRows(80) }),
      prompt(13, { status: "streaming" }),
    ]);
    await bottom(scroll);
    const group = get("#msg-m12 .step-group"),
      head = get(".step-header", group);
    const toggle = get("button", head),
      tail = row("m13");
    const natural = maxTop(scroll);
    fireEvent.click(toggle);
    await seekFold(group, 1, reduce);
    const pinned = natural + 160;
    await scrollAndPaint(scroll, pinned);
    const top = y(head);
    expect(top).toBeGreaterThan(box(scroll).top);
    fireEvent.click(toggle);
    for (const t of reduce ? [1] : [0, 0.5, 0.995, 1]) {
      await seekFold(group, t, reduce);
      hold(head, top);
    }
    expect(maxTop(scroll)).toBeCloseTo(pinned, 0);
    expect(get(".chat-fold-body", group)).toBeNull();
    await scrollAndPaint(scroll, pinned - 40);
    hold(head, top + 40);
    expect(maxTop(scroll)).toBeCloseTo(pinned - 40, 0);
    const text = get(".message-content p", tail),
      textTop = y(text);
    const tailHeight = box(tail).height;
    streamText("m13", "\n\nA real new line of text.");
    await nextPaint();
    const growth = box(tail).height - tailHeight;
    expect(growth).toBeGreaterThan(1);
    expect(growth).toBeLessThan(120);
    hold(text, textTop);
    expect(maxTop(scroll)).toBeCloseTo(pinned - 40, 0);
    if (reduce) {
      fireEvent.wheel(scroll, { deltaY: 50 }); // Already at the padded maximum: no scroll event.
      expect(maxTop(scroll)).toBeCloseTo(natural + growth, 0);
      await scrollAndPaint(scroll, 0);
    } else {
      fireEvent.click(toggle);
      await seekFold(group, 1);
      hold(head, top + 40);
      fireEvent.click(toggle);
      await seekFold(group, 0);
    }
    fireEvent.click(jump()!);
    await bottom(scroll);
    expect(box(tail).bottom).toBeLessThanOrEqual(box(scroll).bottom);
    expect(maxTop(scroll)).toBeCloseTo(natural + box(tail).height - tailHeight, 0);
  },
);

it.each([false, true])(
  "anchors SubAgentItem through fold and paging (reduce=%s)",
  async (reduce) => {
    await emulateMotion(reduce ? "reduce" : "no-preference");
    const { scroll, sock, receive, historyPage, view } = await boot(390, "dark");
    const parent = subagentEvent("subagent_start", "parent");
    const child = traceTask("child", traceRows(2));
    const trace = [traceTask("parent", [...traceRows(23), child, ...traceRows(24)])];
    historyPage(chat.id, [...history(12), prompt(12, { events: [parent] }), prompt(13)]);
    await bottom(scroll);
    const group = get("#msg-m12 .subagent-item");
    const toggle = get(".trace-header-toggle", group);
    const prose = get("#msg-m12 .message-content > div > p");
    const body = () => get(":scope > .chat-fold-body", group);
    const seekPinned = async (progress: number, anchor: Element, top: number) => {
      await seekFold(group, progress, reduce);
      hold(anchor, top);
    };
    const place = placeIn(scroll);
    const supply = (count: number) => {
      const requests = sock.frames("load_subagent_trace");
      expect(requests).toHaveLength(count);
      const req = requests[count - 1];
      receive(readTracePage(req.requestId as number, trace, "parent", req));
    };
    const natural = maxTop(scroll);
    const top = y(toggle);
    fireEvent.click(toggle);
    await seekFold(group, 0.5, reduce);
    expect(get(".subagent-loading", group).textContent).toContain("Loading…");
    supply(1);
    expect(get(".subagent-loading", group)).toBeNull();
    hold(toggle, top);
    await seekFold(group, 1, reduce);
    expect(box(get(".subagent-details", group)).height).toBeGreaterThan(scroll.clientHeight);

    await place(toggle, 70);
    const reading = y(toggle);
    fireEvent.click(view.getByRole("button", { name: "Earlier" }));
    expect(get(".subagent-loading", group).textContent).toContain("Loading page");
    await nextPaint();
    supply(2);
    await nextPaint();
    hold(toggle, reading);
    const nested = get(".subagent-item", group);
    await place(nested, scroll.clientHeight / 2);
    fireEvent.click(get(".trace-header-toggle", nested));
    await seekFold(nested, 0.5, reduce);
    supply(3);
    await seekFold(nested, 1, reduce);
    expect(nested.textContent).toContain("Trace row 1.");

    const footer = get(":scope > .trace-collapse-footer button", get(".subagent-details", group));
    await scrollAndPaint(scroll, maxTop(scroll) - 40);
    expect(box(footer).top).toBeGreaterThan(box(scroll).top);
    const anchor = y(prose);
    footer.focus({ preventScroll: true });
    fireEvent.click(footer);
    expect(document.activeElement).toBe(toggle);
    await seekPinned(0.5, prose, anchor);
    if (!reduce) {
      expect(box(body()).height).toBeGreaterThan(0);
      expect(box(body()).height).toBeLessThan(scroll.clientHeight);
    }
    await seekPinned(1, prose, anchor);
    expect(get(".subagent-details", group)).toBeNull();
    expect(maxTop(scroll)).toBeCloseTo(natural, 0);
    const header = y(toggle);
    fireEvent.click(toggle);
    supply(4);
    await seekPinned(1, toggle, header);
    await scrollAndPaint(scroll, natural + 40);
    const pinned = y(toggle);
    fireEvent.click(toggle);
    await seekPinned(0.5, toggle, pinned);
    await seekPinned(1, toggle, pinned);
    expect(maxTop(scroll)).toBeCloseTo(natural + 40, 0);
  },
);

it.each([false, true])(
  "keeps a late first trace page at the reader's offset (takeover=%s)",
  async (takeover) => {
    await emulateMotion("no-preference");
    const { scroll, sock, historyPage, receive, streamText } = await boot(1280, "light");
    const parent = subagentEvent("subagent_start", "task", { description: "Trace" });
    historyPage(chat.id, [...history(10), prompt(10, { events: [parent], status: "streaming" })]);
    await bottom(scroll);
    const group = get("#msg-m10 .subagent-item"),
      toggle = get(".trace-header-toggle", group);
    fireEvent.click(toggle);
    await seekFold(group, takeover ? 0.5 : 1);
    if (takeover) {
      fireEvent.wheel(scroll, { deltaY: -60 });
      await scrollAndPaint(scroll, scroll.scrollTop - 60);
    }
    const top = y(toggle),
      req = sock.frames("load_subagent_trace")[0];
    const trace = [traceTask("task", traceRows(24))];
    receive(readTracePage(req.requestId as number, trace, "task", req));
    streamText("m10", "\n\nLater streaming text.");
    await nextPaint();
    expect(group.textContent).toContain("Trace row 23.");
    hold(toggle, top);
  },
);

it("keeps Result open when keyboard activation collapses Details", async () => {
  await themedViewport(1280, 720, "light");
  const { getByRole } = render(
    <EventItem
      ev={{ kind: "tool_use", content: "**SomeLongToolName** reading", toolResult: "completed" }}
    />,
  );
  const details = getByRole("button", { name: "Details" });
  const result = getByRole("button", { name: /^Result/ });
  await click(result);
  await click(details);
  const close = getByRole("button", { name: "Hide details" });
  close.focus();
  await enter();
  expect(document.activeElement).toBe(details);
  expect(result.getAttribute("aria-expanded")).toBe("true");
  await expect.element(page.getByRole("button", { name: "Hide details" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Hide result", exact: true }).click();
  expect(document.activeElement).toBe(result);
  await expect.element(page.getByText("completed")).not.toBeInTheDocument();
});

it("scrolls highlighted code in one native container and keeps an exact keyboard copy reachable", async () => {
  await themedViewport(390, 640, "dark");
  const line = `const longLine = "${"segment_".repeat(45)}";`;
  const copyText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const { container, getByRole } = render(
    <Transcript>
      <button type="button">Before code</button>
      <div className="message-content">
        <MdBlock>{`\`\`\`ts\n${line}\n\`\`\``}</MdBlock>
      </div>
    </Transcript>,
  );
  const pre = get("pre", container);
  const code = get("pre code.hljs", container);
  const copy = getByRole("button", { name: "Copy", hidden: true });
  expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth + 100);
  pre.scrollLeft = 140;
  code.scrollLeft = 140;
  expect(pre.scrollLeft).toBe(140);
  expect(code.scrollLeft).toBe(0);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  await hover(get(".code-block", container));
  expect(box(copy).right).toBeLessThanOrEqual(box(pre).right);
  expect(hits(copy)).toBe(true);
  getByRole("button", { name: "Before code" }).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(copy);
  expect(copy.matches(":focus-visible")).toBe(true);
  await expect.element(page.elementLocator(copy)).toBeVisible();
  await enter();
  expect(copyText).toHaveBeenCalledExactlyOnceWith(line);
});

it("adds a transcript quote to the composer by native touch", async () => {
  await themedViewport(390, 760, "dark");
  await emulateTouch(true);
  try {
    expect(matchMedia("(hover: none)").matches).toBe(true);
    const { historyPage } = await boot(390, "dark");
    historyPage(chat.id, [prompt(1, { content: "Touch quote specimen" })]);
    const button = page.getByRole("button", { name: "Quote this message" }).element();
    await tapCenter(button, true);
    const quote = page
      .elementLocator(get(".quote-bar"))
      .getByText("Touch quote specimen", { exact: true });
    await expect.element(quote).toBeVisible();
  } finally {
    await emulateTouch(false);
  }
});

it("opens the literal ViewImage path with a native keyboard action", async () => {
  const { historyPage } = await boot(1280, "light");
  const imagePath = "C:\\captures\\one.png";
  historyPage(chat.id, [
    prompt(1, {
      events: [
        {
          kind: "tool_use",
          content: `**ViewImage** \`${imagePath}\``,
          toolName: "ViewImage",
          toolUseId: "image-1",
          toolResult: "done",
        },
      ],
    }),
  ]);
  await page.getByRole("button", { name: "Expand steps" }).click();
  const link = page.getByRole("button", { name: imagePath });
  (link.element() as HTMLElement).focus();
  // Observe this activation directly; Chromium bounds its page-wide resource timing buffer.
  const requests: string[] = [];
  const observer = new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      const url = new URL(entry.name);
      if (url.pathname.endsWith("/api/file")) requests.push(url.search);
    }
  });
  observer.observe({ type: "resource" });
  try {
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("complementary", { name: "Files" })).toBeVisible();
    await expect
      .poll(() => requests.map((query) => Object.fromEntries(new URLSearchParams(query))))
      .toContainEqual({ ws: chat.id, path: imagePath, literal: "1" });
  } finally {
    observer.disconnect();
  }
});

it.each(["light", "dark"])(
  "keeps malformed KaTeX readable without exposing markup (%s)",
  async (theme) => {
    await themedViewport(390, 640, theme);
    await loadMath();
    const { container } = render(
      <Transcript>
        <div className="message-content">
          <MdBlock>{"$$\\invalidcmd{$$"}</MdBlock>
        </div>
      </Transcript>,
    );
    const error = await waitFor(() => {
      const element = get(".katex-error", container);
      expect(element).not.toBeNull();
      return element;
    });
    expect(error.textContent).toContain("\\invalidcmd");
    const bg = styleOf(document.documentElement).getPropertyValue("--bg-primary").trim();
    expect(paintedContrast(styleOf(error).color, [bg], { opaque: true })).toBeGreaterThanOrEqual(
      4.5,
    );
  },
);
