// @module-tag mixed-tier
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summarizeHistoryPage } from "../../service/src/workspace/summary";
import type { Message as ServerMessage } from "../../service/src/workspace/types";
import { AUTO_RELOAD, type Message } from "../src/domain/client";
import { RECONNECT_RECONCILE_TIMEOUT_MS } from "../src/state/requestTrackers";
import { beginTopFold } from "../src/viewport/transcriptTailSlack";
import { FakeSocket, initFrame, messagePage, searchReply } from "./fakeSocket";
import { advanceTime, flushEffects } from "./helpers/appTestKit";
import { agent, message, project, workspace } from "./helpers/fixtures";
import {
  latestSocket,
  mountStateApp,
  openSocket,
  receive,
  setVisibility,
} from "./helpers/stateTestKit";

const session = workspace("w1", { name: "w", agents: [agent("a1", { name: "Alice" })] });
const snapshot = () => initFrame([session]);
const composer = () => document.querySelector("textarea")!;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", location.pathname);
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

function boot(messages: Message[] = [], init = snapshot()) {
  const { sock } = mountStateApp(init);
  receive(sock, messagePage(session.id, messages));
  advanceTime(20);
  return sock;
}

const newAttention = (sock: FakeSocket) =>
  receive(sock, {
    type: "workspace_attention",
    workspaceId: session.id,
    unread: 1,
    lastResult: "done",
  });
const marks = (sock: FakeSocket) => sock.frames("mark_seen").map((frame) => frame.workspaceId);

it("keeps newer input through a late send receipt", { tags: ["fast"] }, async () => {
  const sock = boot();
  const input = composer();
  fireEvent.change(input, { target: { value: "first" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const [sent] = sock.frames("send_message");
  expect(sent?.content).toBe("first");
  fireEvent.change(input, { target: { value: "second" } });
  receive(sock, { type: "send_receipt", requestId: sent.requestId });
  await flushEffects();
  expect(composer().value).toBe("second");
});

it("preserves a draft when reconnect cannot confirm admission", { tags: ["fast"] }, async () => {
  const first = boot();
  const draft = "keep this if the receipt is lost";
  fireEvent.change(composer(), { target: { value: draft } });
  fireEvent.keyDown(composer(), { key: "Enter" });
  expect(first.frames("send_message")).toHaveLength(1);
  act(() => first.drop());
  advanceTime(2_000);
  const next = latestSocket();
  await flushEffects(() => openSocket(next, { ...snapshot(), admittedRequestIds: {} }));
  receive(next, messagePage(session.id, []));
  await flushEffects(() => vi.advanceTimersByTime(RECONNECT_RECONCILE_TIMEOUT_MS - 2_000));
  expect(composer().value).toBe(draft);
  expect(screen.getByText("Delivery unconfirmed")).toBeTruthy();
  expect(next.frames("send_message")).toEqual([]);
});

it("preserves a confirmed global Fast command draft if the receipt is lost", async () => {
  const first = boot([], {
    ...snapshot(),
    globalFast: { until: Date.now() + 60_000, source: "duration" },
  });
  fireEvent.change(composer(), { target: { value: "/fast" } });
  fireEvent.keyDown(composer(), { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "Turn off for all sessions" }));
  expect(first.frames("send_message")).toMatchObject([{ content: "/fast off" }]);
  act(() => first.drop());
  await flushEffects(() => vi.advanceTimersByTime(RECONNECT_RECONCILE_TIMEOUT_MS));
  expect(composer().value).toBe("/fast");
  expect(screen.getByText("Delivery unconfirmed")).toBeTruthy();
});

it("does not send on IME confirmation", { tags: ["fast"] }, async () => {
  const sock = boot();
  const input = composer();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "继续" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Enter" });
  await flushEffects();
  expect(sock.frames("send_message")).toEqual([]);
  expect(input.value).toBe("继续");
});

it(
  "marks again after a reconnect when a mark went into a dead socket",
  { tags: ["fast"] },
  async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const sock = boot();
    act(() => setVisibility("hidden"));
    newAttention(sock);
    sock.close();
    act(() => setVisibility("visible"));
    act(() => sock.drop());
    advanceTime(2_000);
    const next = latestSocket();
    await flushEffects(() => openSocket(next, initFrame([{ ...session, unread: 1 }])));
    expect(marks(next)).toContain(session.id);
  },
);

it("does not mark a new message read from an idle page", { tags: ["fast"] }, async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  boot();
  advanceTime(5 * 60_000);
  const sock = latestSocket();
  if (sock.readyState !== FakeSocket.OPEN) act(() => openSocket(sock, snapshot()));
  newAttention(sock);
  expect(marks(sock)).toEqual([]);
  await flushEffects(() => window.dispatchEvent(new Event("pointerdown")));
  expect(marks(sock)).toEqual([session.id]);
});

it(
  "reads nothing after reloading itself for a new build until someone touches the page",
  { tags: ["fast"] },
  async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    sessionStorage.setItem(AUTO_RELOAD, "1");
    const sock = boot();
    newAttention(sock);
    expect(marks(sock)).toEqual([]);
    await flushEffects(() => window.dispatchEvent(new Event("keydown")));
    expect(marks(sock)).toEqual([session.id]);
  },
);

function openPalette() {
  fireEvent.keyDown(document, { key: "k", metaKey: true });
  return screen.getByRole("combobox", { name: "Sessions, files, code…" });
}

it("loads the selected archive preview even after browsing many other sessions", async () => {
  const archives = Array.from({ length: 10 }, (_, i) =>
    workspace(`past-${i}`, { agents: session.agents, archivedAt: 100 - i }),
  );
  const sock = boot([], initFrame([session, ...archives]));
  openPalette();
  await act(() => vi.dynamicImportSettled());
  fireEvent.click(screen.getByRole("button", { name: "Archived", pressed: false }));
  await act(() => vi.dynamicImportSettled());
  const field = screen.getByRole("combobox", { name: "Sessions, files, code…" });
  for (const [i, ws] of archives.entries()) {
    if (i) fireEvent.keyDown(field, { key: "ArrowDown" });
    advanceTime(300);
    expect(sock.frames("load_messages").at(-1)?.workspaceId).toBe(ws.id);
  }
});

it("applies the session picker before cold Enter and consumes the warm prefix", async () => {
  mountStateApp(initFrame([workspace("Alpha"), workspace("Beta")], { sessionSearch: true }));
  const input = () =>
    screen.getByRole<HTMLInputElement>("combobox", { name: "Sessions, files, code…" });
  for (const prefix of [["s Beta"], ["s", "s ", "Beta"]]) {
    openPalette();
    for (const value of prefix) fireEvent.change(input(), { target: { value } });
    fireEvent.keyDown(input(), { key: "Enter" });
    await act(() => vi.dynamicImportSettled());
    expect(screen.getByRole("button", { name: "Choose session" }).textContent).toContain("Beta");
    expect(input().placeholder).toBe("Search messages…");
    expect(input().value).toBe("");
    fireEvent.keyDown(input(), { key: "Escape" });
  }
});

it.each(["receipt", "reconnect"])(
  "commits only an accepted Peek conversation before navigating away (%s)",
  async (proof) => {
    const a = workspace("w1", {
      agents: session.agents,
      projectLink: { projectId: "p1", role: "lead" },
    });
    const b = workspace("w2", {
      agents: session.agents,
      projectLink: { projectId: "p2", role: "lead" },
    });
    const projects = [a, b].map((ws) => ({
      id: ws.projectLink!.projectId,
      name: ws.id,
      root: null,
      createdAt: 1,
      leadWorkspaceId: ws.id,
      objectives: [],
    }));
    localStorage.setItem("activeWsId", a.id);
    const init = initFrame([a, b], {
      projects,
      uiPrefs: { projectOrder: ["p2", "p1"], recentWsIds: [a.id, b.id] },
    });
    const { sock } = mountStateApp(init);
    receive(sock, messagePage(a.id, []));
    const peek = async () => {
      fireEvent.keyDown(openPalette(), { key: "Enter" });
      await act(() => vi.dynamicImportSettled());
      receive(sock, messagePage(b.id, []));
      advanceTime(20);
      expect(location.search).toBe("?ws=w2");
      expect(localStorage.getItem("committedProjectId")).toBe("p1");
    };
    const enterDraft = async (value: string) => {
      await flushEffects(() => {
        fireEvent.change(composer(), { target: { value } });
        fireEvent.keyDown(composer(), { key: "Enter" });
      });
      return String(sock.frames("send_message").at(-1)!.requestId);
    };
    await peek();
    receive(sock, { type: "send_receipt", requestId: await enterDraft("/model") });
    await flushEffects();
    const first = await enterDraft("first");
    fireEvent.click(screen.getByRole("button", { name: "Back to w1" }));
    await peek();
    receive(sock, { type: "send_receipt", requestId: first, conversational: true });
    await flushEffects();
    expect(screen.getByRole("button", { name: "Back to w1" })).toBeTruthy();
    const second = await enterDraft("second");
    if (proof === "receipt") {
      receive(sock, { type: "send_receipt", requestId: second, conversational: true });
    } else {
      act(() => sock.drop());
      advanceTime(2_000);
      await flushEffects(() =>
        openSocket(latestSocket(), { ...init, admittedRequestIds: { [b.id]: { [second]: true } } }),
      );
    }
    await flushEffects();
    expect(localStorage.getItem("committedProjectId")).toBe("p2");
    expect(screen.queryByRole("button", { name: "Back to w1" })).toBeNull();
    expect(sock.frames("order_projects")).toEqual([]);
  },
);

it("keeps the history in order when an older page is answered after a resync", async () => {
  const all = Array.from({ length: 250 }, (_, i): ServerMessage => ({
    id: `m${i}`,
    kind: "agent",
    agentId: "a1",
    content: `needle ${i}`,
    timestamp: 1000 + i,
    status: "done",
  }));
  const pages = (sock: FakeSocket) => sock.frames("load_messages");
  const answer = (sock: FakeSocket, request: Record<string, unknown>, history: ServerMessage[]) => {
    receive(sock, {
      type: "workspace_messages",
      workspaceId: session.id,
      before: request.before ?? null,
      ...summarizeHistoryPage(
        history,
        Number(request.before ?? Infinity),
        Number(request.limit ?? 50),
      ),
    });
    advanceTime(20);
  };
  const { sock: first } = mountStateApp(snapshot());
  answer(first, pages(first)[0], all.slice(0, 150));
  fireEvent.change(openPalette(), {
    target: { value: "needle" },
  });
  await act(() => vi.dynamicImportSettled());
  receive(first, searchReply("needle", session, all[10]));
  fireEvent.click(screen.getByRole("option"));
  advanceTime(20);
  expect(pages(first).at(-1)?.before).toBe(1100);

  act(() => first.drop());
  advanceTime(2_000);
  const next = latestSocket();
  await flushEffects(() => openSocket(next, snapshot()));
  advanceTime(20);
  expect(pages(next).map((request) => request.before ?? null)).toEqual([null, 1100]);
  for (let i = 0; i < pages(next).length; i++) {
    if (i >= 50) throw new Error("the app never stops paging");
    answer(next, pages(next)[i], all);
  }

  expect(document.querySelector("#msg-m10.message-highlight")).not.toBeNull();
  expect(document.querySelector(".messages-content")?.getAttribute("data-loaded-messages")).toBe(
    String(all.length),
  );
  const ids = [...document.querySelectorAll("[data-transcript-row]")].map((row) =>
    row.getAttribute("data-transcript-row"),
  );
  const start = all.findIndex(({ id }) => `msg-${id}` === ids[0]);
  expect(ids).toContain("msg-m10");
  expect(ids).toEqual(all.slice(start, start + ids.length).map(({ id }) => `msg-${id}`));
  expect(document.getElementById("msg-m249")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
  expect(document.getElementById("msg-m249")).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
});

describe("Jump to latest", () => {
  const jump = () => screen.queryByRole("button", { name: "Jump to latest" });
  const reply = message("tail", { agentId: "a1", content: "A long reply" });

  // jsdom does not lay out rows or clamp scroll offsets.
  function layoutLatest(id: string, height: number) {
    const host = document.querySelector<HTMLElement>("[data-transcript-scroller]")!;
    const content = host.firstElementChild as HTMLElement;
    const tail = content.lastElementChild!;
    const row = document.getElementById(`msg-${id}`)!;
    const viewportHeight = 1172;
    let top = 0;
    const layout = { height };
    const scrollHeight = () =>
      Math.max(
        layout.height,
        viewportHeight + Number(content.style.minBlockSize.match(/(\d+)px/)?.[1] ?? 0),
      );
    Object.defineProperties(host, {
      clientHeight: { get: () => viewportHeight },
      scrollHeight: { get: scrollHeight },
      scrollTop: {
        get: () => top,
        set: (value: number) =>
          (top = Math.max(0, Math.min(value, scrollHeight() - viewportHeight))),
      },
    });
    host.getBoundingClientRect = () => new DOMRect(0, 0, 800, viewportHeight);
    content.getBoundingClientRect = () => new DOMRect(0, -top, 800, scrollHeight());
    row.getBoundingClientRect = () => new DOMRect(0, -top, 800, layout.height);
    tail.getBoundingClientRect = () => new DOMRect(0, layout.height - top, 800, 0);
    const scroll = (scrollTop: number) => fireEvent.scroll(host, { target: { scrollTop } });
    scroll(scrollHeight());
    return { host, layout, scroll };
  }

  it("offers a jump halfway through a tall turn and follows later growth after the click", () => {
    const sock = boot([reply]);
    const { host, layout, scroll } = layoutLatest(reply.id, 19_848);
    scroll(host.scrollTop - 150);
    expect(jump()).toBeNull();
    scroll(9_924);
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(host.scrollTop).toBe(host.scrollHeight - host.clientHeight);
    expect(jump()).toBeNull();
    layout.height += 500;
    receive(sock, messagePage(session.id, [{ ...reply, status: "streaming" }]));
    expect(host.scrollTop).toBe(host.scrollHeight - host.clientHeight);
    expect(jump()).toBeNull();
  });

  it("offers a jump when a detached streaming tail grows without a scroll event", () => {
    const resize = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: ResizeObserverCallback) {}
        private notify = () => this.cb([], this);
        observe(target: Element) {
          if (target.hasAttribute("data-transcript-scroller")) resize.add(this.notify);
        }
        unobserve() {}
        disconnect() {
          resize.delete(this.notify);
        }
      },
    );
    boot([{ ...reply, status: "streaming" }]);
    const { host, layout, scroll } = layoutLatest(reply.id, 19_848);
    scroll(host.scrollTop - 30);
    expect(jump()).toBeNull();
    layout.height += 500;
    act(() => resize.forEach((notify) => notify()));
    expect(jump()).not.toBeNull();
  });

  it("ignores the blank floor added by a top-anchored fold collapse", () => {
    boot([reply]);
    const { host, layout } = layoutLatest(reply.id, 19_848);
    act(() => {
      const complete = beginTopFold(host, 600);
      layout.height -= 600;
      complete();
    });
    expect(layout.height - host.scrollTop).toBeLessThan(host.clientHeight);
    expect(host.scrollHeight).toBeGreaterThan(layout.height + 150);
    expect(jump()).toBeNull();
  });

  it("offers the live tail at the bottom of a detached history window", async () => {
    const old = message("old", { agentId: "a1", content: "A cold reply" });
    const latest = { ...reply, timestamp: 2 };
    const sock = boot([latest], initFrame([session], { historyWindow: true }));
    fireEvent.change(openPalette(), { target: { value: "cold" } });
    await act(() => vi.dynamicImportSettled());
    receive(sock, searchReply("cold", session, old));
    fireEvent.click(screen.getByRole("option"));
    expect(sock.frames("load_messages").at(-1)?.around).toBe(old.id);
    receive(sock, { ...messagePage(session.id, [old]), around: old.id, hasNewer: true });
    const { host } = layoutLatest(old.id, 500);
    // Forward scroll at the bottom can reattach only at the live tail.
    fireEvent.wheel(host, { deltaY: 100, deltaX: 0 });
    const requestCount = sock.frames("load_messages").length;
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    const [request] = sock.frames("load_messages").slice(requestCount);
    expect(request).toMatchObject({ workspaceId: session.id });
    expect([request.before, request.after, request.around].every((value) => value == null)).toBe(
      true,
    );
    receive(sock, messagePage(session.id, [latest]));
    expect(screen.getByText(latest.content)).toBeTruthy();
    expect(jump()).toBeNull();
  });
});

it("does not jump to a local namesake when the quote source is gone", async () => {
  const other = workspace("w2");
  const ref = {
    workspaceId: other.id,
    messageId: "m",
    fromAgent: "B",
    fromAvatar: "B",
    preview: "x",
  };
  const sent = message("s", { kind: "user", agentId: null, timestamp: 2, forwardRef: ref });
  const { sock } = mountStateApp(initFrame([session, other]));
  receive(sock, messagePage(session.id, [message("m", { content: "x" }), sent]));
  advanceTime(20);

  fireEvent.click(document.querySelector("#msg-s .forward-ref")!);
  await flushEffects(() => receive(sock, messagePage(other.id, [])));
  expect(document.querySelector("#msg-m.message-highlight")).toBeNull();
  expect(screen.getByText("That message is no longer in the history.")).toBeTruthy();
});

it("continues and appends note results when the palette reports more at offset 50,000", async () => {
  const sock = boot();
  const query = "noteworthy";
  fireEvent.change(openPalette(), { target: { value: query } });
  await act(() => vi.dynamicImportSettled());
  advanceTime(150);
  const notes = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      kind: "note",
      projectId: "core",
      targetId: `design-${start + i}`,
      workspaceId: session.id,
      workspaceName: session.name,
      messageId: "",
      timestamp: 1,
      snippet: `${query} design ${start + i}`,
    }));
  const response = { type: "search_results", query, files: false };
  receive(sock, { ...response, hits: notes(1, 20), offset: 50_000, more: true });
  fireEvent.click(screen.getByRole("option", { name: "Show more" }));
  expect(sock.frames("search").at(-1)).toMatchObject({ query, palette: true, offset: 50_050 });
  expect(screen.getByRole("option", { name: "Loading more…" })).toBeTruthy();
  receive(sock, { ...response, hits: notes(21, 1), offset: 50_050, more: false });
  expect(screen.getAllByRole("option")).toHaveLength(21);
  expect(screen.getByRole("option", { name: /design 21/ })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "Show more" })).toBeNull();
});

it("matches strong action aliases in All and typo matches only in Actions", async () => {
  const sock = boot();
  openPalette();
  await act(() => vi.dynamicImportSettled());
  const input = screen.getByRole("combobox", { name: "Sessions, files, code…" });
  const archive = () => screen.queryByRole("option", { name: /Archive Current Session/ });
  fireEvent.change(input, { target: { value: "归档" } });
  expect(archive()).not.toBeNull();
  fireEvent.change(input, { target: { value: "archvie" } });
  expect(archive()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Actions" }));
  fireEvent.click(archive()!);
  expect(sock.frames("archive_workspace")).toMatchObject([{ workspaceId: session.id }]);
});

it("checks action destinations again when a workspace changes under the palette", async () => {
  const worker = { ...session, projectLink: { projectId: "team", role: "worker" as const } };
  const team = project("team");
  const { sock } = mountStateApp(initFrame([worker], { projects: [team] }));
  openPalette();
  await act(() => vi.dynamicImportSettled());
  fireEvent.click(screen.getByRole("button", { name: "Actions" }));
  const action = (name: RegExp) => screen.queryByRole("option", { name });
  expect(action(/Current Project Board/)).not.toBeNull();
  expect(action(/Open Terminal/)).not.toBeNull();
  expect(action(/New Project/)).not.toBeNull();
  expect(action(/New Chat/)?.textContent).toContain("⌘N");
  expect(action(/Capture Debug Snapshot/)?.textContent).toContain("Alt+Shift+S");
  const archive = screen.getByRole("option", { name: /Archive Current Session/ });
  act(() => {
    sock.receive(initFrame([{ ...worker, queued: true }], { projects: [team] }));
    archive.click();
  });
  expect(sock.frames("archive_workspace")).toEqual([]);
  openPalette();
  fireEvent.click(screen.getByRole("button", { name: "Actions" }));
  expect(action(/Archive Current Session/)).toBeNull();
  receive(sock, initFrame([worker], { projects: [{ ...team, status: "sealed" }] }));
  expect(action(/Open Terminal/)).toBeNull();
  expect(action(/Archive Current Session/)).toBeNull();
  expect(action(/Current Project Board/)).not.toBeNull();
  receive(sock, initFrame([{ ...session, archivedAt: 12 }]));
  expect(action(/Current Project Board/)).toBeNull();
  expect(action(/Open Terminal/)).toBeNull();
  expect(action(/Archive Current Session/)).toBeNull();
  act(() => sock.drop());
  expect(action(/New Project/)).toBeNull();
  expect(action(/Toggle Sidebar/)?.textContent).toContain("⌘B");
  expect(action(/Replay Demo/)).not.toBeNull();
});

it("returns to a recreated Replay Demo unless the user navigates during replay startup", async () => {
  boot();
  const replay = async () => {
    openPalette();
    await act(() => vi.dynamicImportSettled());
    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    fireEvent.click(screen.getByRole("option", { name: /Replay Demo/ }));
    await act(() => vi.dynamicImportSettled());
  };
  const creation = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
  await replay();
  await creation();
  expect(location.search).toBe("?ws=replay-demo");
  await replay();
  expect(location.search).toBe("?ws=w1");
  await creation();
  expect(location.search).toBe("?ws=replay-demo");

  await replay();
  const field = openPalette();
  fireEvent.change(field, { target: { value: session.name } });
  fireEvent.keyDown(field, { key: "Enter" });
  await creation();
  expect(location.search).toBe("?ws=w1");
});
