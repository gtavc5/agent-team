import { act, fireEvent, render } from "@testing-library/react";
import type {} from "@vitest/browser-playwright";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import journey from "../../../service/tests/corpus/anon-journey.jsonl?raw";
import { readTracePage } from "../../../shared/subagent-trace";
import { EventItem } from "../../src/chat/messages";
import { buildFrames, DEMO_WS_ID, frameDelay, LAYOUT_TURN_ID } from "../../src/dev/replayFixture";
import type { Message, StreamEvent, Workspace } from "../../src/domain/client";
import { FakeSocket, initFrame, searchReply } from "../fakeSocket";
import {
  cleanupSocketApp,
  contentsRange,
  emulateTouch,
  get,
  mountSocketApp,
  socketReceiver,
  tapCenter,
} from "../helpers/appBrowserKit";
import { nextPaint, scrollGap, scrollTo, themedViewport } from "../helpers/browser";
import { agent as makeAgent, message, subagentEvent, workspace } from "../helpers/fixtures";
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
const bottom = (scroll: HTMLElement) => expect.poll(() => scrollGap(scroll)).toBeLessThanOrEqual(2);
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
  return { scroll: get(".messages"), sock, view, ...socketReceiver(sock, chat.id) };
}

async function chooseWorkspace(name: string) {
  if (innerWidth < 768) fireEvent.click(get(".mobile-menu-btn"));
  await page.getByText(name, { exact: true }).click();
}

afterEach(() => {
  cleanupSocketApp();
  document.getSelection()?.removeAllRanges();
  vi.useRealTimers();
});

it("keeps the same reader through paging, detail, eviction and reconnect", async () => {
  const { scroll, sock, receive, historyPage } = await boot(1280, "light", [chat, other]);
  const summary = {
    kind: "tool_use",
    toolName: "Bash",
    toolUseId: "reading-tool",
    content: "**Bash**",
    bodyLength: 2000,
    resultLength: 2000,
    contentOffset: 0,
  };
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
  async function serve(socket: FakeSocket, before?: number, since = 0) {
    const request = () =>
      socket
        .frames()
        .slice(since)
        .reverse()
        .find(({ type, workspaceId }) => type === "load_messages" && workspaceId === chat.id);
    await expect.poll(() => request()?.limit).toBe(50);
    expect(request()?.before).toBe(before);
    const end =
      before === undefined ? messages.length : messages.findIndex((m) => m.timestamp === before);
    const start = Math.max(0, end - 50);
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
  let oldest = await serve(sock);
  await bottom(scroll);

  async function prepend(socket: FakeSocket) {
    const since = socket.frames().length;
    scrollTo(scroll, 0);
    const previous = oldest;
    oldest = await serve(socket, previous.timestamp, since);
    expect(row(previous.id)).not.toBeNull();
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
  bounded();

  const anchor = "m162";
  const steps = () => get<HTMLButtonElement>("#msg-m160 .step-header button");
  fireEvent.click(steps());
  expect(sock.frames("load_message_details")).toEqual([
    expect.objectContaining({ messageId: "m160", workspaceId: chat.id }),
  ]);
  const result = get("#msg-m160 .btn-diff");
  fireEvent.click(result);
  expect(result.getAttribute("aria-busy")).toBe("true");
  const content = "**Bash**\n```bash\n" + "echo sample\n".repeat(50) + "```";
  receive({
    type: "message_details",
    messageId: "m160",
    events: [{ ...summary, content, toolResult: "result" }],
  });
  await nextPaint();
  expect(row("m160").textContent).toContain("echo sample");
  expect(row("m160").querySelector(".event-result")?.textContent).toBe("result");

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
  fireEvent.click(steps());
  await nextPaint();

  await chooseWorkspace(other.name);
  historyPage(other.id, [prompt(600)], { hasMore: false });
  expect(row("m600").textContent).toContain("Reply 600");
  const returnRequest = sock.frames().length;
  await chooseWorkspace(chat.name);
  await serve(sock, undefined, returnRequest);
  expect(row(anchor).textContent).toContain("Reply 162");
  const input = get<HTMLTextAreaElement>("textarea");
  fireEvent.change(input, { target: { value: "half a thought" } });
  input.setSelectionRange(4, 4);

  const fresh = reconnect(sock, [chat, other]);
  await serve(fresh);
  expect(row(anchor).textContent).toContain("Reply 162");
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
});

it("retries the cursor for a missing reader anchor after reconnect without following the new tail", async () => {
  const { scroll, sock, historyPage } = await boot(1280, "light");
  const priorHistory = history(30);
  historyPage(chat.id, priorHistory, { hasMore: false });
  await bottom(scroll);
  await scrollAndPaint(scroll, row("m10").offsetTop + 17);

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
  await expect.poll(jump, { message: "JR01_OFFSCREEN" }).not.toBeNull();

  const growAt = async (top: number) => {
    scrollTo(scroll, top);
    await expect.poll(jump, { message: "JR02_VISIBLE" }).toBeNull();
    expect(scrollGap(scroll)).toBeGreaterThan(150);
    const before = scroll.scrollHeight;
    streamText("m12", "\n\nTail extension.\n\n".repeat(12));
    await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(before);
    await nextPaint();
    expect(jump()).toBeNull();
  };
  await growAt(Math.max(0, row("m12").offsetTop - scroll.clientHeight + 100));
  await growAt(row("m12").offsetTop + 120);

  const actions = (JSON.parse(journey) as { actions: string[] }).actions.slice(0, 2);
  expect(actions).toEqual(["workspace.switch", "workspace.switch"]);
  for (const target of actions.map((_, index) => [other, chat][index])) {
    await chooseWorkspace(target.name);
    if (target === other) historyPage(other.id, [prompt(99)], { hasMore: false });
  }
  await nextPaint();
  expect(jump()).toBeNull();

  append(prompt(13, { status: "streaming", content: "Newer message below the viewport." }));
  await expect.poll(jump, { message: "JR05_NEW_TAIL" }).not.toBeNull();
  const button = view.getByRole("button", { name: /Jump to latest/ });
  get("textarea").focus();
  for (let i = 0; i < 6 && document.activeElement !== button; i++)
    await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(button);
  await userEvent.keyboard("{Enter}");
  await bottom(scroll);
  expect(jump()).toBeNull();
});

it("scopes reading expansions to their workspace and carries the picked quote", async () => {
  const { historyPage } = await boot(1280, "light", [chat, other]);
  const trace = (content: string): StreamEvent[] => [{ kind: "thinking", content }];
  const source = prompt(1, { agentId: agent.id, content: "Reader reply" });
  historyPage(chat.id, [{ ...source, events: trace("Reasoning in the reader room") }]);
  fireEvent.click(get("#msg-m1 .trace-header-toggle"));
  expect(row("m1").textContent).toContain("Reasoning in the reader room");
  fireEvent.click(get("#msg-m1 .btn-quote"));
  expect(get("button.quote-bar-content")).not.toBeNull();

  await chooseWorkspace(other.name);
  historyPage(other.id, [prompt(1, { events: trace("Other room reasoning") })], {
    hasMore: true,
  });
  const toggle = get("#msg-m1 .trace-header-toggle");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(row("m1").textContent).not.toContain("Reasoning in the reader room");
  const crossSession = get("div.quote-bar-content");
  expect(get(".quote-bar-agent", crossSession).textContent).toContain(agent.name);
  expect(get(".quote-bar-preview", crossSession).textContent).toBe("Reader reply");
  fireEvent.click(toggle);
  expect(row("m1").textContent).toContain("Other room reasoning");

  await chooseWorkspace(chat.name);
  expect(get("button.quote-bar-content").textContent).toContain("Reader reply");
});

it(
  "reveals matching HTML and open diagram source until the search is dismissed",
  { timeout: 25000 },
  async () => {
    const { sock, receive, historyPage } = await boot(1280, "light");
    const msg = prompt(1, {
      content:
        "intro\n\n```html\n<p>needle</p><script>let clicks = 0</script>\n```\n\n```dot\ndigraph { needle -> end }\n```",
    });
    historyPage(chat.id, [msg], { hasMore: false });
    await page.getByRole("button", { name: "Preview diagram" }).click();
    const graphic = page.getByRole("button", { name: "Enlarge diagram" });
    await expect.element(graphic).toBeVisible();
    await page.getByRole("button", { name: "Run JS" }).click();
    const sandbox = get<HTMLIFrameElement>("#msg-m1 iframe").contentWindow!;
    const search = page.getByPlaceholder("Search messages…");
    await search.fill("intro needle");
    await expect.poll(() => sock.frames("search").length).toBe(1);
    receive(searchReply("intro needle", chat, msg));
    fireEvent.click(get(".search-result-item"));
    await expect.poll(() => CSS.highlights.get("search-hits")?.size).toBe(3);
    const sourceHits = [...CSS.highlights.get("search-hits")!].filter(
      (range) => range.startContainer.parentElement?.closest("pre")?.hidden === false,
    );
    expect(sourceHits).toHaveLength(2);
    await page.getByRole("button", { name: "Dismiss matches" }).click();
    await expect.element(graphic).toBeVisible();
    expect(sandbox.closed).toBe(false);
    expect(get("#msg-m1 iframe")).not.toBeNull();
  },
);

it("lets the reader cancel a pending quote seek and focus the actual search result instead", async () => {
  const { scroll, sock, receive, historyPage } = await boot(390, "dark");
  const rows = history(18);
  rows[3] = prompt(3, {
    content: "Report\n\n```json\n" + JSON.stringify({ body: "x".repeat(30000) }) + "\n```",
  });
  historyPage(chat.id, [...rows, quote(18, "m-2")], { hasMore: true });
  await bottom(scroll);
  fireEvent.click(get("#msg-m18 .forward-ref"));
  expect(sock.frames().at(-1)).toMatchObject({ type: "load_messages", before: rows[0].timestamp });
  fireEvent.wheel(scroll, { deltaY: -80 });
  scrollTo(scroll, 270);
  historyPage(chat.id, [prompt(-2)], { before: rows[0].timestamp, hasMore: false });
  await nextPaint();
  expect(row("m-2")).not.toBeNull();
  expect(get(".message-highlight")).toBeNull();
  expect(document.activeElement).not.toBe(row("m-2"));

  fireEvent.click(get("#msg-m3 .raw-excerpt-btn"));
  await expect.element(page.getByRole("complementary", { name: "Message text" })).toBeVisible();
  await userEvent.keyboard("{Control>}b{/Control}");
  const search = page.getByPlaceholder("Search messages…");
  await search.fill("needle");
  await expect.poll(() => sock.frames("search")).toEqual([{ type: "search", query: "needle" }]);
  receive(searchReply("needle", chat, { ...rows[7], content: "needle" }));
  fireEvent.click(get(".search-result-item"));
  await expect
    .element(page.getByRole("complementary", { name: "Message text" }))
    .not.toBeInTheDocument();
  expect([...document.querySelectorAll(".message-highlight")]).toEqual([row("m7")]);
  expect(document.activeElement).not.toBe(row("m7"));
  fireEvent.click(get(".mobile-menu-btn"));
  await expect.element(search).toHaveValue("needle");
  await search.fill("");
  expect(get(".search-results")).toBeNull();
  expect(get(".task-list")).not.toBeNull();
});

it("keeps the folded demo reply stable through thought, tool and settlement", async () => {
  await themedViewport(1280, 800, "dark");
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
  const query = (selector: string) => get(selector, row(LAYOUT_TURN_ID));
  expect(query(".turn-footer")).toBeNull();

  await replay(); // thinking starts, even before a body arrives
  expect(query(".chip-live").textContent).toBe("Thinking 0s");
  await replay(); // first reasoning text, still folded
  expect(query(".chip-live").textContent).toBe("Thinking 6s");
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
  while (framesForTurn.length) await replay();
  expect(query(".turn-footer")).toBeNull();
  expect(query(".message-content").textContent).toContain(
    "The fixtures cover the waiting, thinking, and tool phases.",
  );
});

const traceRows = (length: number) =>
  Array.from({ length }, (_, i) => ({ kind: "thinking", content: `Trace row ${i}.` }));

it("fades a large StepBox open and collapses immediately at either reading anchor", async () => {
  const { scroll, historyPage } = await boot(1280, "light");
  const events = traceRows(12).map((ev) => ({
    ...ev,
    content: `${ev.content}\n\n${"A paragraph of settled reasoning.\n\n".repeat(5)}`,
  }));
  historyPage(chat.id, [
    ...history(12),
    prompt(12, {
      events,
      content: "",
      status: "streaming",
      liveThinkingSince: Date.now(),
      liveThinking: "Still thinking",
    }),
  ]);
  await bottom(scroll);
  const group = get("#msg-m12 .step-group");
  const toggle = get<HTMLButtonElement>(".trace-header-toggle", group);
  const headerTop = () => get(".step-header", group).getBoundingClientRect().top;
  const foldBody = () => get(".chat-fold-body", group);
  const expand = async () => {
    const anchor = headerTop();
    fireEvent.click(toggle);
    const clip = foldBody();
    expect(clip.dataset.folding).toBe("fade");
    expect(getComputedStyle(clip).display).toBe("flow-root");
    expect(getComputedStyle(clip).gridTemplateRows).toBe("none");
    const keyframes = (clip.getAnimations()[0].effect as KeyframeEffect).getKeyframes();
    expect(keyframes.map(({ opacity }) => opacity)).toEqual(["0", "1"]);
    await expect.poll(() => clip.dataset.folding).toBeUndefined();
    expect(Math.abs(headerTop() - anchor)).toBeLessThanOrEqual(2);
    return clip;
  };
  const clip = await expand();
  const settled = clip.querySelectorAll(".event:not(.live-thinking)");
  expect(settled).toHaveLength(12);
  expect([...settled].every((el) => getComputedStyle(el).contentVisibility === "auto")).toBe(true);
  expect(getComputedStyle(get(".live-thinking", clip)).contentVisibility).toBe("visible");

  const topAnchor = headerTop();
  fireEvent.click(toggle);
  expect(foldBody()).toBeNull();
  await nextPaint();
  expect(Math.abs(headerTop() - topAnchor)).toBeLessThanOrEqual(2);

  await expand();
  await scrollAndPaint(scroll, scroll.scrollHeight);
  const footer = get(".trace-collapse", group);
  footer.focus({ preventScroll: true });
  const groupBottom = () => group.getBoundingClientRect().bottom;
  const bottomAnchor = groupBottom();
  await enter();
  expect(foldBody()).toBeNull();
  expect(document.activeElement).toBe(toggle);
  await nextPaint();
  expect(Math.abs(groupBottom() - bottomAnchor)).toBeLessThanOrEqual(2);
});

it("measures a small StepBox with all rows visible during its geometric slide", async () => {
  const { historyPage } = await boot(1280, "light");
  historyPage(chat.id, [
    prompt(1, { events: [{ kind: "thinking", content: "a".repeat(23_999) }] }),
    prompt(2, { events: [{ kind: "thinking", content: "b".repeat(24_000) }] }),
  ]);
  const small = get("#msg-m1 .step-group");
  fireEvent.click(get(".trace-header-toggle", small));
  const smallClip = get(".chat-fold-body", small);
  const event = get(".event", smallClip);
  expect(smallClip.dataset.folding).toBe("slide");
  expect(getComputedStyle(smallClip).display).toBe("grid");
  expect(getComputedStyle(event).contentVisibility).toBe("visible");
  await expect.poll(() => smallClip.dataset.folding).toBeUndefined();
  expect(getComputedStyle(event).contentVisibility).toBe("auto");

  fireEvent.click(get(".trace-header-toggle", small));
  await expect.poll(() => get(".chat-fold-body", small)).toBeNull();
  const huge = get("#msg-m2 .step-group");
  fireEvent.click(get(".trace-header-toggle", huge));
  const hugeClip = get(".chat-fold-body", huge);
  expect(hugeClip.dataset.folding).toBe("fade");
  expect(getComputedStyle(hugeClip).display).toBe("flow-root");
  await expect.poll(() => hugeClip.dataset.folding).toBeUndefined();
});

it("opens a large StepBox without animation under reduced motion", async () => {
  const browser = cdp();
  await browser.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  try {
    const { historyPage } = await boot(1280, "light");
    historyPage(chat.id, [prompt(1, { events: traceRows(12) })]);
    const group = get("#msg-m1 .step-group");
    fireEvent.click(get(".trace-header-toggle", group));
    const clip = get(".chat-fold-body", group);
    expect(clip.querySelectorAll(".event")).toHaveLength(12);
    expect(clip.getAnimations({ subtree: true })).toHaveLength(0);
    expect(clip.dataset.folding).toBeUndefined();
  } finally {
    await browser.send("Emulation.setEmulatedMedia", { features: [] });
  }
});

const traceTask = (taskId: string, events: StreamEvent[]) => ({
  kind: "subagent_start",
  content: "",
  subagent: { taskId, description: taskId, events },
});

it("loads, pages and collapses nested SubAgentItem traces", async () => {
  const { scroll, sock, receive, historyPage, view } = await boot(1280, "light");
  const parent = subagentEvent("subagent_start", "parent");
  const child = traceTask("child", traceRows(2));
  const trace = [traceTask("parent", [...traceRows(23), child, ...traceRows(24)])];
  historyPage(chat.id, [...history(12), prompt(12, { events: [parent] }), prompt(13)]);
  await bottom(scroll);
  const group = get("#msg-m12 .subagent-item");
  const toggle = get(".trace-header-toggle", group);
  const supply = (count: number) => {
    const requests = sock.frames("load_subagent_trace");
    expect(requests).toHaveLength(count);
    const req = requests[count - 1];
    receive(readTracePage(req.requestId as number, trace, "parent", req));
  };

  fireEvent.click(toggle);
  expect(get(".subagent-loading", group).textContent).toContain("Loading…");
  supply(1);
  expect(get(".subagent-loading", group)).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Earlier" }));
  expect(get(".subagent-loading", group).textContent).toContain("Loading page");
  supply(2);
  await nextPaint();

  const nested = get(".subagent-item", group);
  fireEvent.click(get(".trace-header-toggle", nested));
  supply(3);
  await nextPaint();
  expect(nested.textContent).toContain("Trace row 1.");

  const footer = get(":scope > .trace-collapse-footer button", get(".subagent-details", group));
  footer.focus({ preventScroll: true });
  fireEvent.click(footer);
  expect(document.activeElement).toBe(toggle);
  await expect.poll(() => get(".subagent-details", group)).toBeNull();
});

it("keeps the reader at the start as a late first trace page and new output arrive", async () => {
  const { scroll, sock, historyPage, receive, streamText } = await boot(1280, "light");
  const parent = subagentEvent("subagent_start", "task", { description: "Trace" });
  historyPage(chat.id, [prompt(10, { events: [parent], status: "streaming" })]);
  await bottom(scroll);
  const group = get("#msg-m10 .subagent-item");
  fireEvent.click(get(".trace-header-toggle", group));
  await nextPaint();
  expect(scroll.scrollHeight).toBe(scroll.clientHeight);
  const req = sock.frames("load_subagent_trace")[0];
  const trace = [traceTask("task", traceRows(24))];
  receive(readTracePage(req.requestId as number, trace, "task", req));
  streamText("m10", "\n\nLater streaming text.".repeat(40));
  await nextPaint();
  expect(group.textContent).toContain("Trace row 23.");
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  expect(scroll.scrollTop).toBe(0);
});

it("keeps Result open when keyboard activation collapses Details", async () => {
  await themedViewport(1280, 720, "light");
  const { getByRole } = render(
    <EventItem
      ev={{ kind: "tool_use", content: "**SomeLongToolName** reading", toolResult: "completed" }}
    />,
  );
  const details = getByRole("button", { name: "Details" });
  const result = getByRole("button", { name: /^Result/ });
  fireEvent.click(result);
  fireEvent.click(details);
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

it("adds a transcript quote to the composer by native touch", async () => {
  await themedViewport(390, 760, "dark");
  await emulateTouch(true);
  try {
    const { historyPage } = await boot(390, "dark");
    historyPage(chat.id, [prompt(1, { content: "Touch quote specimen" })]);
    const button = page.getByRole("button", { name: "Quote this message" }).element();
    await tapCenter(button, true);
    await expect.poll(() => get(".quote-bar")?.textContent).toContain("Touch quote specimen");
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

it("keeps normal KaTeX scrollbar-free while scrolling genuinely over-wide inline math", async () => {
  const { historyPage } = await boot(390, "dark");
  historyPage(chat.id, [
    prompt(1, {
      content: [
        String.raw`$$z_k = b_k + W_k^\top x_{\text{local}} + \sum_m I_m V_{m,k}^\top c_m$$`,
        "",
        String.raw`Items (\(N_{\text{effective}}\), \(N_{\text{disagree}}\))`,
        "",
        String.raw`Long: \(\text{abcdefghijklmnopqrstuvwxyz\_ABCDEFGHIJKLMNOPQRSTUVWXYZ\_0123456789}\)，用于检查下一行间距。`,
      ].join("\n"),
    }),
  ]);
  await expect.poll(() => document.querySelectorAll(".message-content .katex").length).toBe(4);
  await document.fonts.ready;
  const display = get(".message-content span.katex-display");
  expect(display.scrollHeight).toBeLessThanOrEqual(display.clientHeight);
  const inline = [
    ...document.querySelectorAll(".message-content .katex:not(.katex-display .katex)"),
  ];
  expect(inline).toHaveLength(3);
  for (const el of inline.slice(0, 2)) {
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
    expect(el.scrollHeight).toBeLessThanOrEqual(el.clientHeight);
  }
  const overWide = inline[2];
  expect(getComputedStyle(overWide).overflowX).toBe("auto");
  expect(overWide.scrollWidth).toBeGreaterThan(overWide.clientWidth);
  const p = overWide.closest("p")!;
  expect(p.scrollWidth).toBeLessThanOrEqual(p.clientWidth);
  const tailRange = document.createRange();
  tailRange.selectNodeContents(overWide.nextSibling!);
  expect(overWide.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    tailRange.getBoundingClientRect().top + 0.5,
  );
});
