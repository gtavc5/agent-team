// @module-tag mixed-tier
import { summarizeHistoryPage } from "../../service/src/workspace/summary";
import type { Message as ServerMessage } from "../../service/src/workspace/types";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MobileMenuButton } from "../src/sidebar/MobileMenuButton";
import { ServerProvider } from "../src/state/serverContext";
import { AUTO_RELOAD, type AgentInfo, type Message, type Workspace } from "../src/domain/client";

import { FakeSocket, initFrame, messagePage, searchReply } from "./fakeSocket";
import {
  advanceTime,
  event,
  openAgents,
  flushEffects,
  flushLazyFilesPanel,
} from "./helpers/appTestKit";
import { agent, message, newMessageFrame, workspace } from "./helpers/fixtures";
import { directory, textFile, jsonReply } from "./helpers/fileFixtures";
import {
  latestSocket as currentSocket,
  mountStateApp,
  setVisibility as changeVisibility,
  openSocket as openStateSocket,
  receive,
} from "./helpers/stateTestKit";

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

const session = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    name: id === "w1" ? "w" : id,
    project: "p",
    cwd: "/tmp",
    agents: [AGENT],
    ...fields,
  });

type SocketOptions = {
  agents?: AgentInfo[];
  others?: string[];

  projectLink?: Workspace["projectLink"];
};

function snapshot({
  agents = [AGENT],
  others = [],

  projectLink,
}: SocketOptions = {}) {
  return initFrame(
    ["w1", ...others].map((id) => session(id, { agents, projectLink })),
    {},
  );
}

const openSocket = (sock: FakeSocket, options?: SocketOptions) =>
  act(() => openStateSocket(sock, snapshot(options)));
const mountApp = (options?: SocketOptions) => mountStateApp(snapshot(options)).sock;

function reconnect(sock: FakeSocket) {
  act(() => sock.drop());
  advanceTime(2_000);
  return currentSocket();
}
const olderRequests = (sock: FakeSocket) =>
  sock.frames("load_messages").filter((frame) => frame.before != null);
const newestSend = (sock: FakeSocket) => sock.frames("send_message").at(-1)!;
async function acknowledge(sock: FakeSocket) {
  receive(sock, { type: "send_receipt", requestId: newestSend(sock).requestId });
  await flushEffects();
}

function answerPages(
  sock: FakeSocket,
  respond: (request: Record<string, unknown>) => unknown,
  olderOnly = false,
) {
  const requests = () => (olderOnly ? olderRequests(sock) : sock.frames("load_messages"));
  let answered = 0;
  for (let asks = requests(); answered < asks.length; asks = requests()) {
    if (answered >= 50) throw new Error("the app never stops paging");
    receive(sock, respond(asks[answered++]));
    frame();
  }
}

// App connected to workspace w1 with `messages` as its newest page.
function boot(
  messages: Message[],
  { hasMore = false, ...options }: SocketOptions & { hasMore?: boolean } = {},
) {
  const sock = mountApp(options);
  receive(sock, messagePage("w1", messages, { hasMore }));
  frame();
  return sock;
}

const frame = () => advanceTime(20);

const composer = () => document.querySelector("textarea")!;
const searchInput = () => screen.getByPlaceholderText<HTMLInputElement>("Search messages…");
const typeSearch = (value: string) => fireEvent.change(searchInput(), { target: { value } });
const workspaceRow = (name: string) =>
  [...document.querySelectorAll(".task-item")].find(
    (el) => el.querySelector(".task-name-text")!.firstChild!.textContent === name,
  )!;
const selectWorkspace = (name: string) => fireEvent.click(workspaceRow(name));
const typeDraft = (value: string) => fireEvent.change(composer(), { target: { value } });
const pressEnter = () => fireEvent.keyDown(composer(), { key: "Enter" });
const enterDraft = (value: string) =>
  flushEffects(() => {
    typeDraft(value);
    pressEnter();
  });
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
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("caps the menu badge while keeping the exact attention count accessible", () => {
  const background = Array.from({ length: 105 }, (_, i) => session(`bg-${i}`, { unread: 1 }));
  render(
    <ServerProvider>
      <MobileMenuButton activeWsId="w1" expanded={false} compact onClick={() => {}} />
    </ServerProvider>,
  );
  act(() => openStateSocket(currentSocket(), initFrame([session("w1"), ...background])));
  const menu = screen.getByRole("button", { name: /105 background sessions need attention/ });
  expect(menu.title).toBe(menu.getAttribute("aria-label"));
  expect(menu.textContent).toBe("99+");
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
    open("w2");
    expect(composer().value).toBe("unfinished note");
  } finally {
    Reflect.deleteProperty(navigator, "serviceWorker");
    history.replaceState(null, "", prior);
  }
});

describe("composer", { tags: ["fast"] }, () => {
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
      receive(sock, { type: "agent_updated", workspaceId: "w1", agent });
    const composerStop = () => screen.queryByRole("button", { name: "Stop Alice" });
    if (projection === "agent_updated") {
      expect(composerStop()).toBeNull();
      update(waiting);
    }
    fireEvent.click(composerStop()!);
    await openAgents();
    const panelStop = () => screen.queryByRole("button", { name: "Stop" });
    fireEvent.click(panelStop()!);
    expect(sock.frames("interrupt")).toEqual([
      { type: "interrupt", workspaceId: "w1", agentId: agent.id },
      { type: "interrupt", workspaceId: "w1" },
    ]);
    typeDraft("Manual message");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await flushEffects();
    expect(sock.frames("send_message")).toMatchObject([
      { workspaceId: "w1", content: "Manual message" },
    ]);
    update(agent);
    expect(composerStop()).toBeNull();
    expect(panelStop()).toBeNull();
  });

  it("keeps newer input through a late send receipt and dispatches each command once", async () => {
    const sock = boot([], {
      agents: [{ ...AGENT, effortLevels: ["low", "high"] }],
    });
    typeDraft("   ");
    pressEnter();
    typeDraft("first");
    pressEnter();
    pressEnter(); // duplicate while waiting for admission
    expect(sock.frames("send_message")).toMatchObject([{ content: "first" }]);
    typeDraft("second");
    await acknowledge(sock);
    expect(composer().value).toBe("second");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await acknowledge(sock);
    const model = { id: "test-model", label: "Test model", backend: "pi" };
    receive(sock, { type: "models_update", models: [model] });
    await openAgents();
    fireEvent.change(screen.getByRole("combobox", { name: "Alice's reasoning effort" }), {
      target: { value: "high" },
    });
    fireEvent.click(screen.getByRole("combobox", { name: "Alice's model" }));
    fireEvent.click(screen.getByRole("option", { name: model.label }));
    expect(sock.frames("send_message")).toMatchObject([
      { content: "first" },
      { content: "second" },
      { content: `/model ${model.id}` },
    ]);
    expect(sock.frames("set_effort")).toMatchObject([
      { workspaceId: "w1", agentId: AGENT.id, effort: "high" },
    ]);
  });

  it("keeps a draft on a retryable seal response and clears it only after a receipt", async () => {
    const sock = boot([], {});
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
    receive(sock, {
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
    await acknowledge(sock);
    expect(composer().value).toBe("");
    expect(sendBtn().getAttribute("aria-busy")).toBeNull();
  });

  it.each(["w", "w2"])(
    "preserves the current draft in %s when a held send completes",
    async (name) => {
      const sock = boot([], { others: ["w2"] });
      setVisibility("visible");
      await enterDraft("hello");
      if (name === "w2") selectWorkspace(name);
      typeDraft("next draft");
      receive(sock, { type: "pong" });
      await flushEffects();
      expect(sock.frames("send_message")).toMatchObject([{ workspaceId: "w1", content: "hello" }]);
      await acknowledge(sock);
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
    const sends = () => sock.frames("send_message");
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "继续" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("继续");
    expect(sends()).toEqual([]);
    advanceTime(100);
    fireEvent.keyDown(input, { key: "Enter" });
    await acknowledge(sock);
    expect(input.value).toBe("");
    expect(sends()).toMatchObject([{ content: "继续" }]);
  });
});

function searchAndOpen(sock: FakeSocket, id: string, timestamp: number) {
  typeSearch("needle");
  receive(sock, searchReply("needle", session("w1"), { id, timestamp, content: "needle" }));
  fireEvent.click(document.querySelector(".search-result-item")!);
  frame();
}

describe("search jumps", () => {
  const page = (ids: number[]): Message[] =>
    ids.map((i) => ({ ...settled(i), id: `m${i}`, timestamp: i }));

  it("is dropped when the reader leaves the workspace before it lands", () => {
    const sock = boot(page([100, 101]), { hasMore: true, others: ["w2"] });
    searchAndOpen(sock, "m10", 10);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    selectWorkspace("w2");
    receive(sock, messagePage("w1", page([50, 51]), { before: 100, hasMore: true }));
    frame();
    const olderAsks = () => olderRequests(sock).length;
    const asked = olderAsks();
    selectWorkspace("w");
    frame();
    expect(olderAsks()).toBe(asked);
  });

  it("updates query across workspaces, clears on whitespace, and ignores stale in-flight replies", () => {
    const rows = page([1, 2]);
    const sock = boot(rows, { others: ["w2"] });
    const input = searchInput();
    typeSearch("搜索");
    advanceTime(80);
    expect(sock.frames("search")).toEqual([{ type: "search", query: "搜索" }]);
    const reply = searchReply("搜索", session("w1"), ...rows);
    receive(sock, reply);
    fireEvent.focus(input);
    typeSearch("edited");
    advanceTime(80);
    expect(sock.frames("search").at(-1)?.query).toBe("edited");
    receive(sock, searchReply("edited", session("w2"), rows[0]));
    fireEvent.click(screen.getByText(rows[0].content, { selector: ".search-result-snippet" }));
    expect(localStorage.getItem("activeWsId")).toBe("w2");
    typeSearch("   ");
    expect(sock.frames("search").at(-1)).toEqual({ type: "search", query: "" });
    receive(sock, reply); // A result already in flight cannot reopen search.
    expect(document.querySelector(".search-results")).toBeNull();
    selectWorkspace("w2");
    selectWorkspace("w");
    typeSearch("new episode");
    advanceTime(80);
  });

  it("gives up after a bounded number of pages", () => {
    const sock = boot(page([10_000]), { hasMore: true });
    searchAndOpen(sock, "ancient", 1);
    answerPages(
      sock,
      ({ before }) => {
        const ts = before as number;
        return messagePage("w1", page([ts - 2, ts - 1]), { before: ts, hasMore: true });
      },
      true,
    );
    expect(olderRequests(sock)).toHaveLength(10);
    expect(document.querySelector(".info-toast")!.textContent).toMatch(/no longer/);
  });
});

// Model the server: a page includes up to `limit` older messages plus every tie at `before`.
describe("search jumps against the server's paging", () => {
  const historyMessage = (i: number, timestamp: number) =>
    message(`m${i}`, { agentId: "a1", content: `needle ${i}`, timestamp });

  const answerAll = (sock: FakeSocket, all: Message[]) =>
    answerPages(sock, (request) => {
      const before = Number(request.before ?? Infinity);
      return {
        type: "workspace_messages",
        workspaceId: "w1",
        before: request.before ?? null,
        ...summarizeHistoryPage(all as ServerMessage[], before, Number(request.limit ?? 50)),
      };
    });

  function startHistory(all: Message[]) {
    const sock = mountApp();
    answerAll(sock, all);
    return sock;
  }

  function expectHistory(all: Message[], hit: Message) {
    expect(document.querySelector(`#msg-${hit.id}.message-highlight`)).not.toBeNull();
    expect(document.querySelectorAll("[data-transcript-row]").length).toBeLessThanOrEqual(45);
    expect(document.querySelector(".messages-content")?.getAttribute("data-loaded-messages")).toBe(
      String(all.length),
    );
  }

  function checkEveryRow(sock: FakeSocket, all: Message[]) {
    for (let index = 0; index < all.length;) {
      searchAndOpen(sock, all[index].id, all[index].timestamp);
      const mounted = [...document.querySelectorAll("[data-transcript-row]")].map((row) =>
        row.getAttribute("data-transcript-row"),
      );
      const start = all.findIndex((m) => "msg-" + m.id === mounted[0]);
      expect(mounted).toContain("msg-" + all[index].id);
      expect(mounted).toEqual(all.slice(start, start + mounted.length).map((m) => "msg-" + m.id));
      index = start + mounted.length;
    }
  }

  it("keeps the history in order when an older page is answered after a resync", () => {
    // Loaded m100..m149; the jump's older-page request goes out, then the
    // socket drops before the reply and 100 more messages are written.
    let all = Array.from({ length: 150 }, (_, i) => historyMessage(i, 1000 + i));
    const first = startHistory(all);
    searchAndOpen(first, all[10].id, all[10].timestamp);
    expect(first.frames()).toContainEqual(
      expect.objectContaining({ type: "load_messages", before: 1100 }),
    );
    advanceTime(80);
    expect(first.frames("search")).toHaveLength(1);

    const next = reconnect(first);
    all = [...all, ...Array.from({ length: 100 }, (_, i) => historyMessage(150 + i, 1150 + i))];
    all[249] = {
      ...all[249],
      kind: "user",
      forwardRef: { messageId: "m3", fromAgent: "Agent", fromAvatar: "A", preview: "Early reply" },
    };
    openSocket(next);
    frame();
    // The newest page, then the jump's now stale older page.
    expect(next.frames("load_messages").map((f) => f.before ?? null)).toEqual([null, 1100]);
    answerAll(next, all);
    advanceTime(80);
    expect(searchInput().value).toBe("needle");
    expect(next.frames("search")).toEqual([{ type: "search", query: "needle" }]);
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

    fireEvent.click(document.querySelector("#msg-m249 .forward-ref")!);

    expectHistory(all, all[3]);
    expect(document.activeElement?.id).toBe("msg-m3");
    expect(next.frames()).toHaveLength(before);
    jumpLatest();
    checkEveryRow(next, all);
  });
});

it.each(["missing", "gone", "unresolved"])(
  "does not jump to a local namesake when the quote source is %s",
  async (mode) => {
    const ref = {
      workspaceId: "w2",
      messageId: mode === "unresolved" ? "" : "m",
      fromAgent: "B",
      fromAvatar: "B",
      preview: "x",
    };
    const sent = message("s", { kind: "user", agentId: null, timestamp: 2, forwardRef: ref });
    const sock = boot([message("m", { content: "x" }), sent], {
      others: mode === "missing" ? [] : ["w2"],
    });
    const card = document.querySelector("#msg-s .forward-ref")!;
    expect(card.tagName).toBe(mode === "gone" ? "BUTTON" : "DIV");
    fireEvent.click(card);
    if (mode === "gone") {
      await flushEffects(() => receive(sock, messagePage("w2", [])));
      expect(screen.getByText("That message is no longer in the history.")).toBeTruthy();
    } else expect(sock.frames("load_messages").at(-1)?.workspaceId).toBe("w1");
    expect(document.querySelector("#msg-m.message-highlight")).toBeNull();
  },
);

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
  selectWorkspace("w2");
  receive(sock, attention("w1", 2));
  const retained = () =>
    Number(
      document.querySelector(".messages-content")!.getAttribute("data-inactive-transcript-bytes"),
    );
  expect(retained()).toBeGreaterThan(0);
  receive(sock, detail);
  expect(retained()).toBe(0);
  const older = messagePage("w1", [{ ...settled(-1), timestamp: -1 }, message], {
    before: 0,
    hasMore: false,
  });
  for (const reply of [older, detail, older, detail]) {
    receive(sock, reply);
    expect(retained()).toBe(0);
  }

  selectWorkspace("w");
  expect(sock.frames().at(-1)).toEqual({ type: "load_messages", workspaceId: "w1", limit: 50 });
  expect(document.getElementById(`msg-${message.id}`)).toBeNull();
  receive(sock, newest);
  expect(document.getElementById(`msg-${message.id}`)).not.toBeNull();
  openStep();
  receive(sock, detail);
  expect(document.querySelector(".event-thinking")?.textContent).toContain(large);
  expect(FakeSocket.instances).toEqual([sock]);
});

const clickToLoad = (target: Element) => flushLazyFilesPanel(() => fireEvent.click(target));

describe("files panel", () => {
  const fetchMock = vi.fn((url: string) => {
    const path = new URLSearchParams(url.split("?")[1]).get("path")!;
    return jsonReply(
      path === "."
        ? directory("/tmp", [{ name: "b.ts", dir: false, size: 3 }])
        : textFile(`/tmp/${path}`, "hi\n"),
    );
  });
  beforeEach(() => vi.stubGlobal("fetch", fetchMock));

  const panel = () => document.querySelector('aside[aria-label="Files"]');
  const lastFetch = () => fetchMock.mock.calls.at(-1)![0];

  it.each(["C:\\captures\\one `image`#L3.png", "artifacts/one`two.png"])(
    "opens a ViewImage filename literally: %s",
    async (path) => {
      const image = event("tool_use", {
        toolName: "ViewImage",
        toolUseId: "image-1",
        content: `**ViewImage** \`${path}\``,
        toolResult: "",
        contentOffset: 0,
      });
      boot([{ ...settled(1), content: "", events: [image] }]);
      fireEvent.click(document.querySelector(".step-header")!);
      const filename = screen.getByRole("button", { name: path });
      expect(screen.queryByRole("button", { name: /open file/i })).toBeNull();
      await clickToLoad(filename);
      expect(lastFetch()).toBe(`api/file?ws=w1&path=${encodeURIComponent(path)}&literal=1`);
      expect(panel()!.querySelector(".fp-btn[href]")?.getAttribute("href")).toContain("&literal=1");
    },
  );
});

describe("read state shared by every device", { tags: ["fast"] }, () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  const attentionBadge = () => workspaceRow("w2").querySelector(".session-attention");
  const bootPair = () => boot([settled(1)], { others: ["w2"] });
  const seenElsewhere = (sock: FakeSocket) =>
    receive(sock, { type: "workspace_seen", workspaceId: "w2" });
  const marks = (sock: FakeSocket) => sock.frames("mark_seen").map((frame) => frame.workspaceId);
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
      receive(sock, attention("w1"));
      expect(marks(sock)).toEqual([]);
      focus.mockReturnValue(true);
      if (state === "hidden") setVisibility("visible");
      else windowEvent(state === "blurred" ? "focus" : "pointerdown");
      expect(marks(sock)).toEqual(["w1"]);
    },
  );

  it.each(["device", "reconnect", "failure"])(
    "reconciles authoritative worker attention via %s",
    (source) => {
      const sock = bootPair();
      const badge = () => attentionBadge()?.textContent ?? null;
      if (source === "device") {
        receive(sock, newMessageFrame("w2", { ...settled(9), status: "streaming" }));
        expect(attentionBadge()).toBeNull();
      }
      const failed = source === "failure";
      receive(sock, attention("w2", source === "device" ? 2 : 1, failed ? "failed" : "done"));
      expect(badge()).toBe(failed ? "Failed" : source === "device" ? "2" : "1");
      if (source === "reconnect") openSocket(reconnect(sock), { others: ["w2"] });
      else seenElsewhere(sock);
      if (failed) {
        expect(badge()).toBe("Failed");
        receive(sock, attention("w2"));
        expect(badge()).toBe("1");
      } else expect(attentionBadge()).toBeNull();
    },
  );

  it("marks again after a reconnect when a mark went into a dead socket", () => {
    const sock = boot([settled(1)]);
    setVisibility("hidden");
    receive(sock, attention("w1"));
    sock.close();
    setVisibility("visible");
    const next = reconnect(sock);
    act(() => openStateSocket(next, initFrame([session("w1", { unread: 1 })])));
    expect(marks(next)).toContain("w1");
  });

  it("reads nothing after reloading itself for a new build until someone touches the page", () => {
    sessionStorage.setItem(AUTO_RELOAD, "1");
    const sock = boot([settled(1)]);
    receive(sock, attention("w1"));
    expect(marks(sock)).toEqual([]);
    windowEvent("keydown");
    expect(marks(sock)).toEqual(["w1"]);
  });

  it("shows multi-agent idle status in lowercase with a spaced decorative separator", () => {
    boot([], {
      agents: [AGENT, { ...AGENT, id: "a2", name: "Bob" }],
    });
    const status = document.getElementById("agent-status")!;
    expect(status.textContent).toBe("2 agents · ready");
    expect(status.querySelector(".agents-chip-sep")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("enables side-panel width easing only across already-open panels", async () => {
    boot([], {});
    const body = () => document.querySelector(".workspace-body")!;
    expect(body().hasAttribute("data-panel-animate")).toBe(false);
    await openAgents();
    expect(body().hasAttribute("data-panel-animate")).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Files" })[0]);
    await flushEffects();
    expect(body().hasAttribute("data-panel-animate")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close Files" }));
    await flushEffects();
    expect(body().hasAttribute("data-panel-animate")).toBe(false);
    await openAgents();
    expect(body().hasAttribute("data-panel-animate")).toBe(false);
  });
});
