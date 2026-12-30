import { expectNoContext } from "./helpers/workspace-test-frames";
import { deferred } from "./helpers/async";
import { describe, it, expect, vi } from "vitest";
import { Workspace } from "../../src/workspace/workspace";
import { createWorkspace, workspaceRegistry } from "./helpers/workspace-fixture";
import { FakeHost } from "./fakes";

const restoreWorkspace = (state: ReturnType<Workspace["getState"]>, host?: FakeHost) =>
  Workspace.fromState(state, workspaceRegistry(host));

function makeWorkspace(model = "gpt-5.6-terra") {
  const host = new FakeHost();
  const {
    ws,
    agent: agentInfo,
    emit,
  } = createWorkspace(host, {}, model, {
    backend: model.startsWith("gpt-") ? "codex" : "pi",
  });
  const session = host.lastSession!;
  const agentMsgs = () => ws.messages.filter((m) => m.kind === "agent");
  return { ws, emit, agentMsgs, agentInfo, session, host };
}

describe("unread results", () => {
  it("counts only a conclusion or a failure, without counting output mid-turn or a tool-only result", () => {
    const { ws, emit, host } = makeWorkspace();
    ws.postSystemMessage("note");
    emit({ kind: "text_delta", content: "I will read the file" });
    emit({ kind: "tool_use", content: "Read /a", toolUseId: "t1" });
    emit({ kind: "tool_result", content: "file output", toolUseId: "t1" });
    expect(ws.getInfo(false).unread).toBe(0);
    emit({ kind: "result", content: "" });
    expect(ws.getInfo(false).unread).toBe(0);

    emit({ kind: "text_delta", content: "Interrupted partial answer" });
    emit({ kind: "result", content: "", interrupted: true });
    expect(ws.getInfo(false).unread).toBe(0);
    emit({ kind: "text_delta", content: "Final answer" });
    expect(ws.getInfo(false).unread).toBe(0);
    emit({ kind: "result", content: "" });
    expect(ws.getInfo(false)).toMatchObject({ unread: 1, lastResult: "done" });
    emit({ kind: "text_delta", content: "partial" });
    emit({ kind: "error", content: "failed" });
    expect(ws.messages.at(-1)).toMatchObject({
      status: "error",
      content: "partial",
      events: [{ kind: "error", content: "failed", contentOffset: 7 }],
    });
    expect(restoreWorkspace(ws.getState(), host).getInfo(false)).toMatchObject({
      unread: 2,
      lastResult: "failed",
    });
  });

  it("clears a stale failure on dispatch before a fast Codex result arrives", async () => {
    const { ws, emit, session } = makeWorkspace();
    emit({ kind: "error", content: "failed" });
    vi.spyOn(session, "send").mockImplementation(() => {
      session.isRunning = true;
      expect(ws.getInfo(false)).toMatchObject({ unread: 1, lastResult: undefined });
      emit({ kind: "result", content: "" });
      return Promise.resolve();
    });
    await ws.sendMessage("resume");
  });
});

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("message queue", () => {
  it("drains a surviving queued prompt after asynchronous Stop", async () => {
    const { ws, session } = makeWorkspace();
    session.isRunning = true;
    await ws.sendMessage("doomed");
    await ws.sendMessage("survivor");
    const [doomed, survivor] = ws.messages.filter((m) => m.status === "queued");
    expect(ws.cancelQueued(doomed.id)).toBe(true);
    expect(ws.cancelQueued(doomed.id)).toBe(false);
    ws.abortAll();
    await tick();
    expect(session.sent).toEqual([]);
    session.isRunning = false;
    session.emit("runState", "idle");
    await tick();
    expect(session.sent).toEqual(["survivor"]);
    expect(ws.messages.some((m) => m.id === doomed.id)).toBe(false);
    expect(ws.messages.find((m) => m.id === survivor.id)?.status).toBe("done");
  });
});

it("distinguishes unknown context from absent fresh and unloaded context", async () => {
  const { ws, emit } = makeWorkspace();
  expectNoContext(ws.getInfo(false).agents[0]);
  await ws.sendMessage("go");
  emit({ kind: "result", content: "", context: null });
  expect(ws.getInfo(false).agents[0].context).toBeNull();
  ws.unloadMessages();
  expectNoContext(ws.getInfo(false).agents[0]);
});

it.each(["gpt-6-astra[1m]", "deepseek-v4-pro"])(
  "only enables /fast for supported models (%s)",
  async (model) => {
    let notice: string | undefined;
    const { ws, session, emit, agentMsgs } = makeWorkspace(model);
    ws.on((event) => {
      if (event.type === "extension_ui" && event.event.change.kind === "notify")
        notice = event.event.change.message;
    });
    const before = ws.messages.length;
    await ws.sendMessage("/fast on");
    expect(ws.messages).toHaveLength(before);
    if (model === "deepseek-v4-pro") {
      expect(notice).toContain("does not support Fast");
      expect(session.sent).toEqual([]);
      return;
    }
    expect(notice).toContain("Local Fast on");
    expect(ws.getInfo(false).agents[0].fast).toBe(true);
    await ws.sendMessage("hello");
    emit({ kind: "text_delta", content: "hi" });
    expect(agentMsgs().at(-1)?.fast).toBe(true);
    await ws.sendMessage("/fast off");
    expect(session.getState().config.fast).toBeUndefined();
  },
);

it("the Stop button finishes a reply left streaming even with no turn to interrupt", async () => {
  const { ws, emit, session, agentInfo, agentMsgs } = makeWorkspace();
  const interrupt = vi.fn(() => Promise.resolve(true));
  Object.assign(session, { interrupt, interruptPending: false });
  emit({ kind: "tool_use", content: "Read", toolUseId: "stray-tool" });
  const [stray] = agentMsgs();
  await ws.interruptAgent(agentInfo.id);
  expect(interrupt).not.toHaveBeenCalled();
  expect(stray.status).toBe("done");
  expect(ws.isIdle).toBe(true);

  await ws.sendMessage("go");
  const live = ws.messages.find((m) => m.kind === "agent" && m.id !== stray.id)!;
  await ws.interruptAgent(agentInfo.id);
  expect(interrupt).toHaveBeenCalled();
  // The running turn ends with its result, not here.
  expect(live.status).toBe("streaming");
});

describe("interrupting a workspace", () => {
  it("fully stops when the backend declines the interrupt", async () => {
    const { ws, session, agentMsgs } = makeWorkspace();
    Object.assign(session, { interrupt: () => Promise.resolve(false) });
    const abort = vi.spyOn(session, "abort");
    await ws.sendMessage("long job");
    expect(agentMsgs()[0].status).toBe("streaming");
    await ws.interruptAll();
    expect(abort).toHaveBeenCalledOnce();
    expect(agentMsgs()[0]).toMatchObject({ status: "done", content: "*\\[interrupted\\]*" });
  });

  it("takes the process down on a second Stop the backend has not answered", async () => {
    const { ws, session, agentInfo } = makeWorkspace();
    const interrupt = vi.fn(() => new Promise<boolean>(() => {}));
    Object.assign(session, { interrupt });
    Object.defineProperty(session, "interruptPending", {
      get: () => interrupt.mock.calls.length > 0,
    });
    const abort = vi.spyOn(session, "abort");
    await ws.sendMessage("stuck");
    void ws.interruptAgent(agentInfo.id);
    expect(abort).not.toHaveBeenCalled();
    await ws.interruptAgent(agentInfo.id);
    expect(abort).toHaveBeenCalled();
    expect(ws.messages.find((m) => m.kind === "agent")).toMatchObject({ status: "done" });
  });

  it("keeps a prior background command when Stop is repeated or declined", async () => {
    const { ws, session, agentInfo, agentMsgs } = makeWorkspace();
    const pending = deferred<boolean>();
    const backend = Object.assign(session, {
      interrupt: () => pending.promise,
      interruptPending: false,
      backgroundTaskList: [
        { id: "bg", type: "local_bash", description: "build", since: 1, cancellable: false },
      ],
    });
    await ws.sendMessage("next turn");
    const first = ws.interruptAgent(agentInfo.id);
    backend.interruptPending = true;
    await ws.interruptAgent(agentInfo.id);
    expect(agentMsgs().at(-1)?.status).toBe("streaming");
    backend.interruptPending = false;
    pending.resolve(false);
    await expect(first).rejects.toThrow(/background/);
    expect(agentMsgs().at(-1)?.status).toBe("streaming");
  });

  it("ignores late stats after clear across live, current and legacy state", async () => {
    const { ws, agentInfo, session, host } = makeWorkspace();
    const other = ws.addAgent("B", "gpt-5.6-terra", "B", "#999", { backend: "codex" });
    const otherSession = host.lastSession!;
    await ws.sendMessage("first", agentInfo.id);
    const stats = deferred<{ tokens: number; window: number }>();
    session.emit(
      "event",
      { kind: "result", content: "", context: null },
      { contextPending: stats.promise },
    );
    session.isRunning = false;
    const clearedReply = ws.messages.find((m) => m.kind === "agent" && m.agentId === agentInfo.id)!;

    await ws.sendMessage("second", other.id);
    const otherContext = { tokens: 12_000, window: 200_000 };
    otherSession.emit("event", { kind: "result", content: "", context: otherContext });
    otherSession.isRunning = false;
    expect(ws.clearContext(agentInfo.id)).toBe(true);

    stats.resolve({ tokens: 42_000, window: 200_000 });
    await vi.waitFor(() =>
      expect(clearedReply.context).toEqual({ tokens: 42_000, window: 200_000 }),
    );
    const state = ws.getState();
    const clear = state.messages!.at(-1)!;
    expect(clear).not.toHaveProperty("context");
    const current = restoreWorkspace(state);
    clear.context = null; // legacy clear marker
    const legacy = restoreWorkspace(state);
    for (const view of [ws, current, legacy]) {
      const agents = view.getInfo(false).agents;
      expectNoContext(agents.find((a) => a.id === agentInfo.id)!);
      expect(agents.find((a) => a.id === other.id)?.context).toEqual(otherContext);
    }
    await legacy.sendMessage("/context", agentInfo.id);
    expect(legacy.getMessages().at(-1)?.content).toContain("**Occupancy:** Empty");
  });
});
