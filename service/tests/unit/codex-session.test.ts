// @module-tag mixed-tier
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PassThrough } from "node:stream";
import { deferred } from "./helpers/async";
import { appServerConnection } from "../snap/app-server-connection";
import { codexFields, codexFrames, withId } from "./fixtures/codex-wire";
import { CodexSession } from "../../src/session/codex";
import {
  readAppServerMessages,
  type RpcMessage,
  type Transport,
} from "../../src/session/codex-rpc";
import type { StreamEvent, UiDialogRequest } from "../../src/session/types";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { makeUserMessage } from "../../src/workspace/dispatcher";
import { questionOnlyToolset } from "../../src/project/tools";

it("delivers completed commands with Unicode separators and the final turn before stdout closes", async () => {
  const frames = codexFrames("steer-late-command");
  const command = frames.find(
    (frame) => frame.method === "item/completed" && frame.params.item?.type === "commandExecution",
  );
  const turn = frames.find((frame) => frame.method === "turn/completed");
  if (command?.params.item?.type !== "commandExecution" || !turn)
    throw new Error("missing recorded command or turn");
  command.params.item.aggregatedOutput = "apricot\u2028✓\u2029\n";
  const stdout = new PassThrough();
  const received: RpcMessage[] = [];
  readAppServerMessages(stdout, (message) => received.push(message));
  const atEnd = new Promise<RpcMessage[]>((resolve) =>
    stdout.once("end", () => resolve([...received])),
  );
  const row = Buffer.from(JSON.stringify(command));
  const split = row.indexOf("\u2028") + 1;
  stdout.write(row.subarray(0, split));
  stdout.write(row.subarray(split));
  stdout.end(`\r\nbad\r${JSON.stringify(turn)}\n${JSON.stringify(turn)}`);
  expect(await atEnd).toEqual([command, turn]);
});

// An in-memory `codex app-server`: answers the session's requests from
// per-method handlers (a throw is a JSON-RPC error), and lets the test send
// notifications and requests of its own. The recorded behaviour lives in
// tests/snap/codex; these are the cases no recording shows.
class FakeServer {
  written: RpcMessage[] = [];
  connections = 0;
  private peer?: ReturnType<typeof appServerConnection>;
  private answers = new Map<number | string, (result: unknown) => void>();
  private nextId = 1000;
  // Requests of these methods are never answered.
  hold = new Set<string>();
  // Lines sent right after the answer to a method, in the same tick.
  after: Record<string, RpcMessage[]> = {};
  handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
    initialize: () => codexFields("initialize"),
    "thread/start": () => withId("thread/start", "thread", "thr_1"),
    "thread/resume": (p) => withId("thread/resume", "thread", p.threadId),
    "turn/start": () => withId("turn/start", "turn", `turn_${this.turns()}`),
    "turn/steer": (p) => ({ ...codexFields("turn/steer"), turnId: p.expectedTurnId }),
  };

  transport(): Transport {
    this.connections++;
    const peer = appServerConnection((m) => {
      this.written.push(m);
      if (m.method && m.id != null) void this.answer(m, peer.deliver);
      else if (m.id != null) this.answers.get(m.id)?.(m.error ?? m.result);
    });
    this.peer = peer;
    return peer.transport;
  }

  private async answer(m: RpcMessage, deliver: (m: RpcMessage) => void) {
    if (this.hold.has(m.method!)) return;
    const handler = this.handlers[m.method!];
    let reply: RpcMessage;
    try {
      reply = {
        id: m.id,
        result: handler ? await handler((m.params ?? {}) as Record<string, unknown>) : {},
      };
    } catch (e) {
      reply = { id: m.id, error: { code: -32600, message: (e as Error).message } };
    }
    deliver(reply);
    for (const line of this.after[m.method!] ?? []) deliver(line);
  }

  turns(): number {
    return this.written.filter((m) => m.method === "turn/start").length;
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.peer!.deliver({ method, params: { ...codexFields(method), ...params } });
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.peer!.deliver({ id, method, params });
    });
  }

  exit(reason: string): void {
    this.peer?.exit(reason);
  }

  sent(method: string): Array<Record<string, unknown>> {
    return this.written
      .filter((m) => m.method === method)
      .map((m) => (m.params ?? {}) as Record<string, unknown>);
  }

  userMessage(id: string, clientId: string | null, turnId?: string): void {
    this.item("started", { type: "userMessage", id, clientId }, turnId);
  }

  agentDelta(itemId: string, delta: string, turnId?: string): void {
    this.notify("item/agentMessage/delta", {
      threadId: "thr_1",
      ...(turnId === undefined ? {} : { turnId }),
      itemId,
      delta,
    });
  }

  command(phase: "started" | "completed", id: string, turnId?: string): void {
    this.item(phase, { type: "commandExecution", id }, turnId);
  }

  reject(method: string, message: string): void {
    this.handlers[method] = () => {
      throw new Error(message);
    };
  }

  // The notifications of a turn's start, on thread thr_1.
  startTurn(id = `turn_${this.turns()}`): void {
    this.notify("turn/started", { ...withId("turn/started", "turn", id), threadId: "thr_1" });
  }

  turnCompletedLine(status = "completed", error: unknown = null, id = "turn_1") {
    return {
      method: "turn/completed",
      params: {
        ...withId("turn/completed", "turn", id, { status, error }),
        threadId: "thr_1",
      },
    };
  }

  completeTurn(status = "completed", error: unknown = null, id = `turn_${this.turns()}`): void {
    this.notify("turn/completed", this.turnCompletedLine(status, error, id).params);
  }

  private item(
    phase: "started" | "completed",
    item: Record<string, unknown>,
    turnId = `turn_${this.turns()}`,
  ): void {
    const method = `item/${phase}`;
    const sample = codexFields(`${method}:${String(item.type)}`);
    this.notify(method, {
      ...sample,
      threadId: "thr_1",
      turnId,
      item: { ...(sample.item as Record<string, unknown>), ...item },
    });
  }
}

// Drain immediate replies and the workspace's zero-delay queue.
const flush = () => vi.advanceTimersByTimeAsync(1);

let server: FakeServer;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  server = new FakeServer();
  CodexSession.hooks = { transport: () => server.transport() };
});
afterEach(() => {
  vi.useRealTimers();
  CodexSession.hooks = null;
});

type CapturedEvent = {
  event: StreamEvent;
  runState: string;
  steered: string;
};

function capture<K extends keyof CapturedEvent>(session: CodexSession, name: K) {
  const values: CapturedEvent[K][] = [];
  session.on(name, (value: CapturedEvent[K]) => values.push(value));
  return values;
}

function makeSession() {
  const session = new CodexSession({
    cwd: "/tmp",
    backend: "codex",
    model: "gpt-6-astra",
  });
  return { session, events: capture(session, "event"), states: capture(session, "runState") };
}

async function sendAndStart(
  session: CodexSession,
  input: Parameters<CodexSession["send"]>[0],
  turnId?: string,
) {
  await session.send(input);
  server.startTurn(turnId);
}

async function sessionWithTurn(text = "hi", turnId?: string) {
  const fixture = makeSession();
  await sendAndStart(fixture.session, text, turnId);
  return fixture;
}

async function sendWorkspaceTurn(ws: Workspace, text: string) {
  await ws.sendMessage(text);
  server.startTurn();
}

function localRegistry() {
  const host = new LocalHost("local", "Local");
  const registry = new HostRegistry();
  registry.register(host);
  return registry;
}

const toolCall = (tool: string, args: unknown) =>
  server.request("item/tool/call", {
    ...codexFields("item/tool/call"),
    threadId: "thr_1",
    turnId: "turn_1",
    tool,
    arguments: args,
  });

function capacityRetryDelays(...capacityRetryDelaysMs: number[]) {
  CodexSession.hooks = { ...CodexSession.hooks, capacityRetryDelaysMs };
}

const overloaded = {
  message: "Selected model is at capacity. Please try a different model.",
  codexErrorInfo: "serverOverloaded",
  additionalDetails: null,
};

describe("codex app-server session", () => {
  it("reports a lost turn/start response after writing", async () => {
    const { session } = makeSession();
    const onBeforeWrite = vi.fn();
    server.hold.add("turn/start");
    const sending = session.send("first", { onBeforeWrite });
    const failed = expect(sending).rejects.toThrow("Connection lost");
    await flush();
    expect(server.turns()).toBe(1);
    server.exit("Connection lost");
    await failed;
    expect(onBeforeWrite).toHaveBeenCalledTimes(1);
  });

  it(
    "allows retirement when a failed turn leaves a root command open",
    { tags: ["fast"] },
    async () => {
      const { session } = await sessionWithTurn();
      // Inject a still-running command at the recorded failure boundary.
      const failure = codexFrames("interrupt").find(
        (frame) => frame.method === "turn/completed" && frame.params.turn?.status === "failed",
      )?.params.turn;
      if (!failure?.error) throw new Error("missing recorded failure");
      server.command("started", "cmd_fail");
      expect(session.deployBusy).toBe(true);
      server.completeTurn(failure.status, failure.error);
      expect(session.deployBusy).toBe(false);
      expect(session.canAutoRetire).toBe(true);
      await session.retireIdleProcess(new AbortController().signal);
      expect(session.backendLive).toBe(false);
    },
  );

  it(
    "closes a half-dead idle Codex process on deploy retirement timeout without wedging retries or sends",
    { tags: ["fast"] },
    async () => {
      const exited = deferred<void>();
      let stdinEnded = false;
      let closedCount = 0;
      CodexSession.hooks = {
        transport: () => {
          const base = server.transport();
          if (server.connections > 1) return base;
          return {
            ...base,
            exited: exited.promise,
            get stdinEnded() {
              return stdinEnded;
            },
            retireProcess: () => {
              if (stdinEnded) throw new Error("Codex retirement unavailable");
              stdinEnded = true;
              return Promise.reject(new Error("Idle backend did not retire"));
            },
            close: () => {
              closedCount++;
              base.close();
            },
          };
        },
      };
      const { session } = makeSession();
      await sendAndStart(session, "first");
      server.completeTurn();

      await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
        "Idle backend did not retire",
      );
      expect(closedCount).toBe(1);
      // Wait for the SIGTERM'd process to exit before allowing the next seal.
      expect(session.deployBusy).toBe(true);
      exited.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(session.deployBusy).toBe(false);
      expect(session.backendLive).toBe(false);

      // Next deploy seal retry succeeds cleanly instead of looping on "Codex retirement unavailable".
      await session.retireIdleProcess(new AbortController().signal);

      // Next user turn spawns a fresh app-server and resumes the thread.
      await sendAndStart(session, "second");
      expect(server.connections).toBe(2);
      expect(server.sent("thread/resume")).toEqual([
        expect.objectContaining({ threadId: "thr_1" }),
      ]);
    },
  );

  it.each(["retire", "send", "send with background command"])(
    "preserves unsolicited Codex work after a retirement timeout through the next %s",
    { tags: ["fast"] },
    async (nextAction) => {
      let stdinEnded = false;
      let closedCount = 0;
      CodexSession.hooks = {
        transport: () => {
          const base = server.transport();
          if (server.connections > 1) return base;
          return {
            ...base,
            get stdinEnded() {
              return stdinEnded;
            },
            retireProcess: () => {
              if (stdinEnded) throw new Error("Codex retirement unavailable");
              stdinEnded = true;
              server.startTurn("turn_auto");
              return Promise.reject(new Error("Idle backend did not retire"));
            },
            close: () => {
              closedCount++;
              base.close();
            },
          };
        },
      };
      const { session } = makeSession();
      const deployActivity = vi.fn();
      session.on("deploy_activity", deployActivity);
      await sendAndStart(session, "first");
      server.completeTurn();
      deployActivity.mockClear();

      await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
        "Idle backend did not retire",
      );
      expect(deployActivity).toHaveBeenCalled();
      expect(closedCount).toBe(0);
      expect(session.isRunning).toBe(true);
      expect(session.deployBusy).toBe(true);

      const background = nextAction === "send with background command";
      if (background) server.command("started", "cmd_bg", "turn_auto");
      server.completeTurn("completed", null, "turn_auto");
      expect(session.isRunning).toBe(false);
      if (background) {
        // A retryable refusal must leave the command and its process intact.
        expect(session.deployBusy).toBe(true);
        expect(closedCount).toBe(0);
        await expect(session.send("too early", {})).resolves.toEqual({
          disposition: "rejected",
          error: expect.stringContaining("background work") as string,
          retryable: true,
        });
        await expect(session.send("too early")).rejects.toThrow("background work");
        expect(closedCount).toBe(0);
        expect(session.deployBusy).toBe(true);
        expect(server.connections).toBe(1);
        server.command("completed", "cmd_bg", "turn_auto");
      }
      expect(session.deployBusy).toBe(false);

      if (nextAction === "retire") {
        await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
          "Codex retirement unavailable",
        );
        expect(closedCount).toBe(1);
        expect(session.backendLive).toBe(false);
        await session.retireIdleProcess(new AbortController().signal);
      } else {
        await sendAndStart(session, "after unsolicited");
        expect(closedCount).toBe(1);
        expect(server.connections).toBe(2);
        expect(server.sent("thread/resume")).toEqual([
          expect.objectContaining({ threadId: "thr_1" }),
        ]);
      }
    },
  );

  it(
    "steers only into a running turn, and tells which steered message the model read",
    { tags: ["fast"] },
    async () => {
      const { session } = makeSession();
      const steered = capture(session, "steered");
      expect(await session.steer("early", "m0")).toBe(false);
      await sendAndStart(session, "hi");
      expect(await session.steer("/compact", "m0")).toBe(false);
      expect(await session.steer("/compact keep", "m0")).toBe(false);
      expect(await session.steer("a", "m1")).toBe(true);
      expect(await session.steer("b", "m2")).toBe(true);
      expect(server.sent("turn/steer")[0]).toMatchObject({
        expectedTurnId: "turn_1",
        clientUserMessageId: "m1",
      });
      server.userMessage("u0", null);
      expect(steered).toEqual([]);
      // Tagged with the panel's id, in any order; untagged, in order sent.
      server.userMessage("u2", "m2");
      server.userMessage("u1", null);
      expect(steered).toEqual(["m2", "m1"]);
      server.reject("turn/steer", "no active turn to steer");
      expect(await session.steer("late", "m3")).toBe(false);
    },
  );

  it("carries on in a new turn when the model's capacity failed one, without resending the prompt", async () => {
    capacityRetryDelays(0, 0);
    const { session, events, states } = makeSession();
    const steered = capture(session, "steered");
    await sendAndStart(session, "hi");
    server.userMessage("u1", null);
    server.agentDelta("m1", "Half");
    server.completeTurn("failed", overloaded);
    expect(events.map((e) => e.kind)).toEqual(["text_delta", "retry"]);
    expect(events[1].content).toBe(`${overloaded.message} Retrying in 0s (1/2).`);
    expect(session.isRunning).toBe(true);

    await flush();
    const turns = server.sent("turn/start");
    expect(turns).toHaveLength(2);
    expect((turns[1].input as Array<{ text: string }>)[0].text).toMatch(
      /^Continue from where you left off\. The previous turn was interrupted because the selected model was at capacity\./,
    );
    server.startTurn();
    server.userMessage("u2", null);
    server.agentDelta("m2", "done");
    server.completeTurn();
    expect(events.map((e) => e.kind)).toEqual(["text_delta", "retry", "text_delta", "result"]);
    expect(events[2].content).toBe("\n\ndone");
    expect(steered).toEqual([]);
    expect(states).toEqual(["working", "idle"]);
  });

  it("subtracts nonzero reasoning tokens and guards context usage across late usage and invalid counts", async () => {
    const { session, events } = await sessionWithTurn("first", "turn_1");
    const tokenUsage = codexFrames("tools").find(
      (frame) =>
        frame.method === "thread/tokenUsage/updated" &&
        frame.params.tokenUsage?.last.reasoningOutputTokens,
    )?.params.tokenUsage;
    if (!tokenUsage) throw new Error("missing recorded reasoning usage");
    // Distinguish prior reasoning and an inconsistent billing subtotal from retained counts.
    tokenUsage.total.reasoningOutputTokens += 1;
    tokenUsage.last.totalTokens = 9999;
    const usage = { threadId: "thr_1", turnId: "turn_1", tokenUsage };
    server.notify("thread/tokenUsage/updated", usage);
    server.completeTurn("completed", null, "turn_1");
    expect(events.at(-1)?.context).toEqual({ tokens: 15_487, window: 258400, estimated: true });
    expect(await session.getContextUsage()).toMatchObject({
      totalTokens: 15_487,
      maxTokens: 258400,
    });

    await sendAndStart(session, "next", "next");
    server.notify("thread/tokenUsage/updated", usage); // Late update from the old turn.
    server.completeTurn("completed", null, "next");
    expect(events.at(-1)?.context).toBeNull();
    expect(await session.getContextUsage()).toBeNull();

    await sendAndStart(session, "invalid reasoning count", "invalid");
    server.notify("thread/tokenUsage/updated", {
      ...usage,
      turnId: "invalid",
      tokenUsage: {
        ...usage.tokenUsage,
        last: { ...usage.tokenUsage.last, reasoningOutputTokens: tokenUsage.last.outputTokens + 1 },
      },
    });
    server.completeTurn("completed", null, "invalid");
    expect(events.at(-1)?.context).toBeNull();
  });
});

describe("codex sessions through the workspace", () => {
  const noop = () => {};
  const workspaceCallbacks = { onNewMessage: noop, onStreamEvent: noop, onMessageDone: noop };
  function makeWorkspace(callbacks: Partial<WorkspaceCallbacks> = {}) {
    const ws = new Workspace("ws", "t", "p", "local", "/tmp", localRegistry(), {
      ...workspaceCallbacks,
      ...callbacks,
    });
    const agent = ws.addAgent("A", "gpt-6-astra", "🤖", "#888", { backend: "codex" });
    return { ws, agent };
  }

  it("publishes the active Codex window until a model switch takes effect", async () => {
    let live;
    const { ws } = makeWorkspace({
      onAgentUpdated: (_, agent) => {
        live = agent.context;
      },
    });
    await ws.sendMessage("first");
    server.startTurn();
    server.userMessage("u1", null);
    server.notify("thread/tokenUsage/updated", { threadId: "thr_1", turnId: "turn_1" });
    const observed = { tokens: 53_229, window: 258_400, estimated: true };
    expect.soft(live).toEqual(observed);
    await ws.sendMessage("/model gpt-6-astra[1m]");
    expect.soft(ws.getInfo(false).agents[0].context).toEqual(observed);
    await ws.sendMessage("/context");
    expect.soft(ws.messages.at(-1)?.content).toContain("**Model:** gpt-6-astra\n");
    await ws.sendMessage("follow up");
    const row = ws.messages.at(-1)!;
    expect(ws.promoteQueuedToCurrentTurn(row.id, "turn_1")).toBe(true);
    await flush();
    server.userMessage("u2", row.id, "turn_1");
    server.completeTurn();
    const switched = { ...observed, window: 872_000 };
    expect.soft(live).toEqual(switched);
    expect.soft(ws.messages.at(-1)).toMatchObject({ model: "gpt-6-astra", context: observed });
    expect
      .soft(Workspace.fromState(ws.getState(), localRegistry()).getInfo(false).agents[0].context)
      .toEqual(switched);
    await ws.sendMessage("/model gpt-6.2-sol");
    expect(live).toEqual({ ...observed, window: 500_000 });
    expect(ws.messages.find((m) => m.kind === "agent" && !m.localCommand)?.context).toEqual(
      observed,
    );
  });

  it("hands off recent history once across a lost first Codex write without changing the transcript", async () => {
    const turnInputTexts = () =>
      server.sent("turn/start").map((p) => (p.input as Array<{ text: string }>)[0].text);
    let claim: ReturnType<Workspace["getState"]> | undefined;
    const { ws, agent } = makeWorkspace({
      onSaveNow: () => {
        if (!claim && ws.messages.at(-1)?.status === "dispatching")
          claim = structuredClone(ws.getState());
      },
    });
    const prior = "旧".repeat(40_000) + "recent detail";
    ws.messages.push(makeUserMessage(prior, "done"));
    ws.agents.get(agent.id)!.codexHandoff = true;
    server.hold.add("turn/start");
    const sending = ws.sendMessage("continue");
    await flush();
    const [handoff] = turnInputTexts();
    expect(handoff).toContain("recent detail");
    expect(handoff).toContain("continue");
    expect(Buffer.byteLength(handoff)).toBeLessThan(32 * 1024);
    server.exit("Connection lost");
    await sending;
    expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
      prior,
      "continue",
    ]);
    server = new FakeServer();
    const restored = Workspace.fromState(claim!, localRegistry(), workspaceCallbacks);
    restored.settlePlainDispatchingOnRestore();
    await restored.sendMessage("next");
    expect(turnInputTexts()).toEqual(["next"]);
  });

  it.each([false, true])(
    "notifies idle after early turn completion or transport loss (lost=%s)",
    async (lost) => {
      const idle: boolean[] = [];
      const ws = makeWorkspace().ws;
      ws.on((event) => {
        if (event.type === "agent_idle") idle.push(ws.isIdle);
      });
      if (lost) server.hold.add("turn/start");
      else server.after["turn/start"] = [server.turnCompletedLine()];
      const sending = ws.sendMessage("first");
      if (lost) {
        await flush();
        expect(server.turns()).toBe(1);
        server.exit("Connection lost");
      }
      await sending;
      expect(idle).toEqual([true]);
      expect(ws.messages.find((m) => m.kind === "user")?.status).toBe(
        lost ? "outcome_unknown" : "done",
      );
      expect(ws.messages.filter((m) => m.kind === "agent")).toHaveLength(1);
    },
  );

  it.each(["new", "restored"] as const)(
    "routes Codex ask_questions dialogs with real identity for %s sessions",
    async (mode) => {
      const requested: UiDialogRequest[] = [];
      const resolved: unknown[] = [];
      let { ws, agent } = makeWorkspace();
      if (mode === "restored") {
        const saved = structuredClone(ws.getState());
        delete saved.agents[0].session.config.agentId;
        ws = Workspace.fromState(saved, localRegistry(), workspaceCallbacks);
        agent = ws.resolveAgent()!.info;
      }
      ws.on((event) => {
        if (event.type === "ui_dialog_request") requested.push(event.dialog);
        else if (event.type === "ui_dialog_resolved") resolved.push(event);
      });
      const session = ws.agents.get(agent.id)!.session;
      session.setPanelTools?.(questionOnlyToolset());
      await sendWorkspaceTurn(ws, "ask");
      const questions = [{ id: "q1", question: "Proceed?", options: [{ label: "Yes" }] }];
      const answers = [{ id: "q1", selected: ["Yes"] }];
      const call = toolCall("ask_questions", { questions });
      const [dialog] = requested;
      expect(dialog).toMatchObject({ workspaceId: ws.id, agentId: agent.id });
      expect(ws.getPendingDialogs()).toEqual([dialog]);
      const { workspaceId, agentId, processGeneration, requestId } = dialog;
      expect(
        await ws.respondToUiDialog(agentId, processGeneration, requestId, { requestId, answers }),
      ).toBe("accepted");
      const res = (await call) as { contentItems: { text: string }[] };
      expect(JSON.parse(res.contentItems[0].text)).toEqual({ status: "answered", answers });
      expect(resolved).toEqual([
        {
          type: "ui_dialog_resolved",
          reason: "answered",
          dialog: { workspaceId, agentId, processGeneration, requestId },
        },
      ]);
      const late = toolCall("ask_questions", { questions });
      const next = requested[1];
      const now = vi.spyOn(Date, "now").mockReturnValue(next.expiresAt);
      try {
        expect(
          await ws.respondToUiDialog(agentId, processGeneration, next.requestId, {
            requestId: next.requestId,
            answers,
          }),
        ).toBe("expired");
      } finally {
        now.mockRestore();
      }
      await late;
      expect(resolved[1]).toMatchObject({ reason: "timed_out" });
      expect(ws.getPendingDialogs()).toEqual([]);
      session.emit("ui_dialog_request", { ...dialog, workspaceId: "", agentId: "" });
      expect(requested.at(-1)).toEqual(dialog);
      expect(ws.getPendingDialogs()).toEqual([dialog]);
    },
  );
});

it(
  "surfaces background root commands as local_bash tasks, keeps late completions, and cleans up on close",
  { tags: ["fast"] },
  async () => {
    const { session, events, states } = makeSession();
    const taskUpdates: unknown[] = [];
    session.on("backgroundTasks", () => taskUpdates.push(session.backgroundTaskList));

    // Delay the steer tape's command completion until after a later interrupted turn.
    await sendAndStart(session, "run bg");
    server.command("started", "cmd_bg");
    server.completeTurn("completed");

    expect(events.filter((e) => e.kind === "tool_result")).toEqual([]);
    expect(session.runState).toBe("waiting");
    expect(session.deployBusy).toBe(true);
    expect(session.canAutoRetire).toBe(false);
    await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow("busy");
    expect(session.backgroundTaskList).toEqual([
      {
        id: "cmd_bg",
        type: "local_bash",
        description: "sleep 8; echo first",
        since: expect.any(Number) as number,
        cancellable: false,
      },
    ]);
    expect(taskUpdates).toHaveLength(1);
    expect(states.at(-1)).toBe("waiting");

    // A later interrupted turn clears only its own command, leaving cmd_bg alive.
    await sendAndStart(session, "interrupt next");
    server.command("started", "cmd_int");
    server.completeTurn("interrupted");
    expect(events.filter((e) => e.kind === "tool_result")).toEqual([
      { kind: "tool_result", content: "(interrupted)", toolUseId: "cmd_int", isError: true },
    ]);
    expect(session.runState).toBe("waiting");
    expect(session.backgroundTaskList.map((t) => t.id)).toEqual(["cmd_bg"]);
    expect(session.deployBusy).toBe(true);
    expect(session.canAutoRetire).toBe(false);

    server.command("completed", "cmd_bg", "turn_1");
    expect(events.at(-1)).toEqual({
      kind: "tool_result",
      content: "first\n",
      toolUseId: "cmd_bg",
      durationMs: 7851,
    });
    expect(session.backgroundTaskList).toEqual([]);
    expect(session.runState).toBe("idle");
    expect(session.deployBusy).toBe(false);
    expect(session.canAutoRetire).toBe(true);

    await session.retireIdleProcess(new AbortController().signal);
    expect(session.backendLive).toBe(false);

    // Process close clears any remaining background command and closes its tool card.
    await sendAndStart(session, "run bg 2");
    server.command("started", "cmd_bg2");
    server.completeTurn("completed");
    expect(session.backgroundTaskList.map((t) => t.id)).toEqual(["cmd_bg2"]);
    server.exit("eof");
    expect(events.at(-1)).toMatchObject({
      kind: "tool_result",
      content: "(stopped)",
      toolUseId: "cmd_bg2",
      isError: true,
    });
    expect(session.backgroundTaskList).toEqual([]);
    expect(session.runState).toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
  },
);
