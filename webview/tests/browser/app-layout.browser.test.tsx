import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { Message } from "../../src/state/useServer";
import { FakeSocket, initFrame } from "../fakeSocket";
import { nextPaint, rowOffset, scrollGap as gap, scrollTo as move } from "../helpers/browser";
import {
  box,
  centerY,
  contentsRange,
  emulateMotion,
  emulateTouch,
  get,
  hover,
  mountSocketApp,
  openMobileSidebar,
  socketReceiver,
  styleOf,
  themes,
  useTheme,
} from "../helpers/appBrowserKit";
import { agent as makeAgent, message, workspace } from "../helpers/fixtures";
import { healViewport, settleScroller } from "../../src/viewport/viewportHeal";
import { paintedContrast } from "../helpers/contrast";
import "../../src/styles.css";

const agent = makeAgent("a");
const title = "A workspace with a title much too long for a phone to show on a single line";
const ws = workspace("w", { name: title, agents: [agent] });
const otherWorkspace = { ...ws, id: "other", name: "Other workspace" };
const turn = (i: number, extra: Partial<Message> = {}) =>
  message(`m${i}`, {
    timestamp: 1000 + i,
    content: `Reply ${i}\n\n${"A paragraph of work in progress. ".repeat(4)}`,
    ...extra,
  });
const history = Array.from({ length: 18 }, (_, i) => turn(i));
const fakeTimeouts = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
const advanceTimeouts = (ms: number) => {
  void act(() => vi.advanceTimersByTime(ms));
};
const bottom = (el: HTMLElement) => expect.poll(() => gap(el)).toBeLessThanOrEqual(1);

function connect(sock: FakeSocket, workspaces = [ws]) {
  const compact = {
    name: "compact",
    description: "Summarize the conversation before continuing",
    source: "extension",
  };
  const config = { ...initFrame([]).config, commands: [compact] };
  act(() => {
    sock.open();
    sock.receive(initFrame(workspaces, { config }));
  });
}
async function mountTranscript(workspaces: (typeof ws)[], width: number, height = 760) {
  await page.viewport(width, height);
  localStorage.clear();
  FakeSocket.instances = [];
  const { sock } = mountSocketApp();
  connect(sock, workspaces);
  return { scroll: get(".messages"), sock, ...socketReceiver(sock, ws.id) };
}
async function boot(
  tail: Message[] = [],
  { workspaces = [ws], hasMore = false, width = 390 } = {},
) {
  const transcript = await mountTranscript(workspaces, width);
  const { scroll, historyPage } = transcript;
  historyPage(ws.id, [...history, ...tail], { hasMore });
  expect(scroll.clientHeight).toBeGreaterThan(350);
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  await bottom(scroll);
  await nextPaint();
  return transcript;
}
const workspaceRow = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".task-item")].find((el) =>
    el.textContent?.includes(name),
  )!;

function chooseWorkspace(name: string) {
  if (window.innerWidth < 768) openMobileSidebar();
  fireEvent.click(workspaceRow(name));
}
afterEach(async () => {
  cleanup();
  delete document.documentElement.dataset.theme;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  await emulateTouch(false);
  await emulateMotion();
});

it("delays only a cold in-flight 25-row mobile page and never holds ready content", async () => {
  fakeTimeouts();
  const second = { ...ws, id: "later", name: "Cold conversation" };
  const failed = { ...ws, id: "failed", name: "Unreadable history" };
  const next = { ...ws, id: "next", name: "Another cold conversation" };
  const { scroll, sock, receive, historyPage } = await mountTranscript(
    [ws, second, failed, next],
    390,
    844,
  );
  const hint = () => scroll.querySelector(".history-loading");
  expect(sock.frames().at(-1)).toMatchObject({ type: "load_messages", limit: 25 });
  advanceTimeouts(119);
  expect(hint()).toBeNull();
  historyPage(ws.id, [turn(0)]);
  advanceTimeouts(1);
  expect(hint()).toBeNull();
  expect(get("#msg-m0")).not.toBeNull();

  chooseWorkspace(second.name);
  expect(get("#msg-m0")).toBeNull();
  expect(hint()).toBeNull();
  advanceTimeouts(119);
  chooseWorkspace(ws.name);
  advanceTimeouts(1);
  expect(hint()).toBeNull();
  expect(get("#msg-m0")).not.toBeNull();
  chooseWorkspace(second.name);
  advanceTimeouts(119);
  expect(hint()).toBeNull();
  advanceTimeouts(1);
  expect(hint()?.classList.contains("history-cold-reveal")).toBe(true);
  historyPage(second.id, []);
  expect(hint()).toBeNull();
  expect(scroll.querySelector(".empty-state")?.textContent).toBe(
    "Send a message to start working.",
  );

  chooseWorkspace(failed.name);
  using _log = vi.spyOn(console, "error").mockImplementation(() => {});
  receive({ type: "error", message: "History could not be read" });
  expect(hint()).not.toBeNull();
  chooseWorkspace(next.name);
  fireEvent.click(get(".error-toast"));
  expect(hint()).not.toBeNull();
});

it.each(themes)("compact avatar rings stay out of chat (%s)", async (theme) => {
  const agents = [agent, { ...agent, id: "b", name: "Second", avatar: "B" }];
  await boot([], { workspaces: [{ ...ws, agents }] });
  useTheme(theme);
  const chatAvatar = get("#msg-m0 .message-gutter .agent-avatar");
  const chipAvatars = [...document.querySelectorAll<HTMLElement>(".agents-chip .agent-avatar")];
  expect(chipAvatars).toHaveLength(2);
  const compactShadow = styleOf(chipAvatars[0]).boxShadow;
  const expectCompact = (avatar: HTMLElement) => {
    expect(avatar.classList.contains("agent-avatar-compact")).toBe(true);
    expect(styleOf(avatar).boxShadow).toBe(compactShadow);
  };
  for (const avatar of chipAvatars) {
    expectCompact(avatar);
    expect(styleOf(avatar).boxShadow).toContain("0px 0px 0px 1px");
  }
  expect(box(chipAvatars[1]).left).toBeLessThan(box(chipAvatars[0]).right);

  fireEvent.click(get(".agents-chip"));
  expect(get(".agents-chip").getAttribute("aria-pressed")).toBe("true");
  expect(styleOf(get(".agents-chip")).borderTopWidth).toBe("1px");
  expect(styleOf(get(".ap-session")).borderTopWidth).toBe("1px");
  expectCompact(get(".agents-panel .ap-agent > .agent-avatar"));
  fireEvent.click(get(".side-panel-close"));

  const input = get<HTMLTextAreaElement>("textarea");
  fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
  expectCompact(get(".mention-popup .agent-avatar"));
  fireEvent.change(input, { target: { value: "", selectionStart: 0 } });
  fireEvent.click(get("#msg-m0 .btn-quote"));
  expectCompact(get(".quote-bar .agent-avatar"));

  expect(chatAvatar.classList.contains("agent-avatar-compact")).toBe(false);
  expect(styleOf(chatAvatar).boxShadow).not.toBe(compactShadow);
});

it("follows a growing tail only until the reader moves up, and resumes at the bottom", async () => {
  const live = turn(18, { status: "streaming", content: "Working" });
  const { scroll, append, streamText } = await boot();
  append(live);
  expect(gap(scroll)).toBeLessThanOrEqual(1);
  const row = get("#msg-m18");
  expect(scroll.getAnimations()).toEqual([]);
  expect(row.getAnimations()).toEqual([]);
  const content = row.querySelector(".message-content")!;
  expect(content.getAnimations({ subtree: true })).toEqual([]);
  async function grow() {
    const oldHeight = scroll.scrollHeight;
    streamText(live.id, "\n\nAnother paragraph at the streaming tail.");
    await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(oldHeight);
    await nextPaint();
  }
  await grow();
  await bottom(scroll);
  expect(content.getAnimations({ subtree: true })).toEqual([]);
  // A coalesced native scroll has changed scrollTop but not notified App yet.
  scroll.scrollTop -= 3;
  const slightlyUp = scroll.scrollTop;
  streamText(live.id, ".");
  expect(scroll.scrollTop).toBe(slightlyUp);
  for (const top of [scroll.scrollTop - 40, 200]) {
    move(scroll, top);
    await grow();
    expect(scroll.scrollTop).toBe(top);
  }
  fireEvent.click(get(".jump-latest"));
  scroll.scrollTop -= 220;
  const beforeSend = scroll.scrollTop;
  append(turn(99));
  expect(get("#msg-m99")).toBeTruthy();
  expect(scroll.scrollTop).toBe(beforeSend);
  await nextPaint();
  expect(scroll.scrollTop).toBe(beforeSend);
  fireEvent.click(get(".jump-latest"));
  await grow();
  await bottom(scroll);
});

it("follows a delayed starting row without moving a reader who has scrolled up", async () => {
  const { scroll, receive, append } = await boot();
  const start = (i: number) => {
    const input = turn(i, {
      kind: "user",
      agentId: null,
      content: "Start the agent",
      status: "starting",
      queuedFor: agent.id,
    });
    append(input);
    return input;
  };
  const reveal = (input: Message) =>
    receive({
      type: "message_done",
      messageId: input.id,
      status: "starting",
      content: input.content,
      queuedFor: agent.id,
      pendingDelivery: "starting",
    });
  const input = start(99);
  expect(scroll.querySelector(".message-starting")).toBeNull();
  reveal(input);
  expect(get(`#msg-${input.id} + .message-starting`)).not.toBeNull();
  await nextPaint();
  expect(gap(scroll)).toBeLessThanOrEqual(1);
  receive({
    type: "message_done",
    messageId: input.id,
    status: "error",
    content: input.content,
    queuedFor: null,
  });

  move(scroll, 200);
  const next = start(100);
  reveal(next);
  expect(get(`#msg-${next.id} + .message-starting`)).not.toBeNull();
  await nextPaint();
  expect(scroll.scrollTop).toBe(200);
});

function reply(i: number, messageId: string) {
  return turn(i, {
    kind: "user",
    forwardRef: {
      messageId,
      fromAgent: agent.name,
      fromAvatar: agent.avatar,
      preview: "Quoted reply",
    },
  });
}

function expectInView(scroll: HTMLElement, target: HTMLElement) {
  const viewport = box(scroll);
  const rect = box(target);
  expect(rect.top).toBeGreaterThanOrEqual(viewport.top);
  expect(rect.bottom).toBeLessThanOrEqual(viewport.bottom);
}

const jumpViewports = [
  { name: "mobile dark, reduced motion", width: 390, theme: "dark", motion: "reduce" },
  { name: "desktop light, default motion", width: 1200, theme: "light", motion: "no-preference" },
];
it.each(jumpViewports)(
  "quote and search jumps preserve search focus ($name)",
  async ({ width, theme, motion }) => {
    await emulateMotion(motion);
    const { scroll, receive, sock } = await boot([reply(18, "m3")], { width });
    useTheme(theme);
    const search = get<HTMLInputElement>(".search-bar input");
    fireEvent.change(search, { target: { value: "keep the query" } });
    fireEvent.click(get("#msg-m18 .forward-ref-icon"));
    expect(document.activeElement).toBe(get("#msg-m3.message-highlight"));
    expectInView(scroll, get("#msg-m3"));
    expect(search.value).toBe("keep the query");
    expect(sock.frames().filter(({ type }) => type === "load_messages")).toHaveLength(1);
    fakeTimeouts();
    advanceTimeouts(1000);
    search.focus();
    fireEvent.change(search, { target: { value: "needle" } });
    receive({
      type: "search_results",
      query: "needle",
      hits: [
        {
          workspaceId: "w",
          workspaceName: title,
          messageId: "m7",
          timestamp: 1007,
          snippet: "needle",
        },
      ],
    });
    fireEvent.click(get(".search-result-item"));
    expect([...document.querySelectorAll(".message-highlight")]).toEqual([get("#msg-m7")]);
    expect(document.activeElement).not.toBe(get("#msg-m7"));
    expectInView(scroll, get("#msg-m7"));
    advanceTimeouts(1000);
    expect(get("#msg-m7.message-highlight")).not.toBeNull();
    fireEvent.click(get(".jump-latest"));
    expect(gap(scroll)).toBeLessThanOrEqual(1);
    expect(document.querySelector(".message-highlight")).toBeNull();
  },
);

it("pages back to a quote and recovers from a reference missing from history", async () => {
  const { scroll, sock, historyPage } = await boot(
    [reply(18, "m-2"), reply(19, "deleted"), reply(20, "m3")],
    { hasMore: true },
  );
  fireEvent.click(get("#msg-m18 .forward-ref"));
  for (const [cursor, previous] of [
    [history[0], turn(-1)],
    [turn(-1), turn(-2)],
  ]) {
    expect(sock.frames().at(-1)).toMatchObject({ type: "load_messages", before: cursor.timestamp });
    historyPage(ws.id, [previous], { before: cursor.timestamp, hasMore: true });
  }
  await expect.poll(() => get("#msg-m-2").matches(".message-highlight")).toBe(true);
  await expect.poll(() => scroll.scrollTop).toBe(0);
  expectInView(scroll, get("#msg-m-2"));

  scroll.style.overflowAnchor = "none";
  move(scroll, 360);
  fireEvent.click(get("#msg-m19 .forward-ref"));
  move(scroll, 500);
  const anchor = get("#msg-m3");
  const top = box(anchor).top;
  historyPage(ws.id, [turn(-3)], { before: turn(-2).timestamp, hasMore: false });
  await nextPaint();
  expect(get("#msg-m-3")).toBeTruthy();
  expect(box(anchor).top).toBeCloseTo(top, 0);
  const sent = sock.frames().length;
  fireEvent.click(get("#msg-m19 .forward-ref"));
  expect(document.querySelector(".message-highlight")).toBeNull();
  expect(sock.frames()).toHaveLength(sent);
  expect(box(anchor).top).toBeCloseTo(top, 0);
  fireEvent.click(get("#msg-m20 .forward-ref"));
  await expect.poll(() => get("#msg-m3").matches(".message-highlight")).toBe(true);
});

it("does not take focus or seek when a paged quote arrives after new reader input", async () => {
  const { scroll, historyPage } = await boot([reply(18, "m-2")], { hasMore: true });
  move(scroll, 350);
  fireEvent.click(get("#msg-m18 .forward-ref"));
  fireEvent.wheel(scroll, { deltaY: -80 });
  move(scroll, 270);
  const anchor = box("#msg-m3").top;
  historyPage(ws.id, [turn(-2)], { before: history[0].timestamp, hasMore: false });
  expect(get("#msg-m-2")).toBeTruthy();
  expect(document.querySelector(".message-highlight")).toBeNull();
  expect(document.activeElement).not.toBe(get("#msg-m-2"));
  expect(box("#msg-m3").top).toBeCloseTo(anchor, 0);
});

it("keeps a quote from another workspace visible without paging unrelated history", async () => {
  const { sock, historyPage } = await boot([], { workspaces: [ws, otherWorkspace] });
  fireEvent.click(get("#msg-m3 .btn-quote"));
  expect(get("button.quote-bar-content")).toBeTruthy();
  chooseWorkspace(otherWorkspace.name);
  historyPage(otherWorkspace.id, [turn(100)], { hasMore: true });
  const sent = sock.frames().length;
  const preview = get("div.quote-bar-content");
  expect(preview.textContent).toContain("Reply 3");
  fireEvent.click(preview);
  expect(sock.frames()).toHaveLength(sent);
});

it("jumps from the composer preview and closes the quote without a second jump", async () => {
  const { scroll } = await boot();
  const target = get("#msg-m3");
  fireEvent.click(get("#msg-m3 .btn-quote"));
  const preview = get("button.quote-bar-content");
  const close = get("button.quote-bar-close");
  expect(preview.nextElementSibling).toBe(close);
  fakeTimeouts();
  preview.focus();
  await userEvent.keyboard("{Enter}");
  expect(target.matches(".message-highlight")).toBe(true);
  expect(document.activeElement).toBe(target);
  expectInView(scroll, target);
  expect(get(".quote-bar-content")).toBe(preview);
  advanceTimeouts(2000);
  expect(target.matches(".message-highlight")).toBe(false);

  move(scroll, scroll.scrollHeight);
  fireEvent.click(close);
  advanceTimeouts(100);
  expect(document.querySelector(".quote-bar")).toBeNull();
  expect(target.matches(".message-highlight")).toBe(false);
  expect(gap(scroll)).toBeLessThanOrEqual(1);
});

function textCenterY(node: Node) {
  const boxes = [...contentsRange(node).getClientRects()].filter(
    ({ width, height }) => width > 0 && height > 0,
  );
  expect(boxes.length).toBeGreaterThan(0);
  return (
    (Math.min(...boxes.map((box) => box.top)) + Math.max(...boxes.map((box) => box.bottom))) / 2
  );
}

function expectAlignedCenter(element: HTMLElement, root: HTMLElement, label?: string) {
  expect(Math.abs(centerY(box(element)) - centerY(box(root))), label).toBeLessThanOrEqual(0.75);
}

function expectQuoteCenters(root: HTMLElement, selectors: string[]) {
  for (const selector of selectors) {
    const element = root.querySelector<HTMLElement>(selector)!;
    expectAlignedCenter(element, root, selector);
    expect(styleOf(element).lineHeight, selector).toBe("16px");
  }
}

function expectCenteredFlex(elements: HTMLElement[]) {
  for (const element of elements) {
    const style = styleOf(element);
    expect(style, element.className).toMatchObject({ display: "flex", alignItems: "center" });
  }
}

function expectTextCentered(node: Node, root: HTMLElement, label?: string) {
  expect(Math.abs(textCenterY(node) - centerY(box(root))), label).toBeLessThanOrEqual(1);
}

function expectSingleLinePreview(preview: HTMLElement, clipped: boolean) {
  if (clipped) expect(preview.scrollWidth).toBeGreaterThan(preview.clientWidth);
  expect(box(preview).height).toBe(16);
  expect(styleOf(preview)).toMatchObject({ textOverflow: "ellipsis", whiteSpace: "nowrap" });
}

const quoteWidths = [
  { name: "mobile 390px", width: 390 },
  { name: "desktop 1200px", width: 1200 },
];
it.each(quoteWidths)("centers every quoted-strip mark ($name)", async ({ width }) => {
  const quoted = reply(18, "m3");
  quoted.forwardRef!.preview = "A quoted preview that must still truncate. ".repeat(8);
  await boot([quoted], { width });
  fireEvent.click(get("#msg-m3 .btn-quote"));

  const forward = get("#msg-m18 .forward-ref");
  const forwardAgent = get("#msg-m18 .forward-ref-agent");
  const forwardIcon = get("#msg-m18 .forward-ref-icon");
  const forwardPreview = get("#msg-m18 .forward-ref-preview");
  expect(styleOf(forward).lineHeight).toBe("16px");
  expectQuoteCenters(forward, [".forward-ref-icon", ".forward-ref-agent", ".forward-ref-preview"]);
  expectAlignedCenter(get("#msg-m18 .agent-avatar"), forwardAgent);
  expectCenteredFlex([forwardIcon, forwardAgent]);
  expectTextCentered(forwardIcon, forward);
  expectTextCentered(forwardPreview, forward);
  expectTextCentered(forwardAgent.lastChild!, forward, "quoted author text");
  expectSingleLinePreview(forwardPreview, true);

  const bar = get(".quote-bar");
  const content = get(".quote-bar-content");
  const close = get(".quote-bar-close");
  const quoteAgent = get(".quote-bar-agent");
  const quotePreview = get(".quote-bar-preview");
  expect(styleOf(bar).lineHeight).toBe("16px");
  expectQuoteCenters(bar, [".quote-bar-content", ".quote-bar-close"]);
  expectQuoteCenters(content, [".quote-bar-agent", ".quote-bar-preview"]);
  expectAlignedCenter(get(".quote-bar .agent-avatar"), quoteAgent);
  expectCenteredFlex([quoteAgent, close]);
  expectTextCentered(close, bar);
  expectTextCentered(quoteAgent.lastChild!, content, "composer author text");
  expectTextCentered(quotePreview, content);
  expectSingleLinePreview(quotePreview, width === 390);
  expect(
    new Set([...contentsRange(quotePreview).getClientRects()].map((box) => box.top)).size,
  ).toBe(1);
});

const quoteSurfaces = [
  { name: "desktop pointer", width: 1200, touch: false, motion: "no-preference" },
  { name: "mobile touch", width: 390, touch: true, motion: "no-preference" },
  { name: "desktop reduced motion", width: 1200, touch: false, motion: "reduce" },
].flatMap((scenario) => themes.map((theme) => ({ ...scenario, theme })));
it.each(quoteSurfaces)(
  "keeps the quote surface distinct ($name, $theme)",
  async ({ theme, width, touch, motion }) => {
    await emulateMotion(motion);
    if (touch) await emulateTouch(true);
    await boot([], { width });
    useTheme(theme);
    expect(matchMedia("(hover: hover)").matches).toBe(!touch);
    fireEvent.click(get("#msg-m3 .btn-quote"));
    const dock = get(".input-area");
    const bar = get(".quote-bar");
    const content = get("button.quote-bar-content");
    const close = get("button.quote-bar-close");
    const controls = [get(".quote-bar-agent"), get(".quote-bar-preview"), close];
    await hover(get(".panel-header"));

    const colors = () => ({
      dock: styleOf(dock).backgroundColor,
      bar: styleOf(bar).backgroundColor,
      border: styleOf(bar).borderTopColor,
      content: styleOf(content).backgroundColor,
    });
    const expectReadableSurface = ({ dock, bar, border, content }: ReturnType<typeof colors>) => {
      expect(content).toBe("rgba(0, 0, 0, 0)");
      expect(paintedContrast(bar, [dock], { opaque: true })).toBeGreaterThan(1.05);
      expect(paintedContrast(border, [dock], { opaque: true })).toBeGreaterThan(1.1);
      for (const control of controls) {
        expect(
          paintedContrast(styleOf(control).color, [dock, bar, content], { opaque: true }),
          control.className,
        ).toBeGreaterThanOrEqual(4.5);
      }
    };
    const rest = colors();
    const barStyle = styleOf(bar);
    expect(barStyle).toMatchObject({ borderTopWidth: "1px", borderLeftWidth: "3px" });
    for (const duration of barStyle.transitionDuration.split(", "))
      expect(duration).toBe(motion === "reduce" ? "0s" : "0.12s");
    if (motion !== "reduce") {
      expect(barStyle.transitionProperty).toContain("background-color");
      expect(barStyle.transitionProperty).toContain("border-color");
    }
    expectReadableSurface(rest);

    const expectVisibleFocus = (element: HTMLElement) => {
      expect(document.activeElement).toBe(element);
      expect(element.matches(":focus-visible")).toBe(true);
    };
    content.focus();
    await userEvent.keyboard("{Tab}");
    expectVisibleFocus(close);
    expect(styleOf(close).outlineStyle).not.toBe("none");
    expect(Number.parseFloat(styleOf(close).outlineWidth)).toBeGreaterThan(0);
    expectReadableSurface(colors());
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expectVisibleFocus(content);
    expect(styleOf(content).outlineWidth).toBe("2px");
    expectReadableSurface(colors());

    await hover(content);
    if (touch) {
      expect(content.matches(":hover")).toBe(true);
      await nextPaint();
      expect(colors()).toEqual(rest);
      return;
    }
    const settleQuoteTransition = async () => {
      const animations = bar.getAnimations();
      if (motion === "reduce") expect(animations).toEqual([]);
      else await Promise.all(animations.map((animation) => animation.finished));
    };
    await expect.poll(() => colors().bar).not.toBe(rest.bar);
    await settleQuoteTransition();
    const hovered = colors();
    expect(hovered.bar).not.toBe(rest.bar);
    expect(hovered.border).not.toBe(rest.border);
    expectReadableSurface(hovered);

    await hover(close);
    await settleQuoteTransition();
    expectReadableSurface(colors());
    expect(styleOf(close).color).toBe(styleOf(get(".quote-bar-agent")).color);
  },
);

it("fits the phone header and composer, and keeps the bottom in view while composing", async () => {
  const { scroll } = await boot();
  const header = box(".panel-header-top");
  const heading = get(".panel-title");
  const chip = box(".agents-chip");
  const label = box(heading);
  expect(heading.scrollWidth).toBeGreaterThan(heading.clientWidth);
  expect(styleOf(heading).textOverflow).toBe("ellipsis");
  expect(label.right).toBeLessThanOrEqual(chip.left);
  expect(label.top).toBeLessThan(chip.bottom);
  expect(label.bottom).toBeGreaterThan(chip.top);
  expect(chip.right).toBeLessThanOrEqual(header.right);
  const input = get<HTMLTextAreaElement>("textarea");
  expect(input.placeholder).toBe("Message, or / for commands");
  fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
  const command = get(".command-item");
  expect(box(".command-desc").top).toBeGreaterThanOrEqual(
    box(command.querySelector(".command-name")!).bottom,
  );
  fireEvent.change(input, { target: { value: "" } });
  await nextPaint();
  const oldHeight = scroll.clientHeight;
  fireEvent.change(input, { target: { value: "A longer draft\n".repeat(10) } });
  await expect.poll(() => scroll.clientHeight).toBeLessThan(oldHeight);
  await bottom(scroll);
  fireEvent.change(input, { target: { value: "A shorter draft" } });
  await expect.poll(() => scroll.clientHeight).toBe(oldHeight);
  await bottom(scroll);
  await nextPaint();

  // Disable Chromium's native anchor correction to exercise the app's own
  // one-pixel settle guard, which is needed on WebKit.
  scroll.style.overflowAnchor = "none";
  await nextPaint();
  const before = scroll.scrollTop;
  input.style.height = `${parseFloat(styleOf(input).height) + 1}px`;
  expect(scroll.clientHeight).toBe(oldHeight - 1);
  await nextPaint();
  expect(scroll.scrollTop).toBe(before);

  move(scroll, 200);
  fireEvent.change(input, { target: { value: "A longer draft\n".repeat(10) } });
  await expect.poll(() => scroll.clientHeight).toBeLessThan(oldHeight - 1);
  await nextPaint();
  expect(scroll.scrollTop).toBe(200);
});

it.each(["no-preference", "reduce"])(
  "opens the drawer in place and shields a second tap (%s)",
  async (motion) => {
    await emulateMotion(motion);
    const { scroll } = await boot([], { workspaces: [ws, otherWorkspace] });
    move(scroll, 220);
    const geometry = () => {
      const { x, y, width, height } = box(scroll);
      return [x, y, width, height, scroll.scrollTop];
    };
    const before = geometry();
    openMobileSidebar();
    const sidebar = get(".sidebar-open");
    expect(box(sidebar).left).toBe(0);
    expect(styleOf(sidebar).animationName).toBe(motion === "reduce" ? "none" : "chrome-reveal");
    expect(geometry()).toEqual(before);
    await nextPaint();
    expect(geometry()).toEqual(before);
    const target = workspaceRow(otherWorkspace.name);
    const { x, y, width, height } = box(target);
    fireEvent.click(target);
    expect(box(sidebar).right).toBe(0);
    const shield = get(".sidebar-overlay.closing");
    expect(document.elementFromPoint(x + width / 2, y + height / 2)).toBe(shield);
    fireEvent.click(shield);
    expect(document.querySelector(".sidebar-open")).toBeNull();
    await expect.poll(() => document.querySelector(".sidebar-overlay")).toBeNull();
  },
);

it("anchors a prepend that crosses into the windowed range after an earlier quote jump", async () => {
  const { scroll, append, historyPage, sock } = await boot([turn(18), turn(19), reply(20, "m19")], {
    hasMore: true,
  });
  scroll.style.overflowAnchor = "none";
  fireEvent.click(get("#msg-m20 .forward-ref"));
  expect(document.activeElement?.id).toBe("msg-m19");
  await nextPaint();
  move(scroll, 40);
  expect(sock.frames().at(-1)).toMatchObject({
    type: "load_messages",
    before: history[0].timestamp,
  });
  const offset = () => rowOffset(scroll, get("#msg-m0"));
  const before = offset();
  append(turn(99, { content: "New content below\n\n".repeat(20) }));
  await nextPaint();
  expect(offset()).toBe(before);
  const older = Array.from({ length: 50 }, (_, i) => turn(i - 50));
  older.at(-1)!.content = `\`\`\`ts\nconst long = '${"abcdef".repeat(90)}';\n\`\`\``;
  historyPage(ws.id, older, { before: history[0].timestamp, hasMore: true });
  await nextPaint();
  expect(Math.abs(offset() - before)).toBeLessThanOrEqual(3);
  const code = get("#msg-m-1 pre");
  code.scrollLeft = 100;
  expect(code.scrollLeft).toBe(100);
  const inner = get("#msg-m-1 pre code");
  inner.scrollLeft = 100;
  expect(inner.scrollLeft).toBe(0);
  expect(scroll.scrollWidth).toBe(scroll.clientWidth);
  expect(get("#msg-m-1").getAnimations({ subtree: true })).toEqual([]);
});

const readingViewports = [
  { name: "desktop 1280px, light", width: 1280, theme: "light" },
  { name: "mobile 390px, dark", width: 390, theme: "dark" },
];
it.each(readingViewports)(
  "bounds the paged 350+ row reading stream ($name)",
  async ({ width, theme }) => {
    const { scroll, sock, receive, historyPage } = await mountTranscript(
      [ws, otherWorkspace],
      width,
      844,
    );
    useTheme(theme);
    scroll.style.overflowAnchor = "none";
    const summary = {
      kind: "tool_use",
      toolName: "Bash",
      toolUseId: "test",
      content: "**Bash**",
      bodyLength: 2000,
      resultLength: 2000,
      contentOffset: 0,
    };
    let messages = Array.from({ length: 415 }, (_, index) => {
      const i = index - 50;
      return i === 364
        ? reply(i, "m160")
        : i === 160
          ? turn(i, { detail: "summary", events: [summary], content: "**Readable** detail anchor" })
          : turn(i, {
              content: `Reply ${i}\n\n${"Variable-height reading text. ".repeat((index % 12) + 1)}`,
            });
    });
    const newestLimit = width < 768 ? 25 : 50;
    async function servePage(socket: FakeSocket, before?: number, since = 0) {
      const request = () =>
        socket
          .frames()
          .slice(since)
          .reverse()
          .find((frame) => frame.type === "load_messages" && frame.workspaceId === ws.id);
      const limit = before === undefined ? newestLimit : 50;
      await expect.poll(() => request()?.limit).toBe(limit);
      expect(request()?.before).toBe(before);
      const end =
        before === undefined ? messages.length : messages.findIndex((m) => m.timestamp === before);
      const start = Math.max(0, end - limit);
      socketReceiver(socket).historyPage(
        ws.id,
        messages.slice(start, before === undefined ? end : end + 1),
        { before: before ?? null, hasMore: start > 0 },
      );
      await nextPaint();
      return messages[start];
    }
    const bounded = () =>
      expect(scroll.querySelectorAll("[data-transcript-row]").length).toBeLessThanOrEqual(45);
    const loaded = () => Number(get(".messages-content").dataset.loadedMessages);
    const y = (id: string) => rowOffset(scroll, get(`#msg-${id}`));
    // Exercise a resize before any scroll notification saves a reading position.
    const deferScroll = (event: Event) => event.stopImmediatePropagation();
    if (width >= 768) scroll.addEventListener("scroll", deferScroll, true);
    let oldest = await servePage(sock);
    await bottom(scroll);
    expect(loaded()).toBe(newestLimit);
    const latest = async () => {
      fireEvent.click(get(".jump-latest"));
      await bottom(scroll);
      expect(get("#msg-m364")).not.toBeNull();
    };
    if (width >= 768) {
      await page.viewport(920, 844);
      await nextPaint();
      expect(gap(scroll)).toBeLessThanOrEqual(1);
      await page.viewport(width, 844);
      await bottom(scroll);
      scroll.removeEventListener("scroll", deferScroll, true);
    }
    async function prepend(socket: FakeSocket) {
      const since = socket.frames().length;
      move(scroll, 0);
      const before = y(oldest.id);
      const previous = oldest;
      oldest = await servePage(socket, oldest.timestamp, since);
      expect(Math.abs(y(previous.id) - before)).toBeLessThanOrEqual(3);
      bounded();
    }
    for (let i = 0; i < 7; i++) await prepend(sock);
    expect(loaded()).toBe(newestLimit + 350);
    await latest();
    expect(get("#msg-m160")).toBeNull();
    const quote = get("#msg-m364 .forward-ref");
    quote.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(get("#msg-m160"));
    expectInView(scroll, get("#msg-m160"));
    bounded();

    const anchor = "m162";
    move(scroll, scroll.scrollTop + y(anchor) + 9);
    await nextPaint();
    const anchored = y(anchor);
    const steps = () => get<HTMLButtonElement>("#msg-m160 .step-header button");
    fireEvent.click(steps());
    expect(sock.frames()).toContainEqual(
      expect.objectContaining({ type: "load_message_details", messageId: "m160" }),
    );
    const content = "**Bash**\n```bash\n" + "echo sample\n".repeat(50) + "```";
    const detail = { ...summary, content, toolResult: "result" };
    receive({ type: "message_details", messageId: "m160", events: [detail] });
    await nextPaint();
    const expectAnchored = () => expect(Math.abs(y(anchor) - anchored)).toBeLessThanOrEqual(3);
    expectAnchored();
    const input = get<HTMLTextAreaElement>("textarea");
    const height = scroll.clientHeight;
    const headerY = box(steps()).top;
    fireEvent.change(input, { target: { value: "A longer draft\n".repeat(10) } });
    await expect.poll(() => scroll.clientHeight).toBeLessThan(height);
    expect(box(steps()).top).toBeCloseTo(headerY, 0);
    fireEvent.change(input, { target: { value: "" } });
    input.focus();
    const paragraph = get("#msg-m160 .message-content p");
    const selection = window.getSelection()!;
    const range = contentsRange(paragraph);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(scroll.contains(document.activeElement)).toBe(false);
    move(scroll, scroll.scrollHeight);
    await expect.poll(() => get("#msg-m162")).toBeNull();
    expect(get("#msg-m364")).not.toBeNull();
    expect(get("#msg-m160 .message-content p")).toBe(paragraph);
    expect(selection.getRangeAt(0)).toBe(range);
    expect(selection.toString()).toBe("Readable detail anchor");
    const clipboardData = new DataTransfer();
    fireEvent(
      paragraph,
      new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }),
    );
    expect(clipboardData.getData("text/plain")).toBe("**Readable** detail anchor");
    selection.removeAllRanges();

    // Close the open trace only after its row has unmounted and remounted.
    move(scroll, scroll.scrollTop * 0.75);
    await expect.poll(() => get("#msg-m160")).toBeNull();
    await latest();
    fireEvent.click(get("#msg-m364 .forward-ref"));
    await expect.poll(() => steps()?.getAttribute("aria-expanded")).toBe("true");
    move(scroll, scroll.scrollTop + y(anchor) - anchored);
    await nextPaint();
    fireEvent.click(steps());
    await nextPaint();
    expectAnchored();

    receive({ type: "message_removed", messageId: "m160" });
    messages = messages.filter((message) => message.id !== "m160");
    await nextPaint();
    expect(get("#msg-m160")).toBeNull();
    expect(get("#msg-m162").textContent).toContain("Reply 162");
    expectAnchored();

    for (const nextWidth of [width === 390 ? 1280 : 390, width]) {
      const before = get(".messages-content").clientWidth;
      await page.viewport(nextWidth, 844);
      await nextPaint();
      expect(get(".messages-content").clientWidth).not.toBe(before);
      expectAnchored();
    }

    chooseWorkspace(otherWorkspace.name);
    historyPage(otherWorkspace.id, [turn(600)], { hasMore: false });
    expect(get(".messages")).toBe(scroll);
    const switchRequest = sock.frames().length;
    chooseWorkspace(ws.name);
    await servePage(sock, undefined, switchRequest);
    expect(get(".messages")).toBe(scroll);
    expectAnchored();
    fireEvent.change(input, { target: { value: "half a thought" } });
    input.setSelectionRange(4, 4);

    fakeTimeouts();
    act(() => sock.drop());
    advanceTimeouts(2_000);
    const next = FakeSocket.instances.at(-1)!;
    expect(next).not.toBe(sock);
    connect(next, [ws, otherWorkspace]);
    vi.useRealTimers();
    await servePage(next);
    expectAnchored();
    expect(get("textarea")).toBe(input);
    expect(input).toMatchObject({ value: "half a thought", selectionStart: 4 });

    await latest();
    await prepend(next);
    expect(loaded()).toBe(messages.length);
    const first = get("[data-window-first] .message");
    const firstIndex = messages.findIndex((message) => `msg-${message.id}` === first.id);
    expect(firstIndex).toBeGreaterThan(0);
    const neighbor = `msg-${messages[firstIndex - 1].id}`;
    expect(get(`#${neighbor}`)).toBeNull(); // Must actually cross an unmounted edge.
    const edge = first.querySelector<HTMLButtonElement>(".btn-quote")!;
    edge.focus({ preventScroll: true });
    expect(document.activeElement).toBe(edge);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement?.closest(".message")?.id).toBe(neighbor);
    bounded();
  },
);

it("heals the shell without moving a reader, then can settle the transcript at the end", async () => {
  const { scroll } = await boot();
  move(scroll, 120);
  healViewport(get(".app"), scroll);
  await nextPaint();
  expect(scroll.scrollTop).toBe(120);
  expect(box(".app").height).toBe(window.innerHeight);
  settleScroller(scroll, true);
  expect(gap(scroll)).toBe(1);
  await nextPaint();
  expect(gap(scroll)).toBe(0);
});
