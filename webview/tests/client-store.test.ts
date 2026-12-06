// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandInfo, UiDialogRequest, Workspace } from "../src/domain/client";
import { ClientStore, HIDDEN_FLUSH_MS, selectAgentCommands } from "../src/state/clientStore";
import { INACTIVE_TRANSCRIPT_BUDGET } from "../src/state/transcriptRetention";
import { agent, message, streamEvent, workspace } from "./helpers/fixtures";

const owner = { workspaceId: "background", agentId: "a", processGeneration: 1 };
const tool = streamEvent("tool_use", { toolName: "Read", toolUseId: "read" });
const delta = (content: string) => streamEvent("text_delta", { content });
const init = (store: ClientStore, workspaces: Workspace[], pendingDialogs?: UiDialogRequest[]) =>
  store.applyFrame({ type: "init", workspaces, config: { models: [] }, pendingDialogs }, 1);
const transcript = (store: ClientStore, id = "background") =>
  store.getState().workspaces.find((w) => w.id === id)!;

function seed(store: ClientStore) {
  const foreground = workspace("foreground");
  init(store, [
    foreground,
    workspace("background", {
      agents: [agent("a", { lastStreamAt: 1, retryLabel: "Retry" })],
      messages: [message("reply", { status: "streaming", timestamp: 2 })],
      messagesLoaded: true,
    }),
  ]);
  store.setActiveTranscript(foreground.id);
  return foreground;
}

const enqueue = (store: ClientStore, extra: Record<string, unknown> = {}) =>
  store.applyFrame({
    type: "stream_event",
    workspaceId: "background",
    messageId: "reply",
    event: tool,
    ...extra,
  });

const notify = (store: ClientStore, id: string) =>
  store.applyFrame({
    type: "extension_ui",
    event: { ...owner, change: { kind: "notify", id, level: "info", message: id } },
  });

afterEach(() => vi.useRealTimers());

describe("ClientStore", () => {
  it("uses a timer fallback in Node, folds a batch in order, and preserves untouched references", () => {
    expect(typeof document).toBe("undefined");
    expect(typeof requestAnimationFrame).toBe("undefined");
    vi.useFakeTimers();
    const store = new ClientStore();
    const foreground = seed(store);
    const previous = store.getState();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    enqueue(store, { event: delta("a"), agentId: "a", streamAt: 12, retryLabel: "Retry again" });
    enqueue(store, { event: delta("b"), agentId: "a", retryLabel: null });
    expect(store.getState()).toBe(previous);
    expect(vi.getTimerCount()).toBe(1);
    expect(listener).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    const current = store.getState();
    const bg = current.workspaces[1];
    expect(current.workspaces[0]).toBe(foreground);
    expect(current.workspaceIds).toBe(previous.workspaceIds);
    expect(bg).not.toBe(previous.workspaces[1]);
    expect([previous.workspaces[1].messages[0].content, bg.messages[0].content]).toEqual([
      "",
      "ab",
    ]);
    expect([bg.agents[0].lastStreamAt, bg.agents[0].retryLabel]).toEqual([12, undefined]);
    expect(listener).toHaveBeenCalledTimes(1);

    enqueue(store, { messageId: "missing" });
    store.flushStreamEvents();
    store.applyFrame({ type: "workspace_seen", workspaceId: "missing" });
    store.markLoadingOlder("background", 99);
    store.setConnected(false);
    expect(store.getState()).toBe(current);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.setConnected(true, 4);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState().connectionEpoch).toBe(4);
  });

  it("reschedules on visible/hidden transitions and cancels the schedule when flushed explicitly", () => {
    let hidden = false;
    const [cancelFrame, cancelHidden] = [vi.fn(), vi.fn()];
    const scheduler = {
      isHidden: () => hidden,
      scheduleFrame: vi.fn(() => cancelFrame),
      scheduleHidden: vi.fn(() => cancelHidden),
    };
    const store = new ClientStore({ scheduler });
    seed(store);
    enqueue(store);
    enqueue(store);
    expect(scheduler.scheduleFrame).toHaveBeenCalledTimes(1);
    hidden = true;
    enqueue(store);
    enqueue(store);
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    expect(scheduler.scheduleHidden).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      HIDDEN_FLUSH_MS,
    );
    hidden = false;
    enqueue(store);
    expect(cancelHidden).toHaveBeenCalledTimes(1);
    expect(scheduler.scheduleFrame).toHaveBeenCalledTimes(2);
    store.flushStreamEvents();
    expect(cancelFrame).toHaveBeenCalledTimes(2);
    expect(transcript(store).messages[0].events).toHaveLength(5);
  });

  it("keeps workspaceIds across metadata updates and unchanged reconnect init, replacing on create/delete", () => {
    const store = new ClientStore();
    seed(store);
    const ids = store.getState().workspaceIds;
    store.applyFrame({ type: "workspace_seen", workspaceId: "background" });
    expect(store.getState().workspaceIds).toBe(ids);
    const foreground = seed(store);
    expect(store.getState().workspaceIds).toBe(ids);
    store.applyFrame({ type: "workspace_created", workspace: workspace("new") });
    const afterCreate = store.getState().workspaceIds;
    expect(afterCreate).not.toBe(ids);
    expect([...afterCreate]).toEqual(["foreground", "background", "new"]);
    store.applyFrame({ type: "workspace_deleted", workspaceId: "background" });
    expect([...store.getState().workspaceIds]).toEqual(["foreground", "new"]);
    expect(store.getState().workspaceIds).not.toBe(afterCreate);
    expect(store.getState().workspaces[0]).toBe(foreground);
  });

  it("skips inactive transcript eviction when retainInactive is false", () => {
    const store = new ClientStore({ retainInactive: false });
    const huge = workspace("background", {
      messagesLoaded: true,
      messages: [message("old", { timestamp: 1, content: "x".repeat(INACTIVE_TRANSCRIPT_BUDGET) })],
    });
    init(store, [huge]);
    store.setActiveTranscript(null);
    expect(transcript(store)).toBe(huge);
  });

  it("applies agent lastStreamAt and retryLabel on stream events even when the message is not loaded", () => {
    const store = new ClientStore({ retainInactive: false });
    seed(store);
    const frame = {
      messageId: "unloaded",
      event: delta("x"),
      agentId: "a",
      streamAt: 999,
      retryLabel: "Retrying (1/3)",
    };
    enqueue(store, frame);
    store.flushStreamEvents();
    const { lastStreamAt, retryLabel } = transcript(store).agents[0];
    expect([lastStreamAt, retryLabel]).toEqual([999, "Retrying (1/3)"]);
  });

  it("invokes question draft callbacks on init reconciliation and dialog resolution", () => {
    const [onReconcileQuestionDrafts, onClearQuestionDraft] = [vi.fn(), vi.fn()];
    const store = new ClientStore({ onReconcileQuestionDrafts, onClearQuestionDraft });
    const timing = { timeoutMs: 100, createdAt: 0, expiresAt: 100 };
    const dialog: UiDialogRequest = {
      ...owner,
      ...timing,
      requestId: "r",
      method: "input",
      title: "T",
    };
    init(store, [workspace("background")], [dialog]);
    expect(onReconcileQuestionDrafts).toHaveBeenCalledExactlyOnceWith([dialog]);
    store.applyFrame({ type: "ui_dialog_resolved", dialog });
    expect(onClearQuestionDraft).toHaveBeenCalledExactlyOnceWith(dialog);
  });

  it("schedules only the next notice expiry, dismisses by identity, and cancels timers on dispose", () => {
    vi.useFakeTimers();
    const store = new ClientStore({ now: () => Date.now() });
    const listener = vi.fn();
    const notices = () => store.getState().extensionUi.notices;
    store.subscribe(listener);
    notify(store, "first");
    vi.advanceTimersByTime(500);
    notify(store, "second");
    expect(vi.getTimerCount()).toBe(1);
    store.dismissNotice({ ...notices()[0] });
    expect(listener).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(7_500);
    expect([notices().map((n) => n.id), vi.getTimerCount()]).toEqual([["second"], 1]);
    vi.advanceTimersByTime(500);
    expect([notices(), vi.getTimerCount()]).toEqual([[], 0]);
    notify(store, "dismissed");
    store.dismissNotice(notices()[0]);
    expect([notices(), vi.getTimerCount()]).toEqual([[], 0]);

    seed(store);
    enqueue(store);
    notify(store, "active");
    const before = store.getState();
    listener.mockClear();
    expect(vi.getTimerCount()).toBe(2);
    store.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(store.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it("preserves an explicit empty agent command list while falling back to global for absent keys", () => {
    const store = new ClientStore();
    const global: CommandInfo[] = [{ name: "help", description: "", argumentHint: "" }];
    const empty: CommandInfo[] = [];
    seed(store);
    store.applyFrame({ type: "commands_update", commands: global });
    const type = "agent_commands_update";
    store.applyFrame({ type, workspaceId: "background", agentId: "b", commands: empty });
    const pick = (ws: string | null, ag?: string) => selectAgentCommands(store.getState(), ws, ag);
    expect(pick("background", "b")).toBe(empty);
    expect(pick("background", "unknown")).toBe(global);
    expect(pick("unknown", "b")).toBe(global);
    expect(pick(null, "b")).toBe(global);
    expect(pick("background", undefined)).toBe(global);
  });
});
