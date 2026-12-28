// @module-tag mixed-tier
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { summarizeHistoryPage } from "../../service/src/workspace/summary";
import type { Message as ServerMessage } from "../../service/src/workspace/types";
import { AUTO_RELOAD } from "../src/domain/client";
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

function boot() {
  const { sock } = mountStateApp(snapshot());
  receive(sock, messagePage(session.id, []));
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

it("applies the session picker before cold Enter and consumes the warm prefix", async () => {
  mountStateApp(initFrame([workspace("Alpha"), workspace("Beta")], { sessionSearch: true }));
  const input = () =>
    screen.getByRole<HTMLInputElement>("combobox", { name: "Sessions, files, code…" });
  for (const prefix of [["s Beta"], ["s", "s ", "Beta"]]) {
    openPalette();
    for (const value of prefix) fireEvent.change(input(), { target: { value } });
    fireEvent.keyDown(input(), { key: "Enter" });
    await act(() => vi.dynamicImportSettled());
    expect(input().placeholder).toContain("Search in Beta");
    expect(input().value).toBe("");
    fireEvent.keyDown(input(), { key: "Escape" });
  }
});

it("bounces to Recent in Peek and commits only a conversation accepted before navigating away", async () => {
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
  const { sock } = mountStateApp(
    initFrame([a, b], {
      projects,
      uiPrefs: { projectOrder: ["p2", "p1"], recentWsIds: [a.id, b.id] },
    }),
  );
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
    return sock.frames("send_message").at(-1)!.requestId;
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
  receive(sock, {
    type: "send_receipt",
    requestId: await enterDraft("second"),
    conversational: true,
  });
  await flushEffects();
  expect(localStorage.getItem("committedProjectId")).toBe("p2");
  expect(screen.queryByRole("button", { name: "Back to w1" })).toBeNull();
  expect(sock.frames("order_projects")).toEqual([]);
});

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
