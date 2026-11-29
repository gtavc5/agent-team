import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, renderHook, act, fireEvent, screen } from "@testing-library/react";
import { App, uploadImage } from "../src/App";
import * as format from "../src/format";
import * as telemetry from "../src/telemetry";
import {
  AUTO_RELOAD,
  useServer,
  type AgentInfo,
  type Message,
  type Workspace,
} from "../src/state/useServer";

import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { advanceTime, event, flushEffects, selectCode } from "./helpers/appTestKit";
import { agent, message, newMessageFrame, workspace } from "./helpers/fixtures";
import {
  latestSocket as currentSocket,
  setVisibility as changeVisibility,
} from "./helpers/stateTestKit";

// Observe App's own client cache: most loaded rows are intentionally not mounted.
let clientWorkspaces: Workspace[];
vi.mock(import("../src/state/useServer"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useServer: () => {
      const server = actual.useServer();
      clientWorkspaces = server.workspaces;
      return server;
    },
  };
});
const transcript = () => clientWorkspaces.find((w) => w.id === "w1")!;

class ReactSocket extends FakeSocket {
  override receive(frame: unknown) {
    act(() => super.receive(frame));
  }
  override drop() {
    act(() => super.drop());
  }
}

const AGENT = agent("a1", { name: "Alice", avatar: "🤖" });
const settled = (i: number) =>
  message(`s${i}`, {
    agentId: "a1",
    content: `done ${i}`,
    timestamp: 1000 + i,
    events: [
      event("tool_use", { content: `**Read** f${i}`, toolUseId: `t${i}`, contentOffset: 0 }),
    ],
  });
const live = message("live", { agentId: "a1", timestamp: 5000, status: "streaming", events: [] });

const session = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    name: id === "w1" ? "w" : id,
    project: "p",
    cwd: "/tmp",
    agents: [AGENT],
    ...fields,
  });

function connectSocket(sock: FakeSocket, init: ReturnType<typeof initFrame>) {
  act(() => sock.open());
  sock.receive(init);
}

type SocketOptions = {
  agents?: AgentInfo[];
  others?: string[];
  sendReceipt?: boolean;
  projectLink?: Workspace["projectLink"];
};

function openSocket(
  sock: FakeSocket,
  { agents = [AGENT], others = [], sendReceipt = false, projectLink }: SocketOptions = {},
) {
  const workspaces = ["w1", ...others].map((id) => session(id, { agents, projectLink }));
  connectSocket(sock, initFrame(workspaces, { sendReceipt }));
}

function mountApp(options?: SocketOptions) {
  render(<App />);
  const sock = currentSocket();
  openSocket(sock, options);
  return sock;
}

function reconnect(sock: FakeSocket) {
  sock.drop();
  advanceTime(2_000);
  return currentSocket();
}
const outgoing = (sock: FakeSocket, ...types: string[]) =>
  sock.frames().filter((frame) => types.includes(frame.type as string));
const olderRequests = (sock: FakeSocket) =>
  outgoing(sock, "load_messages").filter((frame) => frame.before != null);
const newestSend = (sock: FakeSocket) => outgoing(sock, "send_message").at(-1)!;

// App connected to workspace w1 with `messages` as its newest page.
function boot(
  messages: Message[],
  { hasMore = false, ...options }: SocketOptions & { hasMore?: boolean } = {},
) {
  const sock = mountApp(options);
  sock.receive(messagePage("w1", messages, { hasMore }));
  frame();
  return sock;
}

const frame = () => advanceTime(20);

const composer = () => document.querySelector("textarea")!;
const railButton = (label: string) => document.querySelector(`.side-rail [aria-label="${label}"]`)!;
const openAgents = () => fireEvent.click(railButton("Agents and sessions"));
const workspaceRow = (name: string) =>
  [...document.querySelectorAll(".task-item")].find(
    (el) => el.querySelector(".task-name-text")!.firstChild!.textContent === name,
  )!;
const selectWorkspace = (name: string) => fireEvent.click(workspaceRow(name));
const typeDraft = (value: string) => fireEvent.change(composer(), { target: { value } });
const pressEnter = () => fireEvent.keyDown(composer(), { key: "Enter" });
const windowEvent = (type: string) =>
  act(() => {
    window.dispatchEvent(new Event(type));
  });

const setVisibility = (state: "visible" | "hidden") => act(() => changeVisibility(state));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  FakeSocket.instances = [];
  clientWorkspaces = [];
  vi.stubGlobal("WebSocket", ReactSocket);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("routes a cold notification ahead of storage and switches a warm window without losing drafts", () => {
  const prior = location.href;
  const sw = new EventTarget();
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: sw });
  try {
    history.replaceState(null, "", "?ws=w2");
    localStorage.setItem("activeWsId", "w1");
    boot([], { others: ["w2"] });
    expect(localStorage.getItem("activeWsId")).toBe("w2");
    typeDraft("unfinished note");
    const open = (wsId: string) =>
      act(() => {
        sw.dispatchEvent(
          new MessageEvent("message", { data: { type: "yaat.open-workspace", wsId } }),
        );
      });
    open("w1");
    expect(localStorage.getItem("activeWsId")).toBe("w1");
    expect(location.search).toBe("?ws=w1");
    open("w2");
    expect(composer().value).toBe("unfinished note");
  } finally {
    Reflect.deleteProperty(navigator, "serviceWorker");
    history.replaceState(null, "", prior);
  }
});

describe("render cost of a live transcript", { tags: ["app-detail"] }, () => {
  // MessageItem formats its timestamp once per render.
  it("updates only the live row, without rerendering on composer edits", () => {
    const sock = boot([1, 2, 3, 4, 5].map(settled).concat(live));
    const count = vi.spyOn(format, "formatMessageTime");
    sock.receive({
      type: "stream_event",
      workspaceId: "w1",
      messageId: "live",
      event: event("text_delta", { content: "new text" }),
    });
    frame();
    expect(count).toHaveBeenCalledOnce();
    expect(document.getElementById("msg-live")!.textContent).toContain("new text");
    count.mockClear();
    typeDraft("fix @Al");
    expect(count).not.toHaveBeenCalled();
  });
});

describe("UI telemetry middleware", { tags: ["app-detail"] }, () => {
  it("delegates the closest allowed click or focus action without forwarding private names", () => {
    const record = vi.spyOn(telemetry, "recordTelemetry");
    boot([]);
    const rail = railButton("Changes");
    fireEvent.click(rail.querySelector("svg")!);
    fireEvent.focus(screen.getByPlaceholderText("Search messages…"));
    const target = document.createElement("div");
    target.setAttribute("data-telemetry", "trace.subagent_toggle");
    const cancel = document.createElement("button");
    cancel.setAttribute("data-telemetry", "trace.tool_toggle/secret");
    target.append(cancel);
    document.querySelector(".app")!.append(target);
    fireEvent.click(cancel);
    fireEvent.click(target);
    expect(record.mock.calls).toEqual([
      ["panel.diff"],
      ["sidebar.search"],
      ["trace.subagent_toggle"],
    ]);
  });

  it("records older-page requests and user dispatch once, without logging hydration", () => {
    const record = vi.spyOn(telemetry, "recordTelemetry");
    const { result } = renderHook(useServer);
    const sock = currentSocket();
    openSocket(sock);
    act(() => {
      result.current.refreshQuota(false, ["provider"]);
      result.current.loadMessages("w1");
      result.current.markSeen("w1");
    });
    expect(record).not.toHaveBeenCalled();
    act(() => {
      result.current.loadMessages("w1", 0);
      result.current.refreshQuota(true, ["provider"]);
      result.current.loadMessageDetails("w1", "message-private");
      result.current.archiveWorkspace("w1");
      result.current.unarchiveWorkspace("w1");
      result.current.interrupt("w1", ["private-1", "private-2"]);
    });
    expect(outgoing(sock, "interrupt")).toHaveLength(2);
    expect(record.mock.calls.flat()).toEqual([
      "chat.history_page",
      "quota.refresh",
      "trace.load_details",
      "workspace.archive",
      "workspace.restore",
      "chat.stop",
    ]);
  });
});

describe("composer", () => {
  it.each(
    ["agent_updated", "init"].flatMap((projection) =>
      ["networkWaiting", "retryPending"].map((reason) => [projection, reason]),
    ),
  )("keeps Stop and Send available from %s while %s", async (projection, reason) => {
    const agent: AgentInfo = {
      ...AGENT,
      busy: false,
      state: "idle",
      networkWaiting: false,
      retryPending: false,
    };
    const waiting = { ...agent, [reason]: true };
    const sock = boot([], {
      agents: [projection === "init" ? waiting : agent],
      projectLink: { projectId: "p1", role: "lead" },
    });
    const update = (agent: AgentInfo) =>
      sock.receive({ type: "agent_updated", workspaceId: "w1", agent });
    const composerStop = () => screen.queryByRole("button", { name: "Stop Alice" });
    if (projection === "agent_updated") {
      expect(composerStop()).toBeNull();
      update(waiting);
    }
    fireEvent.click(composerStop()!);
    openAgents();
    const panelStop = () => screen.queryByRole("button", { name: "Stop" });
    fireEvent.click(panelStop()!);
    expect(outgoing(sock, "interrupt")).toEqual([
      { type: "interrupt", workspaceId: "w1", agentId: agent.id },
      { type: "interrupt", workspaceId: "w1" },
    ]);
    typeDraft("Manual message");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await flushEffects();
    expect(outgoing(sock, "send_message")).toMatchObject([
      { workspaceId: "w1", content: "Manual message" },
    ]);
    update(agent);
    expect(composerStop()).toBeNull();
    expect(panelStop()).toBeNull();
  });

  it("dispatches each validated send once and excludes panel slash commands from send telemetry", async () => {
    const record = vi.spyOn(telemetry, "recordTelemetry");
    const sock = boot([], {
      sendReceipt: true,
      agents: [{ ...AGENT, effortLevels: ["low", "high"] }],
    });
    typeDraft("   ");
    pressEnter();
    typeDraft("first");
    pressEnter();
    pressEnter(); // duplicate while waiting for admission
    expect(outgoing(sock, "send_message")).toMatchObject([{ content: "first" }]);
    sock.receive({ type: "send_receipt", requestId: newestSend(sock).requestId });
    await flushEffects();
    typeDraft("second");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    sock.receive({ type: "send_receipt", requestId: newestSend(sock).requestId });
    await flushEffects();
    openAgents();
    fireEvent.change(screen.getByRole("combobox", { name: "Alice's reasoning effort" }), {
      target: { value: "high" },
    });
    expect(outgoing(sock, "send_message")).toMatchObject([
      { content: "first" },
      { content: "second" },
      { content: "/effort high" },
    ]);
    expect(record.mock.calls.filter(([action]) => action === "chat.send")).toHaveLength(2);
  });

  it("keeps the draft when the message could not be sent", async () => {
    const sock = boot([settled(1)]);
    sock.drop();
    await enterDraft("a long prompt");
    expect(composer().value).toBe("a long prompt");
    expect(document.querySelector(".error-toast")!.textContent).toMatch(/not connected/i);
    expect(outgoing(sock, "send_message")).toEqual([]);
  });

  it("keeps a draft on a retryable seal response and clears it only after a receipt", async () => {
    const sock = boot([], { sendReceipt: true });
    const sendBtn = () => document.querySelector<HTMLButtonElement>(".btn-primary-slot")!;
    const expectPending = () => {
      expect(sendBtn().disabled).toBe(true);
      expect(sendBtn().getAttribute("aria-busy")).toBe("true");
    };
    typeDraft("preserve me");
    expect(sendBtn().disabled).toBe(false);
    pressEnter();
    expect(composer().value).toBe("preserve me");
    expectPending();
    sock.receive({
      type: "error",
      message: "Retry shortly",
      retryable: true,
      requestId: newestSend(sock).requestId,
    });
    await flushEffects();
    expect(composer().value).toBe("preserve me");
    expect(sendBtn().disabled).toBe(false);
    expect(sendBtn().getAttribute("aria-busy")).toBeNull();
    pressEnter();
    expectPending();
    sock.receive({ type: "send_receipt", requestId: newestSend(sock).requestId });
    await flushEffects();
    expect(composer().value).toBe("");
    expect(sendBtn().getAttribute("aria-busy")).toBeNull();
  });

  async function enterDraft(value: string) {
    typeDraft(value);
    pressEnter();
    await flushEffects();
  }

  it.each(["w", "w2"])(
    "preserves the current draft in %s when a held send completes",
    async (name) => {
      const sock = boot([], { others: ["w2"] });
      setVisibility("visible");
      await enterDraft("hello");
      if (name === "w2") selectWorkspace(name);
      typeDraft("next draft");
      sock.receive({ type: "pong" });
      await flushEffects();
      expect(outgoing(sock, "send_message")).toMatchObject([
        { workspaceId: "w1", content: "hello" },
      ]);
      expect(composer().value).toBe("next draft");
      if (name === "w2") {
        selectWorkspace("w");
        expect(composer().value).toBe("");
      }
    },
  );

  it("sends and clears a draft on deliberate Enter, not on IME confirmation", async () => {
    const sock = boot([settled(1)]);
    const input = composer();
    const sends = () => outgoing(sock, "send_message");
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "继续" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("继续");
    expect(sends()).toEqual([]);
    advanceTime(100);
    fireEvent.keyDown(input, { key: "Enter" });
    await flushEffects();
    expect(input.value).toBe("");
    expect(sends()).toMatchObject([{ content: "继续" }]);
  });
});

function searchAndOpen(sock: FakeSocket, hit: { messageId: string; timestamp: number }) {
  fireEvent.change(document.querySelector(".search-bar input")!, { target: { value: "needle" } });
  sock.receive({
    type: "search_results",
    query: "needle",
    hits: [{ workspaceId: "w1", workspaceName: "w", snippet: "needle", ...hit }],
  });
  fireEvent.click(document.querySelector(".search-result-item")!);
  frame();
}

describe("search jumps", () => {
  const page = (ids: number[]): Message[] =>
    ids.map((i) => ({ ...settled(i), id: `m${i}`, timestamp: i }));

  it("is dropped when the reader leaves the workspace before it lands", () => {
    const sock = boot(page([100, 101]), { hasMore: true, others: ["w2"] });
    searchAndOpen(sock, { messageId: "m10", timestamp: 10 });
    selectWorkspace("w2");
    sock.receive(messagePage("w1", page([50, 51]), { before: 100, hasMore: true }));
    frame();
    const olderAsks = () => olderRequests(sock).length;
    const asked = olderAsks();
    selectWorkspace("w");
    frame();
    expect(olderAsks()).toBe(asked);
  });

  it("gives up after a bounded number of pages", () => {
    const sock = boot(page([10_000]), { hasMore: true });
    searchAndOpen(sock, { messageId: "ancient", timestamp: 1 });
    let asks = 0;
    for (;;) {
      const next = olderRequests(sock)[asks++];
      if (!next) break;
      const before = next.before as number;
      sock.receive(messagePage("w1", page([before - 2, before - 1]), { before, hasMore: true }));
      frame();
      if (asks > 50) throw new Error("never gives up");
    }
    expect(olderRequests(sock)).toHaveLength(10);
    expect(document.querySelector(".info-toast")!.textContent).toMatch(/no longer/);
  });
});

// Model the server: a page includes up to `limit` older messages plus every tie at `before`.
describe("search jumps against the server's paging", () => {
  const historyMessage = (i: number, timestamp: number) =>
    message(`m${i}`, { agentId: "a1", content: `needle ${i}`, timestamp });

  function serve(all: Message[], req: Record<string, unknown>) {
    const before = (req.before as number) ?? Infinity;
    const limit = Math.min((req.limit as number) ?? 50, 200);
    const older = before === Infinity ? all : all.filter((m) => m.timestamp < before);
    const tied = before === Infinity ? [] : all.filter((m) => m.timestamp === before);
    return messagePage("w1", [...older.slice(-limit), ...tied], {
      hasMore: older.length > limit,
      before: before === Infinity ? null : before,
    });
  }

  // Answers, in order, every load_messages sent on `sock` and not answered
  // yet, including the ones sent in reaction, until the app stops asking.
  function answerAll(sock: FakeSocket, all: () => Message[]) {
    let answered = 0;
    for (let rounds = 0; ; rounds++) {
      const asks = outgoing(sock, "load_messages");
      if (answered === asks.length) return;
      if (rounds > 50) throw new Error("the app never stops paging");
      sock.receive(serve(all(), asks[answered++]));
      frame();
    }
  }

  function startHistory(all: Message[]) {
    const sock = mountApp();
    answerAll(sock, () => all);
    return sock;
  }

  function expectHistory(all: Message[], hit: Message) {
    expect(document.querySelector(`#msg-${hit.id}.message-highlight`)).not.toBeNull();
    expect(document.querySelectorAll("[data-transcript-row]").length).toBeLessThanOrEqual(45);
    expect(transcript().messages.map((m) => m.id)).toEqual(all.map((m) => m.id));
  }

  it(
    "reaches an old hit through tie groups split across pages, with no gap or duplicate",
    { tags: ["history-stress"], timeout: 30_000 },
    () => {
      // Three messages per millisecond: page edges fall inside groups.
      const all = Array.from({ length: 1000 }, (_, i) =>
        historyMessage(i, 1000 + Math.floor(i / 3)),
      );
      const sock = startHistory(all);
      searchAndOpen(sock, { messageId: all[5].id, timestamp: all[5].timestamp });
      answerAll(sock, () => all);
      expectHistory(all, all[5]);
      expect(FakeSocket.instances).toEqual([sock]);
    },
  );

  it("keeps the history in order when an older page is answered after a resync", () => {
    // Loaded m100..m149; the jump's older-page request goes out, then the
    // socket drops before the reply and 100 more messages are written.
    let all = Array.from({ length: 150 }, (_, i) => historyMessage(i, 1000 + i));
    const first = startHistory(all);
    searchAndOpen(first, { messageId: all[10].id, timestamp: all[10].timestamp });
    expect(first.frames()).toContainEqual(
      expect.objectContaining({ type: "load_messages", before: 1100 }),
    );
    first.drop();
    all = [...all, ...Array.from({ length: 100 }, (_, i) => historyMessage(150 + i, 1150 + i))];
    all[249] = {
      ...all[249],
      kind: "user",
      forwardRef: { messageId: "m3", fromAgent: "Agent", fromAvatar: "A", preview: "Early reply" },
    };
    advanceTime(2_000);
    const next = currentSocket();
    openSocket(next);
    frame();
    // The newest page, then the jump's now stale older page.
    expect(outgoing(next, "load_messages").map((f) => f.before ?? null)).toEqual([null, 1100]);
    answerAll(next, () => all);
    expectHistory(all, all[10]);
    expect(FakeSocket.instances).toEqual([first, next]);

    const jumpLatest = () => {
      const latest = document.querySelector<HTMLButtonElement>(".jump-latest")!;
      latest.focus();
      fireEvent.click(latest);
      expect(document.getElementById("msg-m249")).not.toBeNull();
      expect(document.getElementById("msg-m3")).toBeNull();
    };
    jumpLatest();
    // The quoted row is loaded but unmounted. Mount and focus it without paging.
    const before = next.frames().length;
    using record = vi.spyOn(telemetry, "recordTelemetry");
    fireEvent.click(document.querySelector("#msg-m249 .forward-ref")!);
    expect(record.mock.calls).toEqual([["chat.quote_jump"]]);
    expectHistory(all, all[3]);
    expect(document.activeElement?.id).toBe("msg-m3");
    expect(next.frames()).toHaveLength(before);
    jumpLatest();
  });
});

const attention = (workspaceId: string, unread = 1, lastResult = "done") => ({
  type: "workspace_attention",
  workspaceId,
  unread,
  lastResult,
});

it("reopens a session evicted by its late detail reply", () => {
  const large = "界".repeat(Math.ceil(1_048_576 / 3));
  const message: Message = {
    ...settled(0),
    timestamp: 0,
    detail: "summary",
    events: [{ kind: "thinking", content: "", contentLength: large.length }],
  };
  const newest = messagePage("w1", [message], { before: null, hasMore: true });
  const detail = {
    type: "message_details",
    workspaceId: "w1",
    messageId: message.id,
    events: [{ kind: "thinking", content: large }],
  };
  const sock = boot([message], { hasMore: true, others: ["w2"] });
  const openStep = () => {
    fireEvent.click(document.querySelector(".step-header")!);
    expect(sock.frames().at(-1)).toEqual({
      type: "load_message_details",
      workspaceId: "w1",
      messageId: message.id,
    });
  };
  openStep();
  fireEvent.scroll(document.querySelector(".messages")!, { target: { scrollTop: 10 } });
  expect(sock.frames().at(-1)).toMatchObject({
    type: "load_messages",
    workspaceId: "w1",
    before: 0,
  });
  expect(transcript().loadingOlder).toBe(true);

  selectWorkspace("w2");
  sock.receive(attention("w1", 2));
  expect(transcript()).toMatchObject({ messagesLoaded: true, messages: [message] });
  sock.receive(detail);
  const evicted = {
    messages: [],
    messagesLoaded: false,
    hasMore: false,
    loadingOlder: false,
    unread: 2,
    lastResult: "done",
  };
  expect(transcript()).toMatchObject(evicted);
  const older = {
    ...newest,
    before: 0,
    hasMore: false,
    messages: [{ ...settled(-1), timestamp: -1 }, message],
  };
  for (const reply of [older, detail, older, detail]) {
    sock.receive(reply);
    expect(transcript()).toMatchObject(evicted);
  }

  selectWorkspace("w");
  expect(sock.frames().at(-1)).toEqual({ type: "load_messages", workspaceId: "w1", limit: 50 });
  expect(document.getElementById(`msg-${message.id}`)).toBeNull();
  sock.receive(newest);
  expect(transcript()).toMatchObject({
    messagesLoaded: true,
    messages: [message],
    hasMore: true,
    unread: 2,
    lastResult: "done",
  });
  expect(document.getElementById(`msg-${message.id}`)).not.toBeNull();
  openStep();
  sock.receive(detail);
  expect(transcript().messages[0].events?.[0].content).toBe(large);
  expect(FakeSocket.instances).toEqual([sock]);
});

const jsonReply = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));

const diagnostics = { issues: [] };

async function clickToLoad(target: Element) {
  fireEvent.click(target);
  await flushEffects();
}

describe("files panel", { tags: ["app-detail"] }, () => {
  const fetchMock = vi.fn((url: string) => {
    const path = new URLSearchParams(url.split("?")[1]).get("path")!;
    const view =
      path === "."
        ? {
            kind: "dir",
            path: "/tmp",
            truncated: false,
            entries: [{ name: "b.ts", dir: false, size: 3 }],
          }
        : { kind: "text", path: `/tmp/${path}`, size: 3, content: "hi\n", truncated: false };
    return jsonReply(view, 200);
  });
  beforeEach(() => vi.stubGlobal("fetch", fetchMock));

  const panel = () => document.querySelector('aside[aria-label="Files"]');
  const lastFetch = () => fetchMock.mock.calls.at(-1)![0];

  it.each(["C:\\captures\\one#final.png", "artifacts/one`two.png"])(
    "opens a ViewImage filename literally: %s",
    async (path) => {
      const record = vi.spyOn(telemetry, "recordTelemetry");
      const image = event("tool_use", {
        toolName: "ViewImage",
        toolUseId: "image-1",
        content: `**ViewImage** \`${path}\``,
        toolResult: "",
        contentOffset: 0,
      });
      boot([{ ...settled(1), content: "", events: [image] }]);
      fireEvent.click(document.querySelector(".step-header")!);
      await clickToLoad(document.querySelector(".event-summary-line .file-ref")!);
      expect(lastFetch()).toBe(`api/file?ws=w1&path=${encodeURIComponent(path)}&literal=1`);
      expect(panel()!.querySelector(".fp-btn[href]")?.getAttribute("href")).toContain("&literal=1");
      expect(record.mock.calls).toEqual([["trace.step_toggle"], ["chat.file_link"]]);
    },
  );

  it("quotes selected lines with the path and returns focus to the composer", async () => {
    boot([{ ...settled(1), content: "Changed `src/a.ts:3`." }]);
    const input = composer();
    fireEvent.input(input, { target: { value: "context first" } });
    await clickToLoad(document.querySelector(".message-content .file-ref")!);
    fireEvent.click(panel()!.querySelector(".side-panel-max")!);
    selectCode(panel()!);
    fireEvent.click(panel()!.querySelector(".fp-ask")!);
    expect(input.value).toBe("context first\n\n`src/a.ts:1`\n```typescript\nhi\n```\n");
    expect(document.activeElement).toBe(input);
    expect(panel()!.classList.contains("maximized")).toBe(false);
  });

  it("keeps where the reader went in each session's panel", async () => {
    boot([settled(1)], { others: ["w2"] });
    await clickToLoad(railButton("Files"));
    await clickToLoad(panel()!.querySelector(".dir-entry")!);
    expect(lastFetch()).toBe("api/file?ws=w1&path=%2Ftmp%2Fb.ts");

    for (const [name, url] of [
      ["w2", "api/file?ws=w2&path=."],
      ["w", "api/file?ws=w1&path=%2Ftmp%2Fb.ts"],
    ]) {
      selectWorkspace(name);
      await flushEffects();
      expect(lastFetch()).toBe(url);
    }
    expect(panel()!.querySelector(".code-text")!.textContent).toBe("hi\n");
  });
});

describe("changes panel", { tags: ["app-detail"] }, () => {
  const urls: string[] = [];
  const fetchMock = vi.fn((url: string) => {
    if (url === "api/diagnostics") {
      return jsonReply(diagnostics, 200);
    }
    urls.push(url);
    const body = url.startsWith("api/diff/file")
      ? { path: "src/a.ts", binary: false, truncated: false, diff: "@@ -1 +1 @@\n-a\n+b\n" }
      : url.startsWith("api/diff")
        ? {
            top: "/tmp",
            branch: "feature",
            base: "origin/main",
            against: "a".repeat(40),
            truncated: false,
            files: [{ path: "src/a.ts", status: "modified", added: 1, removed: 1 }],
          }
        : { kind: "text", path: "/tmp/src/a.ts", size: 2, content: "b\n", truncated: false };
    return jsonReply(body, 200);
  });
  beforeEach(() => {
    urls.length = 0;
    vi.stubGlobal("fetch", fetchMock);
  });

  const aside = (label: string) => document.querySelector(`aside[aria-label="${label}"]`);

  it("opens the session's changes from the rail, and a changed file in the Files panel", async () => {
    boot([settled(1)], { others: ["w2"] });
    await clickToLoad(railButton("Changes"));
    expect(urls).toEqual(["api/diff?ws=w1&dir=%2Ftmp"]);
    await clickToLoad(aside("Changes")!.querySelector(".change-entry")!);
    await clickToLoad(aside("Changes")!.querySelector('[title="Open the file"]')!);
    expect(aside("Changes")).toBeNull();
    expect(aside("Files")!.querySelector(".code-text")!.textContent).toBe("b\n");
    expect(urls.at(-1)).toBe("api/file?ws=w1&path=%2Ftmp%2Fsrc%2Fa.ts");
    await clickToLoad(railButton("Changes"));
    selectWorkspace("w2");
    await flushEffects();
    expect(urls.at(-1)).toBe("api/diff?ws=w2&dir=%2Ftmp");
  });
});

describe("read state shared by every device", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  const attentionBadge = () => workspaceRow("w2").querySelector(".session-attention");
  const bootPair = () => boot([settled(1)], { others: ["w2"] });
  const seenElsewhere = (sock: FakeSocket) =>
    sock.receive({ type: "workspace_seen", workspaceId: "w2" });
  const marks = (sock: FakeSocket) => outgoing(sock, "mark_seen").map((frame) => frame.workspaceId);
  it.each(["hidden", "blurred", "idle"] as const)(
    "suppresses automatic reads until the reader returns (%s)",
    (state) => {
      bootPair();
      const focus = vi.spyOn(document, "hasFocus");
      if (state === "hidden") setVisibility("hidden");
      if (state === "blurred") {
        focus.mockReturnValue(false);
        windowEvent("blur");
      }
      if (state === "idle") advanceTime(5 * 60_000);
      const sock = currentSocket();
      if (sock.readyState !== FakeSocket.OPEN) openSocket(sock);
      sock.receive(attention("w1"));
      expect(marks(sock)).toEqual([]);
      focus.mockReturnValue(true);
      if (state === "hidden") setVisibility("visible");
      else windowEvent(state === "blurred" ? "focus" : "pointerdown");
      expect(marks(sock)).toEqual(["w1"]);
    },
  );

  it("shows only authoritative unread results until any device reads them", () => {
    const sock = bootPair();
    sock.receive(newMessageFrame("w2", { ...settled(9), status: "streaming" }));
    expect(attentionBadge()).toBeNull();
    sock.receive(attention("w2", 2));
    expect(attentionBadge()!.textContent).toBe("Unread result");
    seenElsewhere(sock);
    expect(attentionBadge()).toBeNull();
  });

  it("marks again after a reconnect when a mark went into a dead socket", () => {
    const sock = boot([settled(1)]);
    setVisibility("hidden");
    sock.receive(attention("w1"));
    sock.close();
    setVisibility("visible");
    const next = reconnect(sock);
    connectSocket(next, initFrame([session("w1", { unread: 1 })]));
    expect(marks(next)).toContain("w1");
  });

  it("uses the reconnect snapshot instead of a remembered completion", () => {
    const sock = bootPair();
    sock.receive(attention("w2"));
    expect(attentionBadge()!.textContent).toBe("Unread result");
    openSocket(reconnect(sock), { others: ["w2"] });
    expect(attentionBadge()).toBeNull();
  });

  it("keeps a failure actionable after being read; later success supersedes it", () => {
    const sock = bootPair();
    sock.receive(attention("w2", 1, "failed"));
    expect(attentionBadge()!.textContent).toBe("Failed");
    seenElsewhere(sock);
    expect(attentionBadge()!.textContent).toBe("Failed");
    sock.receive(attention("w2"));
    expect(attentionBadge()!.textContent).toBe("Unread result");
  });

  it("reads nothing after reloading itself for a new build until someone touches the page", () => {
    sessionStorage.setItem(AUTO_RELOAD, "1");
    const sock = boot([settled(1)]);
    sock.receive(attention("w1"));
    expect(marks(sock)).toEqual([]);
    windowEvent("keydown");
    expect(marks(sock)).toEqual(["w1"]);
  });
});

describe("debug strip", { tags: ["app-detail"] }, () => {
  it("captures with Alt+Shift+S without opening the strip or moving focus", async () => {
    const fetchMock = vi.fn((url: string) =>
      jsonReply(url === "debug/snapshot" ? { path: "/tmp/shortcut-snapshot.json" } : diagnostics),
    );
    vi.stubGlobal("fetch", fetchMock);
    boot([settled(1)]);
    await flushEffects();
    composer().focus();
    const shortcut = { code: "KeyS", altKey: true, shiftKey: true };
    fireEvent.keyDown(document, { ...shortcut, ctrlKey: true });
    fireEvent.keyDown(document, shortcut);
    fireEvent.keyDown(document, { ...shortcut, repeat: true });
    expect(fetchMock.mock.calls.filter(([url]) => url === "debug/snapshot")).toHaveLength(1);
    expect(screen.queryByRole("group", { name: "Debug tools" })).toBeNull();
    expect(document.querySelector(".sidebar-debug-strip")?.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(composer());
    await flushEffects();
    expect(document.querySelector(".info-toast")!.textContent).toContain("Snapshot saved:");
  });
});

it.each([true, false])(
  "uploads with the actual Blob MIME type (compressed: %s)",
  async (compress) => {
    const file = new File(["original"], "屏幕截图.webp", { type: "image/webp" });
    const compressed = new Blob(["compressed"], { type: "image/png" });
    const saved = { name: file.name, url: "uploads/1-abc.png" };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(saved));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal(
      "Image",
      class {
        width = 4;
        height = 4;
        onload?: () => void;
        set src(_url: string) {
          this.onload?.();
        }
      },
    );
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:upload-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
      callback(compress ? compressed : null),
    );
    const body = compress ? compressed : file;
    expect(await uploadImage(file)).toEqual(saved);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "upload",
      expect.objectContaining({
        body,
        headers: { "Content-Type": body.type, "X-Filename": encodeURIComponent(file.name) },
      }),
    );
  },
);
