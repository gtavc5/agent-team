import { describe, it, expect, onTestFinished, vi } from "vitest";
import { LIVE_THINKING_MAX_CHARS } from "../../../shared/stream-events";
import { summarizeMessages } from "../../src/workspace/summary";
import { LocalHost } from "../../src/session/host";
import { FakeHost, FakeSession } from "./fakes";
import { deferred } from "./helpers/async";
import {
  createWorkspace,
  workspaceCallbacks,
  workspaceRegistry,
} from "./helpers/workspace-fixture";
import { historyMessage, userMessage } from "./helpers/history";
import { Workspace, WorkspaceCallbacks } from "../../src/workspace/workspace";
import type { SessionConfig, StreamEvent } from "../../src/session/types";
import type { Message } from "../../src/workspace/types";

const summarizeMessage = (m: Message) => summarizeMessages([m])[0];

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

describe("Workspace teardown", () => {
  it.each(["dispose", "remove"])("does not dispatch queued work during %s", async (action) => {
    const { ws, host, agent, session } = makeWorkspace();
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
      expect(ws.isIdle).toBe(true);
    }
    await tick();
    expect(session.sent).toEqual(["running"]);
    expect(host.sessions.size).toBe(0);
  });
});

it.each(["turn", "subagent"])(
  "folds out-of-order %s tool results into their exact calls",
  async (scope) => {
    const { ws, emit, session } = makeWorkspace();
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
    }
    session.isRunning = false;
    await ws.dispose();
  },
);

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

  it.each(["/model", "/fast on"])(
    "keeps backend switching available after restoring %s",
    async (prompt) => {
      const host = new LocalHost("local", "Local");
      const options = { ...workspaceCallbacks, modelOptions: () => models };
      try {
        const { ws } = createWorkspace(host, options);
        await ws.sendMessage(prompt);
        const state = ws.getState();
        await ws.dispose();
        const restored = Workspace.fromState(state, workspaceRegistry(host), options);
        expect(restored.getInfo().agents[0].canSwitchBackend).toBe(true);
        await restored.sendMessage("/model demo/model");
        expect(restored.getState().agents[0].session.config.backend).toBe("pi");
      } finally {
        await host.close();
      }
    },
  );

  it("does not infer local commands from unmarked historical reply text", () => {
    const { ws, host, agent } = makeWorkspace();
    const state = ws.getState();
    state.messages!.push(
      userMessage("user", "/fast on"),
      historyMessage("reply", "Fast mode for **A** turned **on**.", 2, {
        agentId: agent.id,
        turnId: "turn",
        events: [],
      }),
    );
    const restored = Workspace.fromState(state, workspaceRegistry(host), workspaceCallbacks);
    expect(restored.getInfo().agents[0].canSwitchBackend).toBe(false);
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

it("keeps queue rows only for agents restored after restart", () => {
  const { ws: original, agent } = makeWorkspace();
  const queued = (id: string, queuedFor: string) =>
    historyMessage(id, id, 4, { kind: "user", agentId: null, status: "queued", queuedFor });
  const ws = Workspace.fromState(
    {
      ...original.getState(),
      messages: [userMessage("u", "go", 2), queued("q1", agent.id), queued("q2", "agent-gone")],
    },
    workspaceRegistry(),
  );
  expect(ws.messages.map((m) => m.id)).toEqual(["u", "q1"]);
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
