import { describe, it, expect, onTestFinished, vi } from "vitest";
import { LIVE_THINKING_MAX_CHARS } from "../../../shared/stream-events";
import { summarizeMessage } from "../../src/workspace/summary";
import { FakeHost, FakeSession } from "./fakes";
import { deferred } from "./helpers/async";
import {
  createWorkspace,
  workspaceCallbacks,
  workspaceRegistry,
} from "./helpers/workspace-fixture";
import { historyMessage, userMessage } from "./helpers/history";
import { Workspace, WorkspaceCallbacks } from "../../src/workspace/workspace";
import { HostSessionHandle } from "../../src/session/handle";
import { LocalHost } from "../../src/session/host";
import type { SessionConfig, StreamEvent } from "../../src/session/types";

function signalWake(session: FakeSession) {
  let pending = true;
  Object.defineProperty(session, "wakeDue", { get: () => pending && !session.isRunning });
  Object.assign(session, {
    takeWake() {
      pending = false;
      return { prompt: "Check the runs.", reason: "runs" };
    },
  });
  session.emit("wakeDue");
}

class LifecycleHost extends FakeHost {
  sessions = new Map<string, FakeSession>();
  createSession(id: string, config: SessionConfig) {
    const session = new FakeSession(config);
    session.abort = () => {
      session.isRunning = false;
    };
    this.sessions.set(id, session);
    return (this.lastSession = session);
  }
  replaceSession(id: string, config: SessionConfig) {
    this.sessions.get(id)?.removeAllListeners();
    void this.destroySession(id);
    return this.createSession(id, config);
  }
  destroySession(id: string) {
    this.sessions.get(id)?.abort();
    this.sessions.delete(id);
    return Promise.resolve();
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeWorkspace(cb?: Partial<WorkspaceCallbacks>) {
  const host = new LifecycleHost();
  const fixture = createWorkspace(host, cb);
  return { ...fixture, host, session: host.sessions.get(fixture.agent.id)! };
}

it("projects network waiting as transient without blocking Send", async () => {
  const onAgentUpdated = vi.fn<NonNullable<WorkspaceCallbacks["onAgentUpdated"]>>();
  const { ws, agent, session } = makeWorkspace({ onAgentUpdated });
  onTestFinished(() => ws.dispose());
  ws.projectLink = { projectId: "p1", role: "lead" };
  onAgentUpdated.mockClear();
  ws.setNetworkWaiting(agent.id, true);
  ws.setNetworkWaiting(agent.id, true);
  const fresh = ws.getInfo(false).agents[0];
  expect(fresh).toMatchObject({ networkWaiting: true, busy: false, state: "idle" });
  expect(onAgentUpdated.mock.calls).toEqual([[ws.id, fresh, true]]);
  expect(ws.getState().agents[0]).not.toHaveProperty("networkWaiting");
  await ws.sendMessage("Manual message");
  expect(session.sent).toEqual(["Manual message"]);
  expect(ws.isNetworkWaiting(agent.id)).toBe(true);
  ws.setNetworkWaiting(agent.id, false);
  expect(ws.isNetworkWaiting(agent.id)).toBe(false);
  expect(onAgentUpdated).toHaveBeenLastCalledWith(ws.id, ws.getInfo(false).agents[0], true);
});

it("coalesces tool progress while snapshots track each frame", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const onAgentUpdated = vi.fn();
  const { ws, session } = makeWorkspace({ onAgentUpdated });
  await ws.sendMessage("run");
  ws.takeChanged();
  onAgentUpdated.mockClear();
  const progress = () => session.emit("stream_progress");
  progress();
  vi.advanceTimersByTime(4_999);
  progress();
  const fresh = ws.getInfo(false).agents[0];
  expect(fresh.lastStreamAt).toBe(Date.now());
  expect(onAgentUpdated).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(onAgentUpdated).toHaveBeenLastCalledWith(ws.id, fresh, true);
  expect(ws.hasChanges()).toBe(false);
});

describe("Workspace teardown", () => {
  it.each(["dispose", "remove"])("does not dispatch queued work during %s", async (action) => {
    const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
    const { ws, host, agent, session } = makeWorkspace({ onMessageDone });
    await ws.sendMessage("running");
    await ws.sendMessage("queued");
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    const queued = ws.messages.find((m) => m.status === "queued")!;
    if (action === "dispose") await ws.dispose();
    else {
      expect(ws.removeAgent(agent.id)).toEqual([queued.id]);
      expect(ws.removeAgent(agent.id)).toBeNull();
      expect(ws.messages.some((m) => m.id === queued.id)).toBe(false);
      expect(reply.status).toBe("done");
      expect(
        onMessageDone.mock.calls.some(([, id, status]) => id === reply.id && status === "done"),
      ).toBe(true);
      expect(ws.isIdle).toBe(true);
    }
    await tick();
    expect(session.sent).toEqual(["running"]);
    expect(host.sessions.size).toBe(0);
    expect(session.listenerCount("event")).toBe(0);
  });
});

it.each(["turn", "subagent"])(
  "folds out-of-order %s tool results into their exact calls",
  async (scope) => {
    const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
    const { ws, emit, session } = makeWorkspace({ onMessageDone });
    await ws.sendMessage("go");
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    const child = { taskId: "child", description: "read" };
    const nested = scope === "subagent";
    if (nested) emit({ kind: "subagent_start", content: "", subagent: child });
    const send = (event: StreamEvent) =>
      emit(
        nested
          ? { kind: "subagent_progress", content: "", subagent: { ...child, _innerEvent: event } }
          : event,
      );
    for (const id of ["first", "second"])
      send({ kind: "tool_use", content: "Read", toolUseId: id });
    if (!nested) {
      emit({ kind: "result", content: "" });
      session.isRunning = false;
    }
    for (const id of ["second", "first"])
      send({
        kind: "tool_result",
        content: id,
        toolUseId: id,
        isError: id === "first",
        isMarkdown: true,
        durationMs: 17,
      });
    const events = nested ? reply.events?.[0].subagent?.events : reply.events;
    expect(events).toMatchObject(
      ["first", "second"].map((id) => ({
        kind: "tool_use",
        toolUseId: id,
        toolResult: id,
        toolResultIsMarkdown: true,
        durationMs: 17,
      })),
    );
    expect(events?.map((e) => Boolean(e.toolResultIsError))).toEqual([true, false]);
    if (nested) expect(reply.events?.map((e) => e.kind)).toEqual(["subagent_start"]);
    else {
      expect(ws.messages.filter((m) => m.kind === "agent").map((m) => m.id)).toEqual([reply.id]);
      expect(onMessageDone.mock.calls.filter(([, id]) => id === reply.id)).toHaveLength(3);
    }
    session.isRunning = false;
    await ws.dispose();
  },
);

it("snapshots the active timer and bounded live thinking without persisting transient fields", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const { ws, emit } = makeWorkspace();
  await ws.sendMessage("go");
  const reply = ws.messages.find((m) => m.kind === "agent")!;
  const timing = () => [
    summarizeMessage(reply).waitingSince,
    summarizeMessage(reply).liveThinkingSince,
  ];
  expect(timing()).toEqual([1000, undefined]);
  clock.mockReturnValue(8000);
  emit({ kind: "thinking_delta", content: "draft", startedAt: 7500 });
  emit({ kind: "thinking_delta", content: " more" });
  expect(timing()).toEqual([undefined, 7500]);
  expect(summarizeMessage(reply).liveThinking).toBe("draft more");
  expect(JSON.stringify(ws.getState())).not.toContain("liveThinking");
  expect(JSON.stringify(ws.getState())).not.toContain("liveThinkingSince");
  emit({ kind: "thinking", content: "finished", durationMs: 500 });
  expect(summarizeMessage(reply).liveThinking).toBeUndefined();
  emit({ kind: "tool_use", content: "Read", toolUseId: "read" });
  const before = reply.events!;
  emit({ kind: "thinking_tokens", content: "", tokens: 42 });
  expect(timing()).toEqual([undefined, undefined]);
  clock.mockReturnValue(10000);
  emit({ kind: "tool_result", content: "OK", toolUseId: "read" });
  expect(ws.messages.find((m) => m.id === reply.id)).toBe(reply);
  expect(reply.events).not.toBe(before);
  expect(before[0].tokens).toBeUndefined();
  expect(before[1].toolResult).toBeUndefined();
  expect(timing()).toEqual([10000, undefined]);
  expect(JSON.stringify(ws.getState())).not.toContain("waitingSince");
  emit({ kind: "result", content: "" });
  expect(timing()).toEqual([undefined, undefined]);
  expect(summarizeMessage(reply).liveThinking).toBeUndefined();
  expect(reply.events?.map((e) => [e.kind, e.tokens, e.durationMs])).toEqual([
    ["thinking", 42, 500],
    ["tool_use", undefined, undefined],
  ]);
  await ws.dispose();
});

it("bounds in-flight liveThinking to the latest tail and clears it on block or turn end", async () => {
  const { ws, emit } = makeWorkspace();
  await ws.sendMessage("go");
  const reply = ws.messages.find((m) => m.kind === "agent")!;
  const head = "a".repeat(LIVE_THINKING_MAX_CHARS + 200);
  const tail = "\n[Antigravity tool: read_file]";
  emit({ kind: "thinking_delta", content: "", startedAt: 5000 });
  expect(summarizeMessage(reply)).toMatchObject({ liveThinking: "", liveThinkingSince: 5000 });
  emit({ kind: "thinking_delta", content: head, startedAt: 5000 });
  emit({ kind: "thinking_delta", content: tail, startedAt: 5000 });
  const snap = summarizeMessage(reply);
  expect(snap.liveThinkingSince).toBe(5000);
  expect(snap.liveThinking!.length).toBeLessThanOrEqual(LIVE_THINKING_MAX_CHARS);
  expect(snap.liveThinking!.startsWith("…")).toBe(true);
  expect(snap.liveThinking!.endsWith(tail)).toBe(true);
  expect(JSON.stringify(ws.getState())).not.toContain("Antigravity tool");
  // Closing thinking_delta clears the transient buffer immediately.
  emit({ kind: "thinking_delta", content: "", durationMs: 2500 });
  expect(summarizeMessage(reply).liveThinking).toBeUndefined();
  expect(summarizeMessage(reply).liveThinkingSince).toBeUndefined();
  // Starting a new thinking block and finishing the turn also clears liveThinking.
  emit({ kind: "thinking_delta", content: "second block", startedAt: 9000 });
  expect(summarizeMessage(reply).liveThinking).toBe("second block");
  emit({ kind: "result", content: "" });
  expect(summarizeMessage(reply).liveThinking).toBeUndefined();
  expect(summarizeMessage(reply).liveThinkingSince).toBeUndefined();
  await ws.dispose();
});

describe("Workspace model switching", () => {
  const models = [
    {
      id: "gpt-5.6-terra",
      label: "Terra",
      backend: "codex" as const,
      effortLevels: ["high", "low"],
    },
    { id: "demo/model", label: "Demo", backend: "pi" as const, effortLevels: ["low"] },
  ];

  it("does not let a model switch overtake the first prompt", async () => {
    const { ws, agent, session, host } = makeWorkspace({ modelOptions: () => models });
    const sending = ws.sendMessage("first prompt");
    const switching = ws.sendMessage("/model demo/model");
    await Promise.all([sending, switching]);
    expect(session.sent).toEqual(["first prompt"]);
    expect(host.sessions.get(agent.id)).toBe(session);
    expect(ws.messages.find((msg) => msg.localCommand)?.content).toContain("cannot move");
  });

  it.each([
    {
      prompt: "/model",
      reply: "**A** runs on **Terra** (`gpt-5.6-terra`).\nAvailable: **gpt-5.6-terra**",
      empty: true,
    },
    {
      prompt: "/fast on",
      reply: "Fast mode in this session for **A** turned **on**.",
      empty: true,
    },
    { prompt: "/fast on", reply: "Fast mode for **A** turned **on**.", empty: true },
    { prompt: "hello", reply: "Hi there.", empty: false },
  ])("recognizes pre-upgrade history after '$prompt'", async ({ prompt, reply, empty }) => {
    const { ws, host, agent } = makeWorkspace();
    const state = ws.getState();
    state.messages!.push(
      userMessage("user", prompt),
      historyMessage("reply", reply, 2, {
        agentId: agent.id,
        turnId: "turn-legacy",
        events: [],
      }),
    );
    const restored = Workspace.fromState(state, workspaceRegistry(host), {
      ...workspaceCallbacks,
      modelOptions: () => models,
    });
    expect(restored.getInfo().agents[0].canSwitchBackend).toBe(empty);
    await restored.sendMessage("/model demo/model");
    expect(host.sessions.get(agent.id)?.getState().config.backend).toBe(empty ? "pi" : "codex");
  });

  it("rebinds panel tools on a replacement managed by LocalHost", async () => {
    const host = new LocalHost("local", "Local");
    const tools = { instructions: "Project instructions", tools: [] };
    const onAgentUpdated = vi.fn();
    const onSessionReplaced = vi.fn((_ws: Workspace, session: HostSessionHandle) => {
      session.setPanelTools?.(tools);
    });
    const { ws, agent } = createWorkspace(
      host,
      { modelOptions: () => models, onSessionReplaced, onAgentUpdated },
      "gpt-5.6-terra",
      { backend: "codex", effort: "low" },
      "account",
    );
    ws.projectLink = { projectId: "proj", role: "lead" };
    const original = ws.agents.get(agent.id)!.session;
    const disposed = vi.spyOn(original, "dispose");
    try {
      expect(ws.getInfo().agents[0].canSwitchBackend).toBe(true);
      await ws.sendMessage("/model");
      expect(ws.messages.at(-1)?.content).toContain("`demo/model`");
      await ws.sendMessage("/model demo/model");
      const replacement = ws.agents.get(agent.id)!.session;
      expect(disposed).toHaveBeenCalledOnce();
      expect(original.listenerCount("event")).toBe(0);
      expect(replacement.getState().config).toMatchObject({
        cwd: "/tmp",
        model: "demo/model",
        backend: "pi",
        effort: "low",
      });
      expect(onAgentUpdated).toHaveBeenLastCalledWith(
        ws.id,
        expect.objectContaining({
          id: agent.id,
          name: agent.name,
          avatar: agent.avatar,
          color: agent.color,
          isDefault: true,
          model: "demo/model",
          canSwitchBackend: true,
        }),
      );
      expect(ws.agents.get(agent.id)?.info.account).toBe("account");
      expect(ws.projectLink).toEqual({ projectId: "proj", role: "lead" });
      expect(onSessionReplaced).toHaveBeenCalledWith(ws, replacement);
      const restored = Workspace.fromState(ws.getState(), workspaceRegistry()).getInfo();
      expect(restored.projectLink).toEqual(ws.projectLink);
      expect(restored.agents[0]).toMatchObject({ id: agent.id, account: "account" });
      const replacementDisposed = vi.spyOn(replacement, "dispose");
      await ws.dispose();
      expect(replacementDisposed).toHaveBeenCalledOnce();
      expect((host as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
    } finally {
      await host.close();
    }
  });

  it.each(["busy", "native ID", "finished turn"])(
    "keeps an existing backend with %s",
    async (state) => {
      const { ws, host, agent, session, emit } = makeWorkspace({ modelOptions: () => models });
      if (state === "busy") session.isRunning = true;
      if (state === "native ID") session.sessionId = "existing";
      if (state === "finished turn") {
        await ws.sendMessage("go");
        emit({ kind: "text_delta", content: "done" });
        emit({ kind: "result", content: "" });
        session.isRunning = false;
        ws.clearContext(agent.id);
      }
      expect(ws.getInfo().agents[0].canSwitchBackend).toBe(false);
      await ws.sendMessage("/model demo/model");
      expect(host.sessions.get(agent.id)).toBe(session);
    },
  );
});

it("a reply cut off by a restart is marked interrupted, and orphaned queue entries go", () => {
  const { ws: original, agent } = makeWorkspace();
  const queued = (id: string, queuedFor: string) =>
    historyMessage(id, id, 4, { kind: "user", agentId: null, status: "queued", queuedFor });
  const ws = Workspace.fromState(
    {
      ...original.getState(),
      messages: [
        userMessage("u", "go", 2),
        historyMessage("r", "half", 3, { agentId: agent.id, status: "streaming" }),
        queued("q1", agent.id),
        queued("q2", "agent-gone"),
      ],
    },
    workspaceRegistry(),
  );
  const reply = ws.messages.find((m) => m.id === "r")!;
  expect(reply.status).toBe("done");
  expect(reply.content).toBe("half\n\n*\\[interrupted\\]*");
  expect(ws.messages.map((m) => m.id)).toEqual(["u", "r", "q1"]);
});

describe("Workspace wake-ups", () => {
  it("sends a due wake-up after queued prompts", async () => {
    const { ws, session } = makeWorkspace();
    await ws.sendMessage("first");
    await ws.sendMessage("queued");
    signalWake(session);
    await tick();
    expect(session.sent).toEqual(["first"]);
    const order = ["first", "queued", "Check the runs."];
    for (const count of [2, 3]) {
      session.isRunning = false;
      session.emit("event", { kind: "result", content: "" });
      await tick();
      expect(session.sent).toEqual(order.slice(0, count));
    }
    const reply = ws.messages.at(-1)!;
    expect(reply.kind).toBe("agent");
    expect(reply.events?.[0]).toMatchObject({ kind: "notice", level: "wakeup" });
    expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
      "first",
      "queued",
    ]);
  });

  it.each(["paused", "retry"])("does not let a wake-up overtake %s", async (guard) => {
    const { ws, agent, session, emit } = makeWorkspace();
    const prior = guard === "retry" ? ["first"] : [];
    if (guard === "retry") {
      await ws.sendMessage("first");
      session.isRunning = false;
      emit({ kind: "error", content: "Usage limit reached (session)." });
      await tick();
    }
    ws.pauseAgent(agent.id, Date.now() + (guard === "retry" ? -1 : 60_000), guard === "retry");
    signalWake(session);
    await tick();
    expect(session.sent).toEqual(prior);
    if (guard === "retry") {
      expect(ws.retryLast(agent.id)).toBe(true);
      prior.push("first");
      expect(session.sent).toEqual(prior);
      session.isRunning = false;
      emit({ kind: "result", content: "" });
    } else ws.endPause(agent.id);
    await tick();
    expect(session.sent).toEqual([...prior, "Check the runs."]);
  });
});

describe("Same-room peer discussion", () => {
  const finish = (session: FakeSession, text: string, interrupted = false) => {
    if (text) session.emit("event", { kind: "text_delta", content: text });
    session.isRunning = false;
    session.emit("event", { kind: "result", content: "", interrupted });
  };

  const addPeer = (ws: Workspace, host: LifecycleHost, name = "B") => {
    const info = ws.addAgent(name, "gpt-5.6-terra", "b", "#888", { backend: "codex" });
    return { info, session: host.sessions.get(info.id)! };
  };

  it("sends one group prompt to each peer and queues the busy one", async () => {
    const { ws, host, session: a } = makeWorkspace();
    const { info: bob, session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage("busy", bob.id);
    const steer = vi.fn(() => Promise.resolve(true));
    Object.assign(b, { steer, steerTurnId: "busy-turn" });
    await ws.sendMessage("@A @B shared");
    const parent = ws.getMessages().find((m) => m.content === "@A @B shared")!;
    const wire = summarizeMessage(parent);
    expect(wire).not.toHaveProperty("roomInputs");
    expect(wire).not.toHaveProperty("canPromote");
    expect(ws.promoteQueuedToCurrentTurn(parent.id, "busy-turn")).toBe(false);
    expect(steer).not.toHaveBeenCalled();
    expect(
      ws
        .getMessages()
        .filter((m) => m.kind === "user")
        .map((m) => m.content),
    ).toEqual(["busy", "@A @B shared"]);
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]).toContain("shared");
    expect(a.sent[0]).toContain("User: busy");
    expect(b.sent).toEqual(["busy"]);
    finish(b, "busy reply");
    await tick();
    expect(b.sent).toEqual(["busy", "shared"]);
    expect(ws.hasQueuedInput).toBe(false);
  });

  it("runs one cross-review round and synthesizes on the first explicit target", async () => {
    const { ws, host, session: a } = makeWorkspace();
    const { session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage(
      "@B @A proposal",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      1,
    );
    expect(a.sent).toEqual(["proposal"]);
    expect(b.sent).toEqual(["proposal"]);
    finish(a, "draft A");
    await tick();
    finish(b, "draft B");
    // The reviewers are queued internally, not as cancellable composer drafts.
    expect(ws.isIdle).toBe(false);
    expect(ws.hasQueuedInput).toBe(false);
    await tick();
    expect(a.sent.at(-1)).toContain("Cross-review 1/1");
    expect(b.sent.at(-1)).toContain("Cross-review 1/1");
    expect(b.sent.at(-1)).toContain("Do not modify files");
    finish(a, "review A");
    finish(b, "review B");
    await tick();
    expect(b.sent.at(-1)).toContain("Consensus / Remaining trade-offs / Recommended plan");
    expect(ws.getMessages().filter((m) => m.kind === "user")).toHaveLength(1);
    expect(ws.getMessages().at(-1)?.discussion).toEqual({ kind: "synthesis" });
  });

  it("relays a peer mention at most twice and projects the last hop's limit", async () => {
    const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
    const { ws, host, session: a } = makeWorkspace({ onMessageDone });
    const { session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage("@A proposal");
    finish(a, "@B Please verify this.");
    await tick();
    expect(b.sent.at(-1)).toContain("A requested your input");
    finish(b, "@A Please check the assumptions.");
    await tick();
    expect(a.sent.at(-1)).toContain("B requested your input");
    finish(a, "@B Any other objections?");
    await tick();
    expect(a.sent).toHaveLength(2);
    expect(b.sent).toHaveLength(1);
    const label = { kind: "relay", from: "B", hop: 2, limitReached: true };
    expect(ws.getMessages().at(-1)?.discussion).toEqual(label);
    expect(onMessageDone.mock.lastCall?.[5]).toMatchObject({ discussion: label });
  });

  it("shares a manual input only after receipt, never while its draft is cancellable", async () => {
    const { ws, host, agent, session: a } = makeWorkspace();
    const { info: bob, session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage("busy", agent.id);
    await ws.sendMessage("cancel me", agent.id);
    await ws.sendMessage("peer check", bob.id);
    expect(b.sent.at(-1)).not.toContain("cancel me");
    expect(ws.cancelQueued(ws.messages.find((m) => m.content === "cancel me")!.id)).toBe(true);
    await ws.sendMessage("accepted later", agent.id);
    finish(b, "checked");
    await ws.sendMessage("before receipt", bob.id);
    expect(b.sent.at(-1)).not.toContain("accepted later");
    finish(a, "ready");
    await tick();
    finish(b, "checked again");
    await ws.sendMessage("after receipt", bob.id);
    expect(b.sent.at(-1)).toContain("User: accepted later");
    finish(b, "done");
    await ws.sendMessage("next", bob.id);
    expect(b.sent.at(-1)).not.toContain("accepted later");
  });

  it("publishes the restored steer turn when a manual follow-up ends review", async () => {
    const onAgentUpdated = vi.fn<NonNullable<WorkspaceCallbacks["onAgentUpdated"]>>();
    const { ws, host, agent, session: a } = makeWorkspace({ onAgentUpdated });
    addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    Object.assign(a, { steerTurnId: "draft-turn" });
    await ws.sendMessage("@all draft", undefined, undefined, undefined, undefined, undefined, 1);
    expect(ws.getInfo(false).agents[0].steerTurnId).toBeNull();
    onAgentUpdated.mockClear();
    await ws.sendMessage("new question", agent.id);
    const fresh = ws.getInfo(false).agents[0];
    expect(fresh.steerTurnId).toBe("draft-turn");
    expect(onAgentUpdated).toHaveBeenCalledWith(ws.id, fresh, true);
  });

  it("includes the accepted manual draft after a confirmed quota retry", async () => {
    const {
      ws,
      host,
      session: a,
    } = makeWorkspace({ onRateLimit: (_id, id) => ws.pauseAgent(id, Date.now() + 60_000, true) });
    const { info: bob, session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage("@all proposal", undefined, undefined, undefined, undefined, undefined, 1);
    finish(a, "draft A");
    b.isRunning = false;
    b.emit(
      "event",
      { kind: "error", content: "limited" },
      { limit: { resetsAt: Date.now() / 1000 + 60 } },
    );
    expect(ws.retryLast(bob.id)).toBe(true);
    finish(b, "draft after quota reset");
    await tick();
    expect(a.sent.at(-1)).toContain("draft after quota reset");
    expect(b.sent.at(-1)).toContain("Cross-review 1/1");
  });

  it("interrupts active automatic turns without aborting their sessions", async () => {
    const { ws, host, agent, session: a } = makeWorkspace();
    const { session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage("@all proposal", undefined, undefined, undefined, undefined, undefined, 2);
    finish(a, "draft A");
    finish(b, "draft B");
    await tick();
    expect(a.sent.at(-1)).toContain("Cross-review 1/2");
    const graceful = [a, b].map((peer) => {
      const abort = vi.spyOn(peer, "abort");
      const interrupt = vi.fn(() => {
        finish(peer, "", true);
        return Promise.resolve(true);
      });
      Object.assign(peer, { interrupt });
      return { abort, interrupt };
    });
    await ws.interruptAgent(agent.id);
    await tick();
    for (const { interrupt, abort } of graceful) {
      expect(interrupt).toHaveBeenCalledOnce();
      expect(abort).not.toHaveBeenCalled();
    }
    expect(a.sent).toHaveLength(2);
    expect(b.sent).toHaveLength(2);
  });

  it("includes a recovered manual ACP draft in the room's first review", async () => {
    const { ws, host, session: a } = makeWorkspace();
    const { info: bob, session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    const proposal = "@all proposal";
    await ws.sendMessage(proposal, undefined, undefined, undefined, undefined, undefined, 1);
    const parent = ws.getMessages().find((message) => message.content === proposal)!;
    const draft = ws.agents.get(bob.id)!.turns.input!;
    finish(a, "draft A");
    b.isRunning = false;
    const fence = deferred<void>();
    Object.assign(b, { dispatchBlocked: true });
    b.emit(
      "event",
      { kind: "error", content: "ACP stream interrupted" },
      {
        isolation: {
          source: "ACP",
          isolated: fence.promise,
          refusalText: "",
          retry: { inputId: draft.id, text: "proposal" },
        },
      },
    );
    await tick();
    expect(b.sent).toEqual(["proposal"]);
    Object.assign(b, { dispatchBlocked: false });
    fence.resolve();
    await vi.waitFor(() => expect(b.sent).toEqual(["proposal", "proposal"]));
    finish(b, "recovered draft B");
    await vi.waitFor(() => expect(a.sent.at(-1)).toContain("Cross-review 1/1"));
    expect(a.sent.at(-1)).toContain("recovered draft B");
    expect(b.sent.at(-1)).toContain("Cross-review 1/1");
    expect(
      ws.getMessages().find((message) => message.content === "recovered draft B")?.replyTo,
    ).toBe(parent.id);
    expect(ws.getMessages().filter((message) => message.kind === "user")).toEqual([parent]);
  });

  it("fences an interrupted ACP peer review without retrying the automatic turn", async () => {
    const onLeadTerminal = vi.fn<NonNullable<WorkspaceCallbacks["onLeadTerminal"]>>();
    const { ws, host, session: a } = makeWorkspace({ onLeadTerminal });
    const { info: bob, session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage("@all proposal", undefined, undefined, undefined, undefined, undefined, 1);
    finish(a, "draft A");
    finish(b, "draft B");
    await tick();
    expect(b.sent.at(-1)).toContain("Cross-review 1/1");
    onLeadTerminal.mockClear();

    const interruption = deferred<void>();
    Object.assign(b, { dispatchBlocked: true, isRunning: false });
    b.emit(
      "event",
      { kind: "error", content: "ACP stream interrupted" },
      {
        isolation: {
          source: "ACP",
          isolated: interruption.promise,
          refusalText: "",
          retry: { inputId: "automatic-review", text: "retry the review" },
        },
      },
    );
    expect(onLeadTerminal).not.toHaveBeenCalled();
    expect(ws.getMessages().at(-1)).toMatchObject({
      status: "error",
      discussion: { kind: "review" },
    });
    await ws.sendMessage("manual follow-up", bob.id);
    expect(b.sent).toHaveLength(2);
    Object.assign(b, { dispatchBlocked: false });
    interruption.resolve();
    await tick();
    expect(b.sent).toHaveLength(3);
    expect(b.sent.at(-1)).toContain("manual follow-up");
  });

  it("leaves an active discussion alone when an attachment is rejected", async () => {
    const { ws, host, session: a } = makeWorkspace();
    const { session: b } = addPeer(ws, host);
    const pi = ws.addAgent("Pi", "fixture", "p", "#888", { backend: "pi" });
    onTestFinished(() => ws.dispose());
    await ws.sendMessage(
      "@A @B proposal",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      1,
    );
    finish(a, "draft A");
    finish(b, "draft B");
    await tick();
    expect(a.sent.at(-1)).toContain("Cross-review 1/1");
    await expect(
      ws.sendMessage("invalid image", pi.id, [
        { name: "missing.png", url: "/uploads/missing.png", path: "/missing.png" },
      ]),
    ).rejects.toThrow(/upload/i);
    expect(a.isRunning).toBe(true);
    expect(b.isRunning).toBe(true);
    finish(a, "review A");
    finish(b, "review B");
    await tick();
    expect(a.sent.at(-1)).toContain("Consensus / Remaining trade-offs / Recommended plan");
  });

  it("cancels running automatic turns when a new manual message arrives", async () => {
    const { ws, host, session: a } = makeWorkspace();
    const { session: b } = addPeer(ws, host);
    onTestFinished(() => ws.dispose());
    await ws.sendMessage(
      "@全体 proposal",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      2,
    );
    finish(a, "draft A");
    await tick();
    finish(b, "draft B");
    await tick();
    expect(a.sent.at(-1)).toContain("Cross-review 1/2");
    await ws.sendMessage("@A new manual request");
    expect(a.sent.at(-1)).toContain("new manual request");
    expect(a.sent.join("\n")).not.toContain("Cross-review 2/2");
  });
});
