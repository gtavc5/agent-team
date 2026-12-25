// @module-tag mixed-tier
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { z } from "zod";
import { Value } from "typebox/value";
import { readFileSync, writeFileSync } from "node:fs";
import { deferred } from "./helpers/async";
import { testDirectory } from "./helpers/temp-directory";
import { join } from "node:path";
import { readLifecycle } from "../../src/session/lifecycle";
import { emptyUsage } from "./fakes";
import { appServerConnection } from "../snap/app-server-connection";
import { codexFields, withId } from "./fixtures/codex-wire";
import { CODEX_COMPACT_ARGS_ERROR } from "../../src/session/handle";
import { CodexSession } from "../../src/session/codex";
import { CodexStreamProjector } from "../../src/session/codex-projection";
import type { ThreadItem, RpcMessage, Transport, UserInput } from "../../src/session/codex-rpc";
import type { StreamEvent, UiDialogRequest } from "../../src/session/types";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { summarizeHistoryPage, toWireStreamEvent, wireMessage } from "../../src/workspace/summary";
import { LIVE_TOOL_OUTPUT_MAX_CHARS } from "../../../shared/stream-events";
import { leadToolset, standaloneToolset, type PanelApi } from "../../src/project/tools";
import { normalizeEvents, withoutLiveTiming } from "../../src/workspace/stream-projection";
import type { Project } from "../../src/project/store";
import { type PanelToolset } from "../../src/session/panel-tools";
import { scheduleMessageTool } from "../../src/project/schedule-tool";
import { yaatLayout } from "../../src/storage/layout";
import { setupProjects } from "./projectHarness";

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
  failWrite = new Set<string>();
  // Lines sent right after the answer to a method, in the same tick.
  after: Record<string, RpcMessage[]> = {};
  handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
    initialize: () => codexFields("initialize"),
    "thread/start": () => withId("thread/start", "thread", "thr_1"),
    "thread/resume": (p) => withId("thread/resume", "thread", p.threadId),
    "turn/start": () => withId("turn/start", "turn", `turn_${this.turns()}`),
    "turn/steer": (p) => ({ ...codexFields("turn/steer"), turnId: p.expectedTurnId }),
    "turn/interrupt": () => codexFields("turn/interrupt"),
    "thread/compact/start": () => codexFields("thread/compact/start"),
  };

  transport(): Transport {
    this.connections++;
    const peer = appServerConnection((m) => {
      this.written.push(m);
      if (m.method && this.failWrite.has(m.method)) throw new Error("stdio write failed");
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

  // Only for protocol notifications absent from recorded snap tapes (e.g. terminalInteraction).
  notifyUnrecorded(method: string, params: Record<string, unknown>): void {
    this.peer!.deliver({ method, params });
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

  holdTurnStart(id: string): () => void {
    let answer!: () => void;
    this.handlers["turn/start"] = () =>
      new Promise((resolve) => {
        answer = () => resolve({ turn: { id, status: "inProgress", error: null } });
      });
    return () => answer();
  }

  userMessage(id: string, clientId: string | null, turnId?: string): void {
    this.item("started", userMessage(id, clientId), "thr_1", turnId);
  }

  warning(message: string): void {
    this.notify("warning", { threadId: "thr_1", message });
  }

  retryError(error: unknown): void {
    this.notify("error", { threadId: "thr_1", turnId: "turn_1", willRetry: true, error });
  }

  agentDelta(itemId: string, delta: string, turnId?: string): void {
    this.notify("item/agentMessage/delta", {
      threadId: "thr_1",
      ...(turnId === undefined ? {} : { turnId }),
      itemId,
      delta,
    });
  }

  commandStarted(id: string, command: string): void {
    this.item("started", { type: "commandExecution", id, command, commandActions: [] });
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
        ...codexFields("turn/completed"),
        ...withId("turn/completed", "turn", id, { status, error }),
        threadId: "thr_1",
      },
    };
  }

  completeTurn(status = "completed", error: unknown = null, id = `turn_${this.turns()}`): void {
    this.notify("turn/completed", this.turnCompletedLine(status, error, id).params);
  }

  item(
    phase: "started" | "completed",
    item: Record<string, unknown>,
    threadId = "thr_1",
    turnId = "t",
  ): void {
    const method = `item/${phase}`;
    const sample = codexFields(`${method}:${String(item.type)}`);
    this.notify(method, {
      ...sample,
      threadId,
      turnId,
      item: { ...(sample.item as Record<string, unknown>), ...item },
    });
  }
}

function userMessage(id: string, clientId: string | null) {
  return { type: "userMessage", id, clientId, content: [] };
}

const textInput = (text: string) => ({ type: "text" as const, text, text_elements: [] });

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
  vi.unstubAllEnvs();
  CodexSession.hooks = null;
});

type CapturedEvent = {
  event: StreamEvent;
  runState: string;
  steered: string;
  unread: string[];
  steer_turn_changed: string | null;
  steer_outcome_unknown: string;
};

function capture<K extends keyof CapturedEvent>(session: CodexSession, name: K) {
  const values: CapturedEvent[K][] = [];
  session.on(name, (value: CapturedEvent[K]) => values.push(value));
  return values;
}

function restoreSeedThread(sessionId: string) {
  const session = CodexSession.fromState({
    sessionId,
    config: { cwd: "/tmp", backend: "codex", model: "gpt-6-astra" },
    usage: { ...emptyUsage },
  });
  return { session, events: capture(session, "event") };
}

function makeSession(config: Partial<ConstructorParameters<typeof CodexSession>[0]> = {}) {
  const session = new CodexSession({
    cwd: "/tmp",
    backend: "codex",
    model: "gpt-6-astra",
    ...config,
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
  return { host, registry };
}

const toolCall = (tool: string, args: unknown, extra: Record<string, unknown> = {}) =>
  server.request("item/tool/call", {
    ...codexFields("item/tool/call"),
    threadId: "thr_1",
    turnId: "turn_1",
    tool,
    arguments: args,
    ...extra,
  });

const turnInputTexts = () =>
  server.sent("turn/start").map((p) => (p.input as Array<{ text: string }>)[0].text);

function capacityRetryDelays(...capacityRetryDelaysMs: number[]) {
  CodexSession.hooks = { ...CodexSession.hooks, capacityRetryDelaysMs };
}

const overloaded = {
  message: "Selected model is at capacity. Please try a different model.",
  codexErrorInfo: "serverOverloaded",
  additionalDetails: null,
};

const usageLimit = {
  message: "You've hit your usage limit.",
  codexErrorInfo: "usageLimitExceeded",
  additionalDetails: null,
};

const echoTools = (handler: (args: Record<string, unknown>) => Promise<string>): PanelToolset => ({
  instructions: "You are a session of the project.",
  tools: [
    {
      tier: "core" as const,
      access: "write" as const,
      name: "echo",
      description: "Echo the text.",
      shape: { text: z.string() },
      handler,
    },
  ],
});

describe("CodexSession automatic recovery continuation", () => {
  type RecordedUserItem = {
    type: "userMessage";
    id: string;
    clientId: string;
    content: UserInput[];
  };
  type RecordedHistoryReply = { result: { data: Array<{ items: RecordedUserItem[] }> } };
  const [firstPage, emptyPage] = readFileSync(
    join(__dirname, "fixtures/codex-recovery-history.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => (JSON.parse(line) as RecordedHistoryReply).result);
  const userItem = firstPage.data[0].items[0];
  const text = userItem.content[0].text;
  const networkFailure = {
    message: "Provider disconnected",
    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
    additionalDetails: null,
  };
  const batch = (id = userItem.clientId, supersedes: string[] = [], delta?: string) => ({
    inputId: id,
    reportId: id,
    trigger: "system" as const,
    text,
    recovery: { outageId: "outage", supersedes, delta },
  });
  const next = (delta = "") => batch("retry-2", [userItem.clientId], delta);

  async function startFailedBatch(session: CodexSession) {
    await sendAndStart(session, batch());
    server.item("started", userItem, "thr_1", "turn_1");
    server.item("completed", userItem, "thr_1", "turn_1");
  }

  it(
    "reuses retained input for successive exact failed batches, without a second user item",
    { tags: ["fast"] },
    async () => {
      const { session } = makeSession();
      await startFailedBatch(session);
      expect(server.sent("turn/start")[0]).toMatchObject({
        input: userItem.content,
        clientUserMessageId: userItem.clientId,
      });
      server.completeTurn("failed", networkFailure);
      server.handlers["thread/turns/list"] = () => firstPage;
      const onBeforeWrite = vi.fn();
      await expect(session.send(next(), { onBeforeWrite })).resolves.toBeUndefined();
      expect(onBeforeWrite).toHaveBeenCalledOnce();
      expect(server.sent("turn/start")[1]).toMatchObject({ threadId: "thr_1", input: [] });
      expect(server.sent("turn/start")[1]).not.toHaveProperty("clientUserMessageId");
      server.startTurn();
      server.completeTurn("failed", networkFailure);
      server.handlers["thread/turns/list"] = () => emptyPage;
      await session.send(batch("retry-3", [userItem.clientId, "retry-2"], ""));
      expect(server.sent("turn/start")[2]).toMatchObject({ threadId: "thr_1", input: [] });
      expect(server.sent("thread/turns/list")).toEqual(
        Array(2).fill({
          threadId: "thr_1",
          limit: 1,
          itemsView: "full",
        }),
      );
      expect(server.sent("thread/rollback")).toEqual([]);
      expect(server.sent("thread/fork")).toEqual([]);
    },
  );

  it("resumes after a service restart and adds only the new report notices", async () => {
    const { session } = makeSession();
    await startFailedBatch(session);
    expect(session.getState()).not.toHaveProperty("codexRecoveryProof");
    server.completeTurn("failed", networkFailure);
    const saved = structuredClone(session.getState());
    expect(JSON.stringify(saved)).not.toContain(text);
    await session.dispose();
    const restored = CodexSession.fromState(saved);
    server.handlers["thread/turns/list"] = () => firstPage;
    const delta = "A new report must not be dropped.";
    const retry = next(delta);
    retry.text += `\n${delta}`;
    await restored.send(retry, {
      onBeforeWrite: () => expect(restored.getState()).not.toHaveProperty("codexRecoveryProof"),
    });
    expect(server.sent("thread/resume")).toEqual([expect.objectContaining({ threadId: "thr_1" })]);
    const newItem = {
      ...userItem,
      id: "delta-item",
      clientId: retry.inputId,
      content: [textInput(delta)],
    };
    expect(server.sent("turn/start")[1]).toMatchObject({
      threadId: "thr_1",
      clientUserMessageId: retry.inputId,
      input: newItem.content,
    });
    server.startTurn();
    server.item("completed", newItem, "thr_1", "turn_2");
    server.completeTurn("failed", networkFailure);
    server.handlers["thread/turns/list"] = () => ({
      ...emptyPage,
      data: [{ ...emptyPage.data[0], items: [newItem] }],
    });
    await restored.send(batch("retry-3", [userItem.clientId, retry.inputId], ""));
    expect(server.sent("turn/start")[2]).toMatchObject({ input: [] });
  });

  it("does not create a thread when the saved recovery thread is gone", async () => {
    const { session } = makeSession();
    await startFailedBatch(session);
    server.completeTurn("failed", networkFailure);
    await session.dispose();
    const restored = CodexSession.fromState(session.getState());
    server.reject("thread/resume", "no rollout found for thread id thr_1");
    const onBeforeWrite = vi.fn();
    await expect(restored.send(next(), { onBeforeWrite })).resolves.toMatchObject({
      disposition: "rejected",
    });
    expect(server.sent("thread/start")).toHaveLength(1);
    expect(server.turns()).toBe(1);
    expect(onBeforeWrite).not.toHaveBeenCalled();
    expect(restored.getState()).not.toHaveProperty("codexRecoveryProof");
  });

  it("rejects a matching history reply if live thread activity invalidated its proof", async () => {
    const { session } = makeSession();
    await startFailedBatch(session);
    server.completeTurn("failed", networkFailure);
    expect(session.getState()).toHaveProperty("codexRecoveryProof");
    const history = deferred<typeof firstPage>();
    server.handlers["thread/turns/list"] = () => history.promise;
    const onBeforeWrite = vi.fn();
    const sending = session.send(next(), { onBeforeWrite });
    await vi.waitFor(() => expect(server.sent("thread/turns/list")).toHaveLength(1));
    server.notify("thread/status/changed", { threadId: "thr_1" });
    expect(session.getState()).not.toHaveProperty("codexRecoveryProof");
    history.resolve(firstPage);
    await expect(sending).resolves.toMatchObject({ disposition: "rejected" });
    expect(onBeforeWrite).not.toHaveBeenCalled();
    expect(server.turns()).toBe(1);
    expect(session.isRunning).toBe(false);
  });

  it("does not preserve recovery proof across a lost turn/start response", async () => {
    const { session } = makeSession();
    await startFailedBatch(session);
    server.completeTurn("failed", networkFailure);
    server.handlers["thread/turns/list"] = () => firstPage;
    server.hold.add("turn/start");
    const onBeforeWrite = vi.fn();
    const sending = expect(session.send(next(), { onBeforeWrite })).rejects.toThrow(
      "connection lost",
    );
    await vi.waitFor(() => expect(server.turns()).toBe(2));
    server.startTurn();
    server.exit("connection lost");
    await sending;
    expect(onBeforeWrite).toHaveBeenCalledOnce();
    expect(session.getState()).not.toHaveProperty("codexRecoveryProof");
  });

  it.each([
    "missing delta",
    "closed",
    "wrong tail",
    "read error",
    "generic error",
    "output",
    "tool",
  ])("does not claim or replay automatic recovery with %s evidence", async (scenario) => {
    const { session } = makeSession();
    await startFailedBatch(session);
    if (scenario === "output") {
      server.agentDelta("out", "partial output", "turn_1");
    }
    if (scenario === "tool") {
      server.item("started", { type: "commandExecution", id: "tool" }, "thr_1", "turn_1");
    }
    if (scenario === "generic error") {
      server.retryError(networkFailure);
    }
    if (scenario === "closed") server.exit("connection lost");
    else
      server.completeTurn(
        "failed",
        scenario === "generic error"
          ? { ...networkFailure, codexErrorInfo: "other" }
          : networkFailure,
      );
    server.handlers["thread/turns/list"] = () => {
      if (scenario === "read error") throw new Error("Cannot read turns");
      return scenario === "wrong tail" ? emptyPage : firstPage;
    };
    const onBeforeWrite = vi.fn();
    const retry = scenario === "missing delta" ? batch("retry-2", [userItem.clientId]) : next();
    await expect(session.send(retry, { onBeforeWrite })).resolves.toMatchObject({
      disposition: "rejected",
      error: expect.stringContaining("cannot safely continue") as string,
    });
    expect(onBeforeWrite).not.toHaveBeenCalled();
    expect(server.turns()).toBe(1);
    expect(session.isRunning).toBe(false);
  });

  it("forwards a paired manual turn as new notices and human text, without gating on automatic proof", async () => {
    const { session } = makeSession();
    await startFailedBatch(session);
    server.completeTurn("failed", networkFailure);
    const pair = {
      ...next("A new report"),
      panelContext: "A new report",
      inputId: "user-command",
      trigger: "user" as const,
      text: "Do this next",
    };
    await session.send(pair);
    expect(server.sent("turn/start")[1].input).toEqual([
      textInput(pair.panelContext),
      textInput(pair.text),
    ]);
    expect(server.sent("thread/turns/list")).toEqual([]);
  });
});

describe("codex app-server session", () => {
  it.each([{ expected: "0" }, { inherited: "1", expected: "1" }, { inherited: "", expected: "" }])(
    "passes the Git prompt setting to the app-server: %j",
    async (test) => {
      vi.stubEnv("GIT_TERMINAL_PROMPT", test.inherited);
      const transport = vi.fn((_session: CodexSession, _env: NodeJS.ProcessEnv) =>
        server.transport(),
      );
      CodexSession.hooks = { transport };
      const { session } = makeSession();
      await session.send("first");
      expect(transport.mock.calls[0][1].GIT_TERMINAL_PROMPT).toBe(test.expected);
      expect(process.env.GIT_TERMINAL_PROMPT).toBe(test.inherited);
    },
  );

  it.each([false, true])(
    "distinguishes RPC rejection from a lost turn/start response (lost=%s)",
    async (lost) => {
      const { session } = makeSession();
      const onBeforeWrite = vi.fn();
      if (lost) server.hold.add("turn/start");
      else server.reject("turn/start", "Request rejected");
      const sending = session.send("first", { onBeforeWrite });
      if (lost) {
        const failed = expect(sending).rejects.toThrow("Connection lost");
        await flush();
        expect(server.turns()).toBe(1);
        server.exit("Connection lost");
        await failed;
      } else {
        await expect(sending).resolves.toMatchObject({
          disposition: "rejected",
          error: "Request rejected",
        });
      }
      expect(onBeforeWrite).toHaveBeenCalledTimes(1);
    },
  );
  it("disables idle retirement and reloads the timeout from the original idle time", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { session } = makeSession({ idleRetireSeconds: 0 });
    await sendAndStart(session, "first");
    server.completeTurn();
    await vi.advanceTimersByTimeAsync(601_000);
    expect(session.backendLive).toBe(true);
    session.setIdleRetireSeconds(602);
    await vi.advanceTimersByTimeAsync(999);
    expect(session.backendLive).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.backendLive).toBe(false);
    await session.send("next");
    expect(server.connections).toBe(2);
    expect(server.sent("thread/resume")).toMatchObject([{ threadId: "thr_1" }]);
  });

  it("resets idle recycling on activity, waits through a busy turn, and resumes quietly", async () => {
    const { session, events } = makeSession();
    CodexSession.hooks!.idleTimeoutMs = 40;
    await sendAndStart(session, "first");
    await vi.advanceTimersByTimeAsync(80);
    server.completeTurn();
    await vi.advanceTimersByTimeAsync(30);
    await sendAndStart(session, "second");
    await vi.advanceTimersByTimeAsync(80);
    expect(server.connections).toBe(1);
    server.completeTurn();
    await vi.advanceTimersByTimeAsync(40);
    await session.send("third");
    expect(server.sent("thread/resume")).toEqual([expect.objectContaining({ threadId: "thr_1" })]);
    expect(events.filter((e) => e.kind === "error")).toEqual([]);
    server.startTurn();
    server.completeTurn();
    await session.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("settles a trailing autonomous turn if the retiring app-server exits mid-turn", async () => {
    CodexSession.hooks = {
      idleTimeoutMs: 40,
      transport: () => {
        const transport = server.transport();
        const retire = transport.retireProcess!.bind(transport);
        transport.retireProcess = () => {
          server.startTurn("autonomous");
          return retire();
        };
        return transport;
      },
    };
    const { session, events } = makeSession();
    await sendAndStart(session, "first");
    server.completeTurn();
    await vi.advanceTimersByTimeAsync(40);
    expect(session.isRunning).toBe(false);
    expect(events.at(-1)?.kind).toBe("error");
    await session.send("next");
    expect(server.connections).toBe(2);
  });
  it("retires the idle process and resumes its thread on the next turn", async () => {
    const { session } = makeSession();
    await session.send("first");
    await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow("busy");
    server.startTurn();
    server.completeTurn();
    expect(session.deployBusy).toBe(false);
    await session.retireIdleProcess(new AbortController().signal);
    await session.send("second");
    expect(server.connections).toBe(2);
    expect(server.sent("thread/resume")).toEqual([expect.objectContaining({ threadId: "thr_1" })]);
  });

  it(
    "clears interrupted and failed command executions from deployBusy while keeping normal background commands",
    { tags: ["fast"] },
    async () => {
      const { session } = makeSession();
      await sendAndStart(session, "interrupt me");
      server.commandStarted("cmd_int", "sleep 30");
      expect(session.deployBusy).toBe(true);
      server.completeTurn("interrupted");
      expect(session.deployBusy).toBe(false);
      expect(session.canAutoRetire).toBe(true);
      await session.retireIdleProcess(new AbortController().signal);
      expect(session.backendLive).toBe(false);

      await sendAndStart(session, "fail me");
      server.commandStarted("cmd_fail", "sleep 30");
      server.completeTurn("failed", {
        message: "upstream failed",
        codexErrorInfo: null,
        additionalDetails: null,
      });
      expect(session.deployBusy).toBe(false);
      expect(session.canAutoRetire).toBe(true);
      await session.retireIdleProcess(new AbortController().signal);
      expect(session.backendLive).toBe(false);

      // A background command that outlives a normal completed turn stays busy until item/completed,
      // even if a later turn is interrupted with its own command.
      await sendAndStart(session, "start background");
      server.commandStarted("cmd_bg", "tail -f app.log");
      server.completeTurn("completed");
      expect(session.deployBusy).toBe(true);
      expect(session.canAutoRetire).toBe(false);
      await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow("busy");

      await sendAndStart(session, "interrupt second");
      server.commandStarted("cmd_int2", "sleep 30");
      server.completeTurn("interrupted");
      expect(session.deployBusy).toBe(true);
      expect(session.canAutoRetire).toBe(false);

      server.item("completed", {
        type: "commandExecution",
        id: "cmd_bg",
        command: "tail -f app.log",
        commandActions: [],
        status: "completed",
        aggregatedOutput: "",
        exitCode: 0,
        durationMs: 1200,
      });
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

  it(
    "preserves unsolicited Codex work during a timed-out deploy retirement and recovers once idle",
    { tags: ["fast"] },
    async () => {
      for (const nextAction of ["retire", "send"] as const) {
        server = new FakeServer();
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

        server.completeTurn("completed", null, "turn_auto");
        expect(session.isRunning).toBe(false);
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
      }
    },
  );

  it(
    "does not kill an active background command on an ended-stdin Codex process when a new send arrives",
    { tags: ["fast"] },
    async () => {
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
      await sendAndStart(session, "first");
      server.completeTurn();

      await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
        "Idle backend did not retire",
      );
      server.commandStarted("cmd_bg", "tail -f app.log");
      server.completeTurn("completed", null, "turn_auto");
      expect(session.isRunning).toBe(false);
      expect(session.deployBusy).toBe(true);
      expect(closedCount).toBe(0);

      // Sending while the background command is still active on the ended-stdin process must
      // reject retryably without closing the process or dropping command tracking.
      await expect(session.send("too early", {})).resolves.toEqual({
        disposition: "rejected",
        error: expect.stringContaining("background work") as string,
        retryable: true,
      });
      await expect(session.send("too early")).rejects.toThrow("background work");
      expect(closedCount).toBe(0);
      expect(session.deployBusy).toBe(true);
      expect(server.connections).toBe(1);

      // Once the background command completes, the next send cleanly replaces the ended-stdin process.
      server.item("completed", {
        type: "commandExecution",
        id: "cmd_bg",
        command: "tail -f app.log",
        commandActions: [],
        status: "completed",
        aggregatedOutput: "",
        exitCode: 0,
        durationMs: 500,
      });
      expect(session.deployBusy).toBe(false);
      await sendAndStart(session, "after background");
      expect(closedCount).toBe(1);
      expect(server.connections).toBe(2);
      expect(server.sent("thread/resume")).toEqual([
        expect.objectContaining({ threadId: "thr_1" }),
      ]);
    },
  );
  it("reads project-local instructions on thread start and each thread resume", async () => {
    const h = setupProjects();
    const { project, lead } = h.create("project");
    const { session } = makeSession({ cwd: h.root });
    session.setPanelTools(h.manager.toolsFor(lead));
    const file = join(yaatLayout(h.base).projectDir(project.id), "AGENTS.md");
    writeFileSync(file, "First private directive");
    await sendAndStart(session, "first");
    expect(server.sent("thread/start")[0].developerInstructions).toEqual(
      expect.stringContaining("First private directive"),
    );
    server.completeTurn();
    await session.retireIdleProcess(new AbortController().signal);
    writeFileSync(file, "Updated private directive");
    await session.send("second");
    const [params] = server.sent("thread/resume");
    expect(params.developerInstructions).toEqual(
      expect.stringContaining("Updated private directive"),
    );
    expect(params.developerInstructions).not.toContain("First private directive");
  });
  it("forwards validated arguments only for known panel tools on the owning thread", async () => {
    const { session } = makeSession();
    const handler = vi.fn((args: Record<string, unknown>) => Promise.resolve(String(args.text)));
    session.setPanelTools(echoTools(handler));
    await session.send("hi");
    const call = (args: unknown, extra: Record<string, unknown> = {}) =>
      toolCall("echo", args, extra);
    expect(await call({ text: 3 })).toMatchObject({
      success: false,
      contentItems: [{ text: expect.stringContaining("text") as string }],
    });
    expect(await call({ text: "hi" }, { tool: "start_session" })).toMatchObject({ success: false });
    // A subagent's thread has none of them.
    expect(await call({ text: "hi" }, { threadId: "thr_sub" })).toMatchObject({ success: false });
    expect(handler).not.toHaveBeenCalled();
    expect(await call({ text: "ok" })).toEqual({
      contentItems: [{ type: "inputText", text: "ok" }],
      success: true,
    });
    expect(handler.mock.calls.map(([args]) => args)).toEqual([{ text: "ok" }]);
  });

  it("defers only the history query inside the panel namespace", async () => {
    const { session } = makeSession();
    const set = standaloneToolset();
    set.tools.push({ ...set.tools[0], name: "query_history", tier: "deferred", access: "read" });
    session.setPanelTools(set);
    await sendAndStart(session, "query");
    const [namespace] = server.sent("thread/start")[0].dynamicTools as {
      tools: { name: string; deferLoading?: boolean }[];
    }[];
    expect(namespace.tools.map((t) => [t.name, t.deferLoading])).toEqual([
      ["ask_questions", undefined],
      ["query_history", true],
    ]);
  });

  it("registers the opt-in schedule tool and rejects extra scope in Codex calls", async () => {
    const { session } = makeSession();
    const invoke = vi.fn(() => "No scheduled messages.");
    const set = standaloneToolset();
    set.tools.push(scheduleMessageTool(invoke));
    session.setPanelTools(set);
    await sendAndStart(session, "list schedules");
    expect(server.sent("thread/start")[0].dynamicTools).toMatchObject([
      { name: "panel", tools: [{ name: "ask_questions" }, { name: "schedule_message" }] },
    ]);
    const call = (args: object) => toolCall("schedule_message", args);
    expect(await call({ action: "cancel", id: "one", workspaceId: "elsewhere" })).toMatchObject({
      success: false,
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(await call({ action: "list", text: null, runAt: null, id: null })).toEqual({
      contentItems: [{ type: "inputText", text: "No scheduled messages." }],
      success: true,
    });
    expect(invoke).toHaveBeenCalledWith("list", {});

    const events: StreamEvent[] = [];
    session.on("event", (ev: StreamEvent) => events.push(ev));
    const future = Date.now() + 3_600_000;
    server.notify("item/started", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: {
        id: "sched-1",
        type: "dynamicToolCall",
        namespace: "panel",
        tool: "schedule_message",
        arguments: { action: "create", text: "Follow up on CI", runAt: future },
      },
    });
    await flush();
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool_use",
        toolName: "mcp__panel__schedule_message",
        content: "**schedule_message** Schedule message\n\n> Follow up on CI",
        toolInput: { tool: "schedule_message", scheduleAction: "create", runAt: future },
      }),
    );
  });

  it("declares, dispatches and displays nested nullable panel fields on Codex", async () => {
    const { session } = makeSession();
    const writeIssues = vi.fn(() => Promise.resolve("saved"));
    const api = { writeIssues } as unknown as PanelApi;
    session.setPanelTools(
      leadToolset(api, { id: "p", name: "P", root: "/repo" } as Project, "n", []),
    );
    await sendAndStart(session, "manage issues");
    const [namespace] = server.sent("thread/start")[0].dynamicTools as {
      tools: { name: string; inputSchema: Record<string, unknown> }[];
    }[];
    const schema = (name: string) => namespace.tools.find((t) => t.name === name)!.inputSchema;
    const question = {
      id: "q",
      question: "Continue?",
      options: [{ label: "Yes", description: null }],
    };
    const accepts = (q: object) => Value.Check(schema("ask_questions"), { questions: [q] });
    expect(accepts(question)).toBe(true);
    expect(accepts({ ...question, extra: null })).toBe(false);
    expect(accepts({ ...question, options: [{ label: "Yes", extra: null }] })).toBe(false);

    const issue = { module: "m", text: "bug" };
    const args = { issues: [{ ...issue, group: null, issue_state: null }] };
    expect(Value.Check(schema("write_issues"), args)).toBe(true);
    expect(await toolCall("write_issues", args)).toMatchObject({ success: true });
    expect(writeIssues).toHaveBeenCalledWith("p", [issue], undefined);
    expect(await toolCall("write_issues", { ...args, extra: null })).toMatchObject({
      success: false,
    });

    const events: StreamEvent[] = [];
    session.on("event", (ev: StreamEvent) => events.push(ev));
    for (const [id, input] of [
      ["padded", args],
      ["sparse", { issues: [issue] }],
    ]) {
      server.notify("item/started", {
        threadId: "thr_1",
        turnId: "turn_1",
        item: {
          id,
          type: "dynamicToolCall",
          namespace: "panel",
          tool: "write_issues",
          arguments: input,
        },
      });
    }
    await flush();
    const uses = events.filter((e) => e.kind === "tool_use");
    expect(uses).toHaveLength(2);
    expect(uses[0].content).toBe(uses[1].content);
    expect(uses[0].content).toContain("bug");
  });

  it.each(["thread/start", "thread/resume"])(
    "sends question guidance on %s and registers the tool only for new threads",
    async (method) => {
      const { session } = makeSession();
      if (method === "thread/resume") session.sessionId = "thr_1";
      const set = standaloneToolset("Icelandic");
      session.setPanelTools(set);
      await session.send("hi");
      const [params] = server.sent(method);
      expect(params.config).toMatchObject({ "features.apps": false, "features.sleep_tool": false });
      expect(params.developerInstructions).toContain(set.instructions);
      if (method === "thread/start")
        expect(params.dynamicTools).toMatchObject([{ tools: [{ name: "ask_questions" }] }]);
      else expect(params).not.toHaveProperty("dynamicTools");
    },
  );

  it.each(["submit", "cancel", "timeout", "late", "stop"])(
    "resolves a blocking panel question exactly once on %s",
    async (outcome) => {
      const { session } = makeSession({ workspaceId: "w", agentId: "a" });
      session.setPanelTools(standaloneToolset());
      CodexSession.hooks!.idleTimeoutMs = 40;
      await sendAndStart(session, "ask");
      const resolved = vi.fn();
      session.on("ui_dialog_resolved", resolved);
      const questions = [
        { id: "one", question: "Choose", options: [{ label: "A" }] },
        {
          id: "two",
          question: "Select",
          multiSelect: true,
          isOther: true,
          options: [{ label: "B" }, { label: "C" }],
        },
      ];
      const answers = [
        { id: "one", selected: ["A"] },
        { id: "two", selected: ["B", "C"], other: "another" },
      ];
      if (outcome === "timeout") vi.useFakeTimers();
      const result = toolCall("ask_questions", { questions });
      const [dialog] = session.pendingUiDialogs;
      expect(dialog.timeoutMs).toBe(300_000);
      const reply = (values: object) =>
        session.respondToUiDialog(dialog.requestId, { requestId: dialog.requestId, ...values });
      expect(await reply({ answers: [] })).toBe("invalid");
      await vi.advanceTimersByTimeAsync(80);
      expect(session.pendingUiDialogs).toHaveLength(1);
      if (outcome === "stop") {
        server.reject("turn/interrupt", "temporarily refused");
        await session.interrupt();
        expect(session.isRunning).toBe(true);
        expect(session.pendingUiDialogs).toEqual([dialog]);
        server.handlers["turn/interrupt"] = () => codexFields("turn/interrupt");
        const stopping = session.interrupt();
        expect(await reply({ answers })).toBe("not_found");
        await stopping;
        server.completeTurn("interrupted");
      } else if (outcome === "cancel") expect(await reply({ cancelled: true })).toBe("accepted");
      else if (outcome === "timeout") await vi.advanceTimersByTimeAsync(dialog.timeoutMs);
      else if (outcome === "late") {
        const now = vi.spyOn(Date, "now").mockReturnValue(dialog.expiresAt);
        try {
          expect(await reply({ answers })).toBe("accepted");
        } finally {
          now.mockRestore();
        }
      } else expect(await reply({ answers })).toBe("accepted");
      expect(await reply({ answers })).toBe("not_found");
      expect(await reply({ cancelled: true })).toBe("not_found");
      const response = (await result) as { contentItems: { text: string }[] };
      const status = {
        submit: "answered",
        cancel: "cancelled",
        timeout: "timed_out",
        late: "timed_out",
        stop: "stopped",
      }[outcome];
      expect(JSON.parse(response.contentItems[0].text)).toEqual(
        outcome === "submit" ? { status, answers } : { status, message: "No answer obtained." },
      );
      expect(resolved).toHaveBeenCalledTimes(1);
      expect(session.pendingUiDialogs).toEqual([]);
      expect(session.isRunning).toBe(outcome !== "stop");
      session.abort();
    },
  );

  it("rebinds a moved rollout on resume and clears it on context reset", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const rel = `sessions/2026/11/02/rollout-2026-11-02T20-29-01-${id}.jsonl`;
    const moved = rel.replace("20-29-01", "20-29-02");
    const home = testDirectory("codex-binding-");
    vi.stubEnv("CODEX_HOME", home);
    try {
      const restored = CodexSession.fromState({
        sessionId: id,
        codexRollout: rel,
        config: { cwd: "/tmp", backend: "codex", model: "gpt-6-astra" },
        usage: { ...emptyUsage },
      });
      server.handlers["thread/resume"] = () => ({ thread: { id, path: join(home, moved) } });
      await restored.send("resume");
      expect(restored.getState().codexRollout).toBe(moved);
      restored.resetContext();
      expect(restored.getState().codexRollout).toBeUndefined();
      await restored.dispose();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("starts a fresh thread, saying so, when the stored one is gone", async () => {
    server.handlers["thread/resume"] = (p) => {
      throw new Error(`no rollout found for thread id ${String(p.threadId)}`);
    };
    server.handlers["thread/start"] = () => ({ thread: { id: "thr_new" } });
    const { session, events } = restoreSeedThread("thr_gone");
    await session.send("hi");
    expect(session.sessionId).toBe("thr_new");
    expect(events[0]).toMatchObject({ kind: "notice", level: "warning" });
    expect(events[0].content).toContain("fresh thread");
    expect(session.isRunning).toBe(true);
  });

  it("keeps the thread when the resume fails for another reason", async () => {
    server.reject("thread/resume", "permission denied");
    const { session, events } = restoreSeedThread("thr_kept");
    await session.send("hi");
    expect(session.sessionId).toBe("thr_kept");
    expect(events).toEqual([{ kind: "error", content: "[Codex error] permission denied" }]);
    expect(session.isRunning).toBe(false);
  });

  it(
    "ends a turn its app-server died in, and resumes in a new one next time",
    { tags: ["fast"] },
    async () => {
      const { session, events } = await sessionWithTurn("one");
      server.commandStarted("c1", "sleep 9");
      server.exit("codex app-server exited (9)");
      expect(session.isRunning).toBe(false);
      expect(events.map((e) => [e.kind, e.content])).toEqual([
        ["tool_use", "**Bash**\n```bash\nsleep 9\n```"],
        ["tool_result", "(stopped)"],
        ["error", "[Codex error] codex app-server exited (9)"],
      ]);
      await session.send("two");
      expect(server.connections).toBe(2);
      expect(server.sent("thread/resume")).toHaveLength(1);
    },
  );

  it(
    "interrupts a turn stopped before turn/start answered, once codex started it",
    { tags: ["fast"] },
    async () => {
      const answer = server.holdTurnStart("turn_9");
      const { session } = makeSession();
      const sending = session.send("hi");
      await flush();
      expect(await session.interrupt()).toBe(true);
      expect(session.interruptPending).toBe(true);
      expect(server.sent("turn/interrupt")).toEqual([]);
      answer();
      await sending;
      expect(server.sent("turn/interrupt")).toEqual([]);
      server.startTurn("turn_9");
      await flush();
      expect(server.sent("turn/interrupt")).toEqual([{ threadId: "thr_1", turnId: "turn_9" }]);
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

  it.each([
    {
      message: "Provider interrupted",
      info: { responseStreamDisconnected: { httpStatusCode: null } },
      expected: true,
    },
    { message: "OAuth /token failed: socket hang up", info: null, expected: true },
    { message: "OAuth /token failed: HTTP 403: socket hang up", info: null, expected: undefined },
    { message: "503 Service Unavailable", info: null, expected: undefined },
  ])(
    "classifies transport on the Codex terminal error: %j",
    async ({ message, info, expected }) => {
      const { events } = await sessionWithTurn();
      server.completeTurn("failed", { message, codexErrorInfo: info, additionalDetails: null });
      const terminal = events.at(-1);
      expect(terminal?.kind).toBe("error");
      expect(terminal?.networkFailure).toBe(expected);
    },
  );

  it("shows a retried error as a retry and a usage limit by its spent window", async () => {
    const { session, events } = makeSession();
    const limits: unknown[] = [];
    session.on("rateLimit", (l: unknown) => limits.push(l));
    const quota: unknown[] = [];
    const sparse: unknown[] = [];
    session.on("quota", (q: unknown, delta: unknown) => {
      quota.push(q);
      sparse.push(delta);
    });
    await sendAndStart(session, "hi");
    server.retryError({ message: "stream disconnected" });
    const primary = { usedPercent: 40, windowDurationMins: 300, resetsAt: 100 };
    const secondary = { usedPercent: 100, windowDurationMins: 10080, resetsAt: 900 };
    server.notify("account/rateLimits/updated", {
      rateLimits: { limitId: "codex", primary: { ...primary }, secondary: null, planType: "pro" },
    });
    // Sparse: the primary window stands.
    const delta = { limitId: "codex", primary: null, secondary, planType: null };
    server.notify("account/rateLimits/updated", { rateLimits: structuredClone(delta) });
    server.completeTurn("failed", usageLimit);
    expect(events.map((e) => e.kind)).toEqual(["retry", "error"]);
    expect(events[1].content).toMatch(/^Usage limit reached \(seven-day\)\. Resets at /);
    expect(limits).toEqual([{ rateLimitType: "seven_day", resetsAt: 900 }]);
    expect(quota.at(-1)).toEqual({
      limitId: "codex",
      primary,
      secondary,
      planType: "pro",
    });
    expect(sparse.at(-1)).toEqual(delta);
    expect(await session.getUsageInfo()).toEqual({
      rate_limits: {
        five_hour: { utilization: 40, resets_at: new Date(100_000).toISOString() },
        seven_day: { utilization: 100, resets_at: new Date(900_000).toISOString() },
      },
      subscription_type: "pro",
    });
  });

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

  it("settles an automatic room discussion on capacity failure without a continuation turn", async () => {
    capacityRetryDelays(0);
    const { session, events } = makeSession();
    const input = {
      inputId: "review",
      text: "read-only peer review",
      roomDiscussion: true as const,
    };
    await session.send(input);
    server.startTurn();
    server.completeTurn("failed", overloaded);
    await flush();
    expect(events.map((event) => event.kind)).toEqual(["error"]);
    expect(session.isRunning).toBe(false);
    expect(server.sent("turn/start")).toHaveLength(1);
  });

  it("gives up on capacity after the last retry, and a Stop while it waits ends the turn", async () => {
    capacityRetryDelays(0);
    const { session, events } = await sessionWithTurn();
    server.completeTurn("failed", overloaded);
    await flush();
    server.startTurn();
    server.completeTurn("failed", overloaded);
    expect(events.map((e) => e.kind)).toEqual(["retry", "error"]);
    expect(events[1].content).toBe(`[Codex error] ${overloaded.message}`);
    expect(session.isRunning).toBe(false);

    // A new turn starts counting again.
    capacityRetryDelays(60_000);
    await sendAndStart(session, "again");
    server.completeTurn("failed", overloaded);
    expect(events.at(-1)?.kind).toBe("retry");
    expect(await session.interrupt()).toBe(true);
    expect(session.isRunning).toBe(false);
    expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
    await flush();
    expect(server.sent("turn/start")).toHaveLength(3);
    expect(server.sent("turn/interrupt")).toEqual([]);
  });

  it("gives a capacity retry's unread steers back to the queue, and takes none while it waits", async () => {
    capacityRetryDelays(0);
    const { session } = makeSession();
    const unread = capture(session, "unread");
    await sendAndStart(session, "hi");
    server.userMessage("u1", null);
    expect(await session.steer("also this", "m1")).toBe(true);
    server.completeTurn("failed", overloaded);
    expect(unread).toEqual([["m1"]]);
    expect(await session.steer("and this", "m2")).toBe(false);
    await flush();
    expect(server.sent("turn/start")).toHaveLength(2);
    expect(server.sent("turn/steer")).toHaveLength(1);
  });

  it("attributes an autonomous model turn during capacity backoff to auto", async () => {
    const dir = testDirectory("codex-capacity-");
    const { session } = makeSession({ dataDir: dir, workspaceId: "ws" });
    try {
      capacityRetryDelays(60_000);
      await sendAndStart(session, "hi");
      server.completeTurn("failed", overloaded);
      server.startTurn("turn_goal");
      server.item("started", { type: "agentMessage", id: "output" }, "thr_1", "turn_goal");
      expect(
        readLifecycle(dir, "ws").find((m) => m.turnId === "turn_goal" && m.marker === "stepStart")
          ?.trigger,
      ).toBe("auto");
    } finally {
      session.abort();
    }
  });

  it("retries no compaction, and no turn when codex carried on by itself meanwhile", async () => {
    capacityRetryDelays(20);
    const { session, events } = await sessionWithTurn();
    server.completeTurn("failed", overloaded);
    server.startTurn("turn_goal");
    await vi.advanceTimersByTimeAsync(40);
    expect(server.sent("turn/start")).toHaveLength(1);
    server.completeTurn("completed", null, "turn_goal");
    expect(events.map((e) => e.kind)).toEqual(["retry", "result"]);

    await sendAndStart(session, "/compact", "turn_c");
    server.completeTurn("failed", overloaded, "turn_c");
    expect(events.at(-1)).toEqual({
      kind: "error",
      content: `[Codex error] ${overloaded.message}`,
    });
    expect(session.isRunning).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    expect(server.sent("turn/start")).toHaveLength(1);
  });

  it("retries a turn codex started itself after a compaction", async () => {
    capacityRetryDelays(60_000);
    const { session, events } = await sessionWithTurn("/compact", "turn_c");
    server.completeTurn("completed", null, "turn_c");
    server.startTurn("turn_goal");
    server.completeTurn("failed", overloaded, "turn_goal");
    expect(events.at(-1)?.kind).toBe("retry");
    session.abort();
  });

  it("goes idle without a terminal event when the process is killed mid-turn", async () => {
    const { session, events, states } = await sessionWithTurn();
    session.abort();
    expect(session.isRunning).toBe(false);
    expect(states).toEqual(["working", "idle"]);
    expect(events).toEqual([]);
  });

  it("subtracts nonzero reasoning tokens and guards context usage across failed compaction, late usage, and invalid counts", async () => {
    const { session, events } = await sessionWithTurn("first", "turn_1");
    const usage = {
      threadId: "thr_1",
      turnId: "turn_1",
      tokenUsage: {
        total: {
          totalTokens: 9000,
          inputTokens: 8000,
          cachedInputTokens: 6000,
          cacheWriteInputTokens: 0,
          outputTokens: 1000,
          reasoningOutputTokens: 400,
        },
        last: {
          totalTokens: 9999,
          inputTokens: 4500,
          cachedInputTokens: 4000,
          cacheWriteInputTokens: 0,
          outputTokens: 500,
          reasoningOutputTokens: 200,
        },
        modelContextWindow: 258400,
      },
    };
    server.notify("thread/tokenUsage/updated", usage);
    server.completeTurn("completed", null, "turn_1");
    expect(events.at(-1)?.context).toEqual({ tokens: 4800, window: 258400, estimated: true });
    expect(await session.getContextUsage()).toMatchObject({ totalTokens: 4800, maxTokens: 258400 });

    await sendAndStart(session, "/compact", "failed-compact");
    server.completeTurn("failed", overloaded, "failed-compact");
    expect(events.at(-1)).not.toHaveProperty("context");
    expect(await session.getContextUsage()).toMatchObject({ totalTokens: 4800, maxTokens: 258400 });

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
        last: { ...usage.tokenUsage.last, reasoningOutputTokens: 501 },
      },
    });
    server.completeTurn("completed", null, "invalid");
    expect(events.at(-1)?.context).toBeNull();
  });

  it("takes a turn codex starts itself as a wake-up", async () => {
    const { session, events } = await sessionWithTurn();
    server.completeTurn();
    server.startTurn("turn_goal");
    expect(session.isRunning).toBe(true);
    server.completeTurn("completed", null, "turn_goal");
    expect(events.map((e) => [e.kind, e.level])).toEqual([
      ["result", undefined],
      ["notice", "wakeup"],
      ["result", undefined],
    ]);
  });

  it("keeps an agent message whose text came without deltas, and each warning once", async () => {
    const { events } = await sessionWithTurn();
    server.warning("Model metadata not found.");
    server.agentDelta("a1", "Hel");
    server.item("completed", { type: "agentMessage", id: "a1", text: "Hello." });
    server.item("completed", { type: "agentMessage", id: "a2", text: "Second." });
    server.warning("Model metadata not found.");
    server.completeTurn();
    expect(events.filter((e) => e.kind === "notice")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "text_delta").map((e) => e.content)).toEqual([
      "Hel",
      "lo.",
      "\n\nSecond.",
    ]);
  });

  it("projects imageGeneration and sleep ThreadItems without leaking base64 payloads", async () => {
    const session = new CodexSession(
      { cwd: "/tmp", backend: "codex", model: "gpt-6-astra" },
      {
        recordUsage: () => {},
      },
    );
    const events: StreamEvent[] = [];
    session.on("event", (event: StreamEvent) => events.push(event));
    await session.send("draw a diagram and wait");
    server.startTurn("turn_1");

    const emitItem = (phase: "started" | "completed", item: Record<string, unknown>) =>
      server.notify(`item/${phase}`, { threadId: "thr_1", turnId: "turn_1", item });

    const hugeBase64 = "A".repeat(200_000);
    // 1. Completed with savedPath + revisedPrompt + huge base64 result (must not leak base64).
    emitItem("started", {
      type: "imageGeneration",
      id: "ig_saved",
      status: "in_progress",
      revisedPrompt: null,
      failure: null,
      generationId: null,
      result: "",
    });
    emitItem("completed", {
      type: "imageGeneration",
      id: "ig_saved",
      status: "completed",
      revisedPrompt: "Minimalist architecture diagram",
      failure: null,
      savedPath: "/tmp/generated/arch.png",
      generationId: "gen_1",
      result: hugeBase64,
    });

    // 2. Completed with inline base64 only (no savedPath/fileId) -> decoded size summary only.
    emitItem("started", {
      type: "imageGeneration",
      id: "ig_inline",
      status: "in_progress",
      revisedPrompt: "Sunset over harbor",
      failure: null,
      generationId: null,
      result: "",
    });
    emitItem("completed", {
      type: "imageGeneration",
      id: "ig_inline",
      status: "completed",
      revisedPrompt: "Sunset over harbor",
      failure: null,
      generationId: "gen_2",
      result: hugeBase64,
    });

    // 3. Completed with fileId variant.
    emitItem("started", {
      type: "imageGeneration",
      id: "ig_file",
      status: "in_progress",
      revisedPrompt: null,
      failure: null,
      generationId: null,
      fileId: "",
    });
    emitItem("completed", {
      type: "imageGeneration",
      id: "ig_file",
      status: "completed",
      revisedPrompt: null,
      failure: null,
      generationId: "gen_3",
      fileId: "file_abc123",
    });

    // 4. Failed with usageLimitExceeded and plain status failure.
    emitItem("started", {
      type: "imageGeneration",
      id: "ig_limit",
      status: "in_progress",
      revisedPrompt: null,
      failure: null,
      generationId: null,
      result: "",
    });
    emitItem("completed", {
      type: "imageGeneration",
      id: "ig_limit",
      status: "failed",
      revisedPrompt: null,
      failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: 1796500000 },
      generationId: null,
      result: "",
    });
    emitItem("started", {
      type: "imageGeneration",
      id: "ig_failed",
      status: "in_progress",
      revisedPrompt: "Line 1\nLine 2",
      failure: null,
      generationId: null,
      result: "",
    });
    emitItem("completed", {
      type: "imageGeneration",
      id: "ig_failed",
      status: "failed",
      revisedPrompt: null,
      failure: null,
      generationId: null,
      result: "",
    });

    // 5. Interruptible sleep item.
    emitItem("started", { type: "sleep", id: "sleep_1", durationMs: 5000 });
    emitItem("completed", { type: "sleep", id: "sleep_1", durationMs: 5000 });

    server.completeTurn("completed", null, "turn_1");
    await flush();

    const byId = (kind: StreamEvent["kind"], id: string) =>
      events.find((e) => e.kind === kind && e.toolUseId === id);

    expect(byId("tool_use", "ig_saved")).toMatchObject({
      toolName: "ImageGeneration",
      content: "**ImageGeneration**",
    });
    expect(byId("tool_result", "ig_saved")).toMatchObject({
      content: "Saved to /tmp/generated/arch.png\nRevised prompt: Minimalist architecture diagram",
    });
    expect(byId("tool_result", "ig_saved")?.isError).toBeUndefined();

    expect(byId("tool_use", "ig_inline")).toMatchObject({
      toolName: "ImageGeneration",
      content: "**ImageGeneration** Sunset over harbor",
    });
    expect(byId("tool_result", "ig_inline")).toMatchObject({
      content: "Revised prompt: Sunset over harbor\nImage data (146 KB)",
    });

    expect(byId("tool_result", "ig_file")).toMatchObject({
      content: "File ID: file_abc123",
    });

    expect(byId("tool_result", "ig_limit")).toMatchObject({
      isError: true,
      content: `Usage limit exceeded (images), resets at ${new Date(1796500000 * 1000).toISOString()}`,
    });
    expect(byId("tool_use", "ig_failed")).toMatchObject({
      toolName: "ImageGeneration",
      content: "**ImageGeneration**\nLine 1\nLine 2",
    });
    expect(byId("tool_result", "ig_failed")).toMatchObject({
      isError: true,
      content: "Image generation failed",
    });

    expect(byId("tool_use", "sleep_1")).toMatchObject({
      toolName: "Sleep",
      content: "**Sleep** 5s",
    });
    expect(byId("tool_result", "sleep_1")).toMatchObject({
      content: "done",
    });
    expect(byId("tool_result", "sleep_1")?.isError).toBeUndefined();

    // Base64 payload must never appear in any projected StreamEvent.
    expect(JSON.stringify(events)).not.toContain("AAAA".repeat(16));
  });
});

describe("codex session races", () => {
  it("does not let a stopped turn's late failure fail the next one", async () => {
    const { session, events } = makeSession();
    server.hold.add("turn/start");
    void session.send("one");
    await flush();
    session.abort();
    server.hold.clear();
    await sendAndStart(session, "two");
    // The first process exits now: its turn/start fails.
    await flush();
    expect(session.isRunning).toBe(true);
    expect(events).toEqual([]);
    expect(server.connections).toBe(2);
    server.completeTurn();
    expect(events.map((e) => e.kind)).toEqual(["result"]);
  });

  it("interrupts only once codex started the turn, and a refused interrupt leaves it running", async () => {
    const { session, events } = makeSession();
    await session.send("hi");
    expect(await session.interrupt()).toBe(true);
    expect(server.sent("turn/interrupt")).toEqual([]);
    server.reject("turn/interrupt", "no active turn");
    server.startTurn();
    await flush();
    expect(server.sent("turn/interrupt")).toHaveLength(1);
    expect(session.isRunning).toBe(true);
    expect(session.interruptPending).toBe(false);
    expect(events).toEqual([]);
  });

  it("keeps the next turn's Stop when the stopped turn's interrupt fails late", async () => {
    const { session } = await sessionWithTurn("one");
    server.hold.add("turn/interrupt");
    void session.interrupt();
    await flush();
    session.abort();
    server.hold.clear();
    await session.send("two");
    await session.interrupt();
    // The first process exits now: its turn/interrupt fails.
    await flush();
    expect(session.interruptPending).toBe(true);
    server.startTurn();
    await flush();
    expect(server.sent("turn/interrupt").map((p) => p.turnId)).toEqual(["turn_1", "turn_2"]);
  });

  it("steers a message sent before turn/start answered once the turn is known", async () => {
    const answer = server.holdTurnStart("turn_1");
    const { session } = makeSession();
    void session.send("hi");
    await flush();
    const steering = session.steer("more", "m1");
    await flush();
    expect(server.sent("turn/steer")).toEqual([]);
    answer();
    expect(await steering).toBe(true);
    expect(server.sent("turn/steer")).toEqual([
      expect.objectContaining({ expectedTurnId: "turn_1" }),
    ]);
  });

  it("publishes only the active native steer turn and never retargets a manual steer", async () => {
    const { session } = makeSession();
    const changes = capture(session, "steer_turn_changed");
    const compactChanges: boolean[] = [];
    session.on("compaction_changed", () => compactChanges.push(session.isCompacting));
    const answer = server.holdTurnStart("turn_1");
    const sending = session.send("first");
    await flush();
    expect(session.steerTurnId).toBeNull();
    expect(await session.steer("extra", "m1", "user", "turn_1")).toBe(false);
    answer();
    await sending;
    server.startTurn();
    expect(session.steerTurnId).toBe("turn_1");
    server.item("started", { type: "contextCompaction", id: "compact" }, "thr_1", "turn_1");
    expect(session.steerTurnId).toBeNull();
    expect(await session.steer("during compaction", "m2", "user", "turn_1")).toBe(false);
    server.item("completed", { type: "contextCompaction", id: "compact" }, "thr_1", "turn_1");
    expect(session.steerTurnId).toBe("turn_1");
    expect(compactChanges).toEqual([true, false]);
    await session.interrupt();
    expect(session.steerTurnId).toBeNull();
    server.completeTurn("interrupted");
    server.startTurn("next");
    expect(await session.steer("stale", "m3", "user", "turn_1")).toBe(false);
    expect(server.sent("turn/steer")).toEqual([]);
    server.completeTurn("completed", null, "next");
    expect(changes).toEqual(["turn_1", null, "turn_1", null, "next", null]);
  });

  it("requires the manual clientId on the current native turn to prove read", async () => {
    const { session } = makeSession();
    const reads = capture(session, "steered");
    const unread = capture(session, "unread");
    await sendAndStart(session, "first");
    server.userMessage("prompt", null, "turn_1");
    expect(await session.steer("extra", "m1", "user", "turn_1")).toBe(true);
    server.userMessage("untagged", null, "turn_1");
    server.userMessage("wrong-turn", "m1", "previous");
    server.userMessage("different-id", "other", "turn_1");
    expect(reads).toEqual([]);
    server.userMessage("read", "m1", "turn_1");
    server.completeTurn();
    expect(reads).toEqual(["m1"]);
    expect(unread).toEqual([]);
  });

  it("does not report an explicitly denied steer as unread when the turn ends in the same chunk", async () => {
    const { session } = makeSession();
    const unread = capture(session, "unread");
    const unknown = capture(session, "steer_outcome_unknown");
    await sendAndStart(session, "first");
    server.reject("turn/steer", "activeTurnNotSteerable");
    server.after["turn/steer"] = [server.turnCompletedLine()];
    expect(await session.steer("extra", "m1", "user", "turn_1")).toBe(false);
    expect(session.isRunning).toBe(false);
    expect(unknown).toEqual([]);
    expect(unread).toEqual([]);
  });

  it.each(["rpc pending", "rpc admitted", "write failed"])(
    "reports an uncertain written steer once on transport loss (%s)",
    async (stage) => {
      const { session } = makeSession();
      const unread = capture(session, "unread");
      const unknown = capture(session, "steer_outcome_unknown");
      await sendAndStart(session, "first");
      if (stage === "rpc pending") server.hold.add("turn/steer");
      if (stage === "write failed") server.failWrite.add("turn/steer");
      const steering = session.steer("extra", "m1", "user", "turn_1");
      if (stage !== "rpc pending") expect(await steering).toBe(true);
      server.exit("Connection lost");
      expect(await steering).toBe(true);
      expect(session.steerTurnId).toBeNull();
      expect(unknown).toEqual(["m1"]);
      expect(unread).toEqual([]);
    },
  );

  it("returns a pending steer unread on native completion without waiting for its RPC reply", async () => {
    const { session } = makeSession();
    const unread = capture(session, "unread");
    const unknown = capture(session, "steer_outcome_unknown");
    await sendAndStart(session, "first");
    server.hold.add("turn/steer");
    const steering = session.steer("extra", "m1", "user", "turn_1");
    server.completeTurn();
    expect(await steering).toBe(true);
    server.exit("Connection lost");
    expect(unread).toEqual([["m1"]]);
    expect(unknown).toEqual([]);
  });

  it("does not take a userMessage tagged with an id it never sent for a steered one", async () => {
    const { session } = makeSession();
    const steered = capture(session, "steered");
    await sendAndStart(session, "hi");
    server.userMessage("u0", null);
    await session.steer("more", "m1");
    server.userMessage("u1", "other");
    expect(steered).toEqual([]);
    server.userMessage("u2", null);
    expect(steered).toEqual(["m1"]);
  });

  it("splits at a steered message read in the same tick as the steer's answer", async () => {
    const { session } = makeSession();
    const steered = capture(session, "steered");
    await sendAndStart(session, "hi");
    server.userMessage("u0", null);
    server.after["turn/steer"] = [
      {
        method: "item/started",
        params: { threadId: "thr_1", item: userMessage("u1", "m1") },
      },
    ];
    expect(await session.steer("more", "m1")).toBe(true);
    expect(steered).toEqual(["m1"]);
  });

  it("answers no tool call from a process it is replacing, and stops its subagents' cards", async () => {
    const { session, events } = makeSession();
    session.setPanelTools(echoTools(() => Promise.resolve("ran")));
    await sendAndStart(session, "hi");
    server.item("started", {
      type: "subAgentActivity",
      id: "s1",
      kind: "started",
      agentThreadId: "thr_sub",
      agentPath: "/root/helper",
    });
    const echo = (callId: string) =>
      server.request("item/tool/call", {
        threadId: "thr_1",
        turnId: "turn_1",
        callId,
        namespace: "panel",
        tool: "echo",
        arguments: { text: "x" },
      });
    const call = echo("c");
    session.abort();
    const late = echo("c2");
    expect(await call).toMatchObject({ success: true });
    expect(await late).toMatchObject({
      message: expect.stringContaining("shutting down") as string,
    });
    expect(events.find((e) => e.kind === "subagent_done")?.subagent).toMatchObject({
      taskId: "thr_sub",
      status: "stopped",
    });
  });

  it("enriches a Codex subagent card with later model/effort without clobbering on null", async () => {
    const { session, events } = makeSession();
    await sendAndStart(session, "hi");
    const sub = (kind: string, extra: Record<string, unknown> = {}) =>
      server.item("started", {
        type: "subAgentActivity",
        id: `s-${kind}`,
        kind,
        agentThreadId: "thr_sub",
        agentPath: "/root/helper",
        ...extra,
      });
    sub("started", { model: null, reasoningEffort: null });
    sub("interacted", { model: "gpt-6.3-astra", reasoningEffort: "high" });
    sub("interacted", { model: null, reasoningEffort: null });
    sub("interrupted", { model: null, reasoningEffort: null });
    expect(events.map((e) => e.kind)).toEqual([
      "subagent_start",
      "subagent_enrichment",
      "subagent_done",
    ]);
    expect(events[0].subagent?.model).toBeUndefined();
    expect(events[1].subagent).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });
    expect(events[2].subagent).toMatchObject({
      model: "gpt-6.3-astra",
      effort: "high",
      status: "stopped",
    });
  });
});

describe("codex steering through the workspace", () => {
  const removed: string[] = [];
  const noop = () => {};
  const workspaceCallbacks = { onNewMessage: noop, onStreamEvent: noop, onMessageDone: noop };
  function makeWorkspace(callbacks: Partial<WorkspaceCallbacks> = {}) {
    const ws = new Workspace("ws", "t", "p", "local", "/tmp", localRegistry().registry, {
      ...workspaceCallbacks,
      ...callbacks,
    });
    const agent = ws.addAgent("A", "gpt-6-astra", "🤖", "#888", { backend: "codex" });
    return { ws, agent };
  }
  function workspaceWithRemovalLog(callbacks: Partial<WorkspaceCallbacks> = {}) {
    removed.length = 0;
    return makeWorkspace({ onMessageRemoved: (_ws, id) => removed.push(id), ...callbacks }).ws;
  }
  async function startWorkspace() {
    const ws = workspaceWithRemovalLog();
    await sendWorkspaceTurn(ws, "first");
    return ws;
  }
  async function completeWorkspaceTurn(status?: string, error?: unknown) {
    server.completeTurn(status, error);
    await flush();
  }

  async function sendMessageRow(ws: Workspace, text: string) {
    await ws.sendMessage(text);
    return ws.messages.find((m) => m.content === text)!;
  }
  async function promoteMessageRow(ws: Workspace, text: string) {
    const msg = await sendMessageRow(ws, text);
    expect(msg).toMatchObject({ status: "queued" });
    expect(msg.steering).toBeUndefined();
    expect(server.sent("turn/steer")).toEqual([]);
    const turnId = ws.agents.get(msg.queuedFor!)?.session.steerTurnId;
    expect(turnId).toBe("turn_1");
    expect(ws.promoteQueuedToCurrentTurn(msg.id, turnId!)).toBe(true);
    await flush();
    return msg;
  }
  function readPromptAndSteer(clientId: string) {
    server.userMessage("u1", null, "turn_1");
    server.userMessage("u2", clientId, "turn_1");
  }
  const summary = (ws: Workspace) =>
    ws.messages.filter((m) => m.kind !== "system").map((m) => `${m.kind} ${m.status} ${m.content}`);

  it.each([false, true])(
    "notifies idle after early turn completion or transport loss (lost=%s)",
    async (lost) => {
      const idle: boolean[] = [];
      const ws = workspaceWithRemovalLog({ onAgentIdle: () => idle.push(ws.isIdle) });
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

  it("queues paired panel context and user text as one Codex turn and two transcript rows", async () => {
    const prepareManualInput = vi
      .fn<NonNullable<WorkspaceCallbacks["prepareManualInput"]>>()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({
        panelContext: {
          reportId: "outage-batch",
          text: "Panel recovery details.",
          recovery: { outageId: "outage-batch", supersedes: ["prior-attempt"] },
        },
        stage: noop,
        rollback: noop,
        committed: noop,
      });
    const live: ReturnType<typeof wireMessage>[] = [];
    const { ws, agent } = makeWorkspace({
      onNewMessage: (_ws, msg) => live.push(wireMessage(msg)),
      prepareManualInput,
    });
    await sendWorkspaceTurn(ws, "First");
    server.userMessage("first-user", null);
    const inbox = ws.ensureReportQueued(
      "inbox-msg",
      agent.id,
      { inputId: "inbox-msg", reportId: "inbox-report", text: "Queued report" },
      { workspaceId: "worker", name: "Worker", role: "worker" },
      "Queued report",
    );
    await ws.sendMessage("Please continue.");

    expect(server.sent("turn/steer")).toEqual([]);
    const rows = live.slice(-2);
    expect(rows).toMatchObject([
      { kind: "user", content: "Panel recovery details.", from: { role: "panel" }, status: "done" },
      { kind: "user", content: "Please continue.", status: "queued", queuedFor: agent.id },
    ]);
    expect(rows[1]).not.toHaveProperty("from");
    expect(rows[1]).not.toHaveProperty("queuedEnvelope");
    expect(ws.findMessage(rows[1].id)?.queuedEnvelope?.recovery).toEqual({
      outageId: "outage-batch",
      supersedes: ["prior-attempt"],
    });
    expect(
      ws
        .getInfo()
        .messages.slice(-2)
        .map((m) => wireMessage(m)),
    ).toEqual(rows);

    server.completeTurn();
    await vi.waitFor(() => expect(server.turns()).toBe(2));
    expect(inbox.status).toBe("queued");
    expect(server.sent("turn/start")[1].input).toEqual([
      textInput("Panel recovery details."),
      textInput("Please continue."),
    ]);
    await vi.waitFor(() => expect(ws.findMessage(rows[1].id)?.status).toBe("done"));
    server.startTurn();
    server.userMessage("paired-user", null);
    server.completeTurn();
  });

  it("queues a message, cancellable, while a capacity retry waits", async () => {
    capacityRetryDelays(60_000);
    const shown: Array<{ content: string; steering?: boolean }> = [];
    const { ws } = makeWorkspace({
      onNewMessage: (_ws, m) => shown.push({ content: m.content, steering: m.steering }),
    });
    await sendWorkspaceTurn(ws, "first");
    server.completeTurn("failed", overloaded);
    const waiting = await sendMessageRow(ws, "also this");
    expect(shown.find((m) => m.content === "also this")?.steering).toBeUndefined();
    expect(server.sent("turn/steer")).toEqual([]);
    expect(ws.cancelQueued(waiting.id)).toBe(true);
    ws.agents.values().next().value!.session.abort();
  });

  it("queues a message the turn would not take, and runs it when the turn ends", async () => {
    const ws = await startWorkspace();
    server.reject("turn/steer", "activeTurnNotSteerable");
    const second = await promoteMessageRow(ws, "second");
    expect(second.status).toBe("queued");
    await completeWorkspaceTurn();
    expect(second.status).toBe("done");
    expect(turnInputTexts()).toEqual(["first", "second"]);
  });

  it.each(["interrupted", "completed"])(
    "returns an unread steer to its original slot on %s",
    async (status) => {
      const updates = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
      const ws = workspaceWithRemovalLog({ onMessageDone: updates });
      await sendWorkspaceTurn(ws, "first");
      server.commandStarted("c1", "sleep 30");
      await sendMessageRow(ws, "second");
      const third = await promoteMessageRow(ws, "third");
      if (status === "interrupted") {
        await ws.interruptAgent(ws.resolveAgent()!.info.id);
        expect(server.sent("turn/interrupt")).toEqual([{ threadId: "thr_1", turnId: "turn_1" }]);
      }
      server.completeTurn(status);
      expect(updates.mock.calls.filter(([, id]) => id === third.id).at(-1)).toMatchObject({
        2: "queued",
        5: { steering: false, canPromote: true },
      });
      const queued = ws
        .getMessages()
        .filter((m) => m.status === "queued")
        .map((m) => wireMessage(m));
      expect(queued).toMatchObject([
        { content: "second", canPromote: true },
        { content: "third", canPromote: true },
      ]);
      await flush();
      expect(turnInputTexts()).toEqual(["first", "second"]);
      server.startTurn("turn_2");
      expect(ws.promoteQueuedToCurrentTurn(third.id, "turn_1")).toBe(false);
      server.completeTurn("completed", undefined, "turn_2");
      await flush();
      expect(turnInputTexts()).toEqual(["first", "second", "third"]);
      if (status === "interrupted") {
        const reply = ws.messages.find((m) => m.kind === "agent")!;
        expect(reply.content).toBe("*\\[interrupted\\]*");
        expect(reply.events!.find((e) => e.kind === "tool_use")).toMatchObject({
          toolResult: "(interrupted)",
          toolResultIsError: true,
        });
      }
      expect(server.connections).toBe(1);
    },
  );

  it("drops the empty reply when the steered message is read with the prompt", async () => {
    const ws = await startWorkspace();
    const second = await promoteMessageRow(ws, "second");
    const [empty] = ws.messages.filter((m) => m.kind === "agent");
    readPromptAndSteer(second.id);
    server.agentDelta("a1", "Both.");
    await completeWorkspaceTurn();
    expect(removed).toEqual([empty.id]);
    expect(summary(ws)).toEqual(["user done first", "user done second", "agent done Both."]);
  });

  it("carries on rather than resending a prompt when a limit refuses the turn after a steer", async () => {
    const ws = await startWorkspace();
    const [id] = ws.agents.keys();
    server.agentDelta("a1", "On it.");
    const second = await promoteMessageRow(ws, "second");
    readPromptAndSteer(second.id);
    expect(ws.messages.find((m) => m.kind === "agent")?.content).toBe("On it.");
    // The request that read it is the one the limit refuses.
    ws.pauseAgent(id, Date.now() + 60_000, true);
    await completeWorkspaceTurn("failed", usageLimit);
    expect(ws.retryLast(id)).toBe(true);
    await flush();
    expect(turnInputTexts()).toEqual([
      "first",
      "[From the panel] A usage limit cut your turn off. Carry on where you left off.",
    ]);
  });

  it("does not steer past a waiting message or a rate-limit hold", async () => {
    const ws = await startWorkspace();
    const [id] = ws.agents.keys();
    ws.pauseAgent(id, Date.now() + 60_000);
    await ws.sendMessage("held");
    ws.pauseAgent(id, 0);
    await ws.sendMessage("behind");
    expect(server.sent("turn/steer")).toEqual([]);
    const queued = ws.messages.filter((m) => m.status === "queued").map((m) => m.content);
    expect(queued).toEqual(["held", "behind"]);
  });

  it("does not replay a manual steer fenced before the Hub restarted", async () => {
    const ws = await startWorkspace();
    server.hold.add("turn/steer");
    const pending = await promoteMessageRow(ws, "second");
    expect(pending).toMatchObject({ status: "dispatching", steering: true });
    const saved = structuredClone(ws.getState());
    for (const status of ["dispatching", "queued"] as const) {
      // A pre-promotion Codex cache used queued + steering for the same uncertain write.
      saved.messages!.find((m) => m.id === pending.id)!.status = status;
      const restored = Workspace.fromState(saved, localRegistry().registry, workspaceCallbacks);
      restored.settlePlainDispatchingOnRestore();
      const second = restored.findMessage(pending.id)!;
      expect(second.status).toBe("outcome_unknown");
      expect(second.steering).toBeUndefined();
      expect(restored.cancelQueued(second.id)).toBe(false);
    }
    expect(turnInputTexts()).toEqual(["first"]);
  });

  it("does not replay a manual steer after the Codex process is lost", async () => {
    const ws = await startWorkspace();
    server.hold.add("turn/steer");
    const pending = await promoteMessageRow(ws, "second");
    server.exit("Connection lost");
    await flush();
    expect(pending).toMatchObject({ status: "outcome_unknown" });
    expect(pending.steering).toBeUndefined();
    expect(turnInputTexts()).toEqual(["first"]);
  });

  it("makes a steered message from another session the one its sender waits on once read", async () => {
    const ws = await startWorkspace();
    const [entry] = ws.agents.values();
    const from = { workspaceId: "lead", name: "lead", role: "lead" as const };
    expect(ws.deliver("note", from, "[From the project lead] note")).toBe("steered");
    await flush();
    expect(server.sent("turn/steer")[0]).toMatchObject({
      input: [textInput("[From the project lead] note")],
    });
    const note = ws.messages.find((m) => m.content === "note")!;
    readPromptAndSteer(note.id);
    expect(entry.turns.delivered?.id).toBe(note.id);
    expect(entry.turns.input?.id).toBe(note.id);
  });

  it.each(["new", "restored"] as const)(
    "routes Codex ask_questions dialogs with real identity for %s sessions",
    async (mode) => {
      const requested: UiDialogRequest[] = [];
      const resolved: unknown[] = [];
      const cb: Partial<WorkspaceCallbacks> = {
        onUiDialogRequest: (d) => requested.push(d),
        onUiDialogResolved: (d) => resolved.push(d),
      };
      let { ws, agent } = makeWorkspace(cb);
      if (mode === "restored") {
        const saved = structuredClone(ws.getState());
        delete saved.agents[0].session.config.agentId;
        ws = Workspace.fromState(saved, localRegistry().registry, { ...workspaceCallbacks, ...cb });
        agent = ws.resolveAgent()!.info;
      }
      const session = ws.agents.get(agent.id)!.session;
      session.setPanelTools?.(standaloneToolset());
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
      expect(resolved).toEqual([{ workspaceId, agentId, processGeneration, requestId }]);
      expect(ws.getPendingDialogs()).toEqual([]);
      session.emit("ui_dialog_request", { ...dialog, workspaceId: "", agentId: "" });
      expect(requested.at(-1)).toEqual(dialog);
      expect(ws.getPendingDialogs()).toEqual([dialog]);
    },
  );

  it(
    "streams coalesced bounded liveOutput and terminalInteraction with reconnect parity and no persistence",
    { tags: ["fast"] },
    async () => {
      const { ws } = makeWorkspace();
      const session = [...ws.agents.values()][0].session as CodexSession;
      const progressCalls: string[] = [];
      session.on("stream_progress", () => progressCalls.push("tick"));

      await sendWorkspaceTurn(ws, "long cmd");
      server.commandStarted("cmd_live", "npm test");
      // First chunk emits immediately; burst coalesces into a single trailing update.
      server.notify("item/commandExecution/outputDelta", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "cmd_live",
        delta: "line 1\n",
      });
      server.notify("item/commandExecution/outputDelta", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "cmd_live",
        delta: "line 2\n",
      });
      server.notifyUnrecorded("item/commandExecution/terminalInteraction", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "cmd_live",
        processId: "12",
        stdin: "",
      });
      server.notifyUnrecorded("item/commandExecution/terminalInteraction", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "cmd_live",
        processId: "12",
        stdin: "yes\n",
      });
      server.notifyUnrecorded("item/commandExecution/terminalInteraction", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "cmd_missing",
        processId: "99",
        stdin: "",
      });
      expect(progressCalls).toHaveLength(4);
      const reply = ws.messages.find((m) => m.kind === "agent")!;
      const toolBeforeFlush = reply.events!.find((e) => e.toolUseId === "cmd_live")!;
      expect(toolBeforeFlush.liveOutput).toBe("line 1\n");

      await vi.advanceTimersByTimeAsync(250);
      const toolAfterFlush = reply.events!.find((e) => e.toolUseId === "cmd_live")!;
      expect(toolAfterFlush.liveOutput).toBe("line 1\nline 2\n[stdin] yes\n");

      // Reconnect summary exposes liveOutput; persisted snapshot strips it.
      const page = summarizeHistoryPage(ws.messages, Infinity, 50);
      const wireTool = page.messages
        .find((m) => m.id === reply.id)!
        .events!.find((e) => e.toolUseId === "cmd_live")!;
      expect(wireTool.liveOutput).toBe("line 1\nline 2\n[stdin] yes\n");
      const persisted = withoutLiveTiming(reply);
      expect(persisted.events!.find((e) => e.toolUseId === "cmd_live")!.liveOutput).toBeUndefined();

      // Bounded tail cap holds even on large output bursts.
      server.notify("item/commandExecution/outputDelta", {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "cmd_live",
        delta: "x".repeat(LIVE_TOOL_OUTPUT_MAX_CHARS + 500),
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(reply.events!.find((e) => e.toolUseId === "cmd_live")!.liveOutput!.length).toBe(
        LIVE_TOOL_OUTPUT_MAX_CHARS,
      );

      // Completion clears liveOutput and cancels timers.
      server.item("completed", {
        type: "commandExecution",
        id: "cmd_live",
        command: "npm test",
        commandActions: [],
        status: "completed",
        aggregatedOutput: "PASS\n",
        exitCode: 0,
        durationMs: 900,
      });
      server.completeTurn("completed");
      const doneTool = reply.events!.find((e) => e.toolUseId === "cmd_live")!;
      expect(doneTool.liveOutput).toBeUndefined();
      expect(doneTool.toolResult).toBe("PASS\n");
      await ws.dispose();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it(
    "surfaces child reasoning, command output deltas, and liveText heartbeats without leaking across reused runs",
    { tags: ["fast"] },
    async () => {
      const { ws } = makeWorkspace();
      const session = [...ws.agents.values()][0].session as CodexSession;
      const heartbeats: number[] = [];
      session.on("stream_progress", () => heartbeats.push(Date.now()));

      await sendWorkspaceTurn(ws, "spawn");
      const start = codexFields("item/started:subAgentActivity").item as Extract<
        ThreadItem,
        { type: "subAgentActivity" }
      >;
      const childId = start.agentThreadId;
      server.item("started", start, "thr_1", "turn_1");

      // Child reasoning deltas produce liveText & heartbeat, cleared on completion with no duplicate.
      server.item("started", { type: "reasoning", id: "r1", summary: [], content: [] }, childId);
      server.notify("item/reasoning/summaryTextDelta", {
        threadId: childId,
        turnId: "c1",
        itemId: "r1",
        delta: "Checking logs",
        summaryIndex: 0,
      });
      const reply = ws.messages.find((m) => m.kind === "agent")!;
      const card = () => reply.events!.find((e) => e.kind === "subagent_start")!.subagent!;
      expect(heartbeats).toHaveLength(1);
      expect(card().liveText).toBe("Checking logs");
      expect(
        toWireStreamEvent(
          {
            kind: "subagent_progress",
            content: "",
            subagent: { taskId: childId, description: "", liveText: "Checking logs" },
          },
          reply,
        ).kind,
      ).toBe("subagent_enrichment");

      server.item(
        "completed",
        { type: "reasoning", id: "r1", summary: ["Checking logs"], content: [] },
        childId,
      );
      expect(card().liveText).toBeUndefined();
      expect(card().events).toMatchObject([{ kind: "thinking", content: "Checking logs" }]);

      // Child command outputDelta updates only the child tool without touching root deployBusy.
      server.item(
        "started",
        {
          type: "commandExecution",
          id: "child_cmd",
          command: "echo child",
          commandActions: [],
          status: "inProgress",
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
        childId,
      );
      server.notify("item/commandExecution/outputDelta", {
        threadId: childId,
        turnId: "c1",
        itemId: "child_cmd",
        delta: "partial child\n",
      });
      server.notifyUnrecorded("item/commandExecution/terminalInteraction", {
        threadId: childId,
        turnId: "c1",
        itemId: "child_cmd",
        processId: "13",
        stdin: "y\n",
      });
      expect(card().events!.find((e) => e.toolUseId === "child_cmd")!.liveOutput).toBe(
        "partial child\n",
      );
      await vi.advanceTimersByTimeAsync(250);
      expect(card().events!.find((e) => e.toolUseId === "child_cmd")!.liveOutput).toBe(
        "partial child\n[stdin] y\n",
      );
      expect(session.backgroundTaskList.map((t) => t.type)).toEqual(["local_agent"]);
      const strippedChild = withoutLiveTiming(reply).events!.find(
        (e) => e.kind === "subagent_start",
      )!.subagent!;
      expect(
        strippedChild.events!.find((e) => e.toolUseId === "child_cmd")!.liveOutput,
      ).toBeUndefined();

      // Reused run (#2) starts clean with no leaked liveText or command state.
      server.item("completed", { ...start, kind: "completed" }, "thr_1", "turn_1");
      server.item("started", { ...start, kind: "completed" }, "thr_1", "turn_1");
      server.item("started", { ...start, kind: "interacted" }, "thr_1", "turn_1");
      server.notify("item/agentMessage/delta", {
        threadId: childId,
        turnId: "c2",
        itemId: "m2",
        delta: "Run two",
      });
      const cards = () =>
        reply.events!.filter((e) => e.kind === "subagent_start").map((e) => e.subagent!);
      expect(cards()).toHaveLength(2);
      expect(cards()[0].liveText).toBeUndefined();
      expect(cards()[1]).toMatchObject({ taskId: `${childId}#2`, liveText: "Run two" });
      server.item("completed", { type: "agentMessage", id: "m2", text: "Run two done" }, childId);
      expect(cards()[1].liveText).toBeUndefined();
      expect(cards()[1].events).toEqual([{ kind: "text", content: "Run two done" }]);
      server.item("started", { ...start, kind: "completed" }, "thr_1", "turn_1");
      server.completeTurn("completed");
      await ws.dispose();

      // Restored history strips any ephemeral liveOutput / liveText fields.
      const copy = structuredClone(reply.events!);
      copy[0].subagent!.liveText = "stale";
      normalizeEvents(copy);
      expect(copy[0].subagent!.liveText).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("native Codex child runs", () => {
  it(
    "lists one run until completion and routes new work to its own card",
    { tags: ["fast"] },
    () => {
      const session = new CodexSession({ cwd: process.cwd() });
      const tasks: string[][] = [];
      const events: StreamEvent[] = [];
      session.on("backgroundTasks", () => tasks.push(session.backgroundTaskList.map((t) => t.id)));
      session.on("event", (event: StreamEvent) => events.push(event));
      const { item } = codexFields("item/started:subAgentActivity");
      const start = item as Extract<ThreadItem, { type: "subAgentActivity" }>;
      const id = start.agentThreadId;
      const projector = session["projector"];
      const activity = (kind: typeof start.kind) =>
        projector.projectRootItem(
          {
            ...start,
            kind,
            model: null,
            reasoningEffort: null,
          },
          true,
        );
      projector.projectRootItem(start, true);
      activity("interacted");
      projector.projectSubagentItem(
        id,
        codexFields("item/started:commandExecution").item as ThreadItem,
        true,
      );
      activity("completed");
      activity("interacted");
      projector.projectSubagentItem(
        id,
        codexFields("item/completed:commandExecution").item as ThreadItem,
        false,
      );
      projector.projectSubagentItem(
        id,
        codexFields("item/started:imageView").item as ThreadItem,
        true,
      );
      activity("interrupted");
      activity("started");
      expect(tasks).toEqual([[id], [], [`${id}#2`], [], [`${id}#3`]]);
      expect(
        events.filter((e) => e.kind === "subagent_start").map((e) => e.subagent),
      ).toMatchObject(
        [id, `${id}#2`, `${id}#3`].map((taskId) => ({
          taskId,
          model: start.model,
          effort: start.reasoningEffort,
          cancellable: false,
        })),
      );
      expect(
        events.filter((e) => e.kind === "subagent_progress").map((e) => e.subagent?.taskId),
      ).toEqual([id, `${id}#2`]);
      session.abort();
    },
  );

  it(
    "formats non-shell tools inside the child without opening root tools",
    { tags: ["fast"] },
    () => {
      const events: StreamEvent[] = [];
      const projector = new CodexStreamProjector((e) => events.push(e));
      const start = codexFields("item/started:subAgentActivity").item as Extract<
        ThreadItem,
        { type: "subAgentActivity" }
      >;
      projector.projectRootItem(start, true);
      const project = (item: ThreadItem, started: boolean) =>
        projector.projectSubagentItem(start.agentThreadId, item, started);
      for (const type of ["fileChange", "dynamicToolCall", "imageView"]) {
        project(codexFields(`item/started:${type}`).item as ThreadItem, true);
        project(codexFields(`item/completed:${type}`).item as ThreadItem, false);
      }
      // Pure formatter inputs for variants outside the recorded RPC tapes.
      const items: ThreadItem[] = [
        { type: "webSearch", id: "search", query: "release notes" },
        {
          type: "mcpToolCall",
          id: "docs",
          server: "docs",
          tool: "read",
          arguments: {},
          result: null,
          error: { message: "denied" },
          durationMs: 1,
        },
      ];
      for (const item of items) {
        project(item, true);
        project(item, false);
      }
      projector.closeOpenTools("(stopped)");
      expect(events.slice(1).map((e) => e.subagent?._innerEvent)).toMatchObject([
        { toolName: "Edit" },
        { kind: "tool_result", content: "applied" },
        { toolName: "mcp__panel__read_issue" },
        { kind: "tool_result" },
        { toolName: "ViewImage" },
        { kind: "tool_result", content: "" },
        { toolName: "WebSearch", content: "**WebSearch** release notes" },
        { kind: "tool_result", content: "done" },
        { toolName: "MCP", content: "**MCP** `docs.read`" },
        { kind: "tool_result", content: "Error: denied", isError: true },
      ]);
    },
  );

  it(
    "clears compaction on interrupt and rejects /compact with arguments in CodexSession.send",
    { tags: ["fast"] },
    async () => {
      const { session, events } = makeSession();
      const compactChanges: boolean[] = [];
      session.on("compaction_changed", () => compactChanges.push(session.isCompacting));

      await expect(session.send("/compact keep")).rejects.toThrow(CODEX_COMPACT_ARGS_ERROR);
      const beforeWrite = vi.fn();
      await expect(
        session.send({ text: "/compact keep", inputId: "m1" }, { onBeforeWrite: beforeWrite }),
      ).resolves.toEqual({ disposition: "rejected", error: CODEX_COMPACT_ARGS_ERROR });
      expect(beforeWrite).not.toHaveBeenCalled();
      expect(server.written).toEqual([]);

      await sendAndStart(session, "/compact   ", "turn_c");
      server.item("started", { type: "contextCompaction", id: "c1" }, "thr_1", "turn_c");
      await session.interrupt();
      server.completeTurn("interrupted", null, "turn_c");
      expect(compactChanges).toEqual([true, false]);
      expect(events.filter((e) => e.kind === "compact")).toEqual([
        { kind: "compact", phase: "started", content: "Compacting context" },
      ]);
      expect(events.at(-1)).toMatchObject({ kind: "result", interrupted: true });
      expect(events.at(-1)).not.toHaveProperty("context");
    },
  );

  it(
    "classifies gatewaySpendLimitExceeded as a terminal non-retryable error without emitting rateLimit",
    { tags: ["fast"] },
    async () => {
      const { session, events } = makeSession();
      const limits: unknown[] = [];
      session.on("rateLimit", (l: unknown) => limits.push(l));

      await sendAndStart(session, "spend");
      server.completeTurn("failed", {
        message: "Gateway spend limit hit",
        codexErrorInfo: "gatewaySpendLimitExceeded",
        additionalDetails: null,
      });
      expect(events.at(-1)).toEqual({
        kind: "error",
        content: "[Codex error] Gateway spend limit hit",
        context: null,
      });
      expect(events.at(-1)?.networkFailure).toBeUndefined();
      expect(limits).toEqual([]);

      await sendAndStart(session, "spend empty");
      server.completeTurn("failed", {
        message: "",
        codexErrorInfo: "gatewaySpendLimitExceeded",
        additionalDetails: null,
      });
      expect(events.at(-1)).toEqual({
        kind: "error",
        content: "[Codex error] Gateway spend limit exceeded",
        context: null,
      });
      expect(limits).toEqual([]);
    },
  );

  it(
    "surfaces background root commands as local_bash tasks, keeps late completions, and cleans up on close",
    { tags: ["fast"] },
    async () => {
      const { session, events } = makeSession();
      const taskUpdates: unknown[] = [];
      const states: string[] = [];
      session.on("backgroundTasks", () => taskUpdates.push(session.backgroundTaskList));
      session.on("runState", (s: string) => states.push(s));

      await sendAndStart(session, "run bg");
      server.commandStarted("cmd_bg", "tail -f app.log");
      server.completeTurn("completed");

      // Not stamped as "(no result)" error; surfaced as local_bash waiting task.
      expect(events.filter((e) => e.kind === "tool_result")).toEqual([]);
      expect(session.runState).toBe("waiting");
      expect(session.deployBusy).toBe(true);
      expect(session.canAutoRetire).toBe(false);
      expect(session.backgroundTaskList).toEqual([
        {
          id: "cmd_bg",
          type: "local_bash",
          description: "tail -f app.log",
          since: expect.any(Number) as number,
          cancellable: false,
        },
      ]);
      expect(taskUpdates).toHaveLength(1);
      expect(states.at(-1)).toBe("waiting");

      // A later interrupted turn clears only its own command, leaving cmd_bg alive.
      await sendAndStart(session, "interrupt next");
      server.commandStarted("cmd_int", "sleep 30");
      server.completeTurn("interrupted");
      expect(events.filter((e) => e.kind === "tool_result")).toEqual([
        { kind: "tool_result", content: "(interrupted)", toolUseId: "cmd_int", isError: true },
      ]);
      expect(session.runState).toBe("waiting");
      expect(session.backgroundTaskList.map((t) => t.id)).toEqual(["cmd_bg"]);

      // Late completion lands with real output and exit code, clearing task & waiting state.
      server.item("completed", {
        type: "commandExecution",
        id: "cmd_bg",
        command: "tail -f app.log",
        commandActions: [],
        status: "completed",
        aggregatedOutput: "ready\n",
        exitCode: 0,
        durationMs: 2400,
      });
      expect(events.at(-1)).toEqual({
        kind: "tool_result",
        content: "ready\n",
        toolUseId: "cmd_bg",
        durationMs: 2400,
      });
      expect(session.backgroundTaskList).toEqual([]);
      expect(session.runState).toBe("idle");
      expect(session.deployBusy).toBe(false);
      expect(session.canAutoRetire).toBe(true);

      // Process close clears any remaining background command and closes its tool card.
      await sendAndStart(session, "run bg 2");
      server.commandStarted("cmd_bg2", "sleep 60");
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

  it(
    "honors collabAgentToolCall status and receiverThreadIds/agentsStates with known subagent names",
    { tags: ["fast"] },
    () => {
      const events: StreamEvent[] = [];
      const projector = new CodexStreamProjector((e) => events.push(e));
      const start = codexFields("item/started:subAgentActivity").item as Extract<
        ThreadItem,
        { type: "subAgentActivity" }
      >;
      projector.projectRootItem(start, true);
      const longMsg = "detail ".repeat(40);

      projector.projectRootItem(
        {
          type: "collabAgentToolCall",
          id: "col_fail",
          tool: "wait",
          status: "inProgress",
          receiverThreadIds: [start.agentThreadId, "thr_unknown"],
          prompt: null,
        },
        true,
      );
      projector.projectRootItem(
        {
          type: "collabAgentToolCall",
          id: "col_fail",
          tool: "wait",
          status: "failed",
          receiverThreadIds: [start.agentThreadId, "thr_unknown"],
          prompt: null,
          agentsStates: {
            [start.agentThreadId]: { status: "errored", message: longMsg },
            thr_unknown: { status: "interrupted", message: null },
          },
        },
        false,
      );
      const failed = events.at(-1)!;
      expect(failed.kind).toBe("tool_result");
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain("failed\n");
      expect(failed.content).toContain(`${start.agentPath.split("/").at(-1)}: errored — detail`);
      expect(failed.content).toContain("…");
      expect(failed.content).toContain("thr_unknown: interrupted");

      projector.projectRootItem(
        {
          type: "collabAgentToolCall",
          id: "col_int",
          tool: "wait",
          status: "inProgress",
          receiverThreadIds: [],
          prompt: null,
        },
        true,
      );
      projector.projectRootItem(
        {
          type: "collabAgentToolCall",
          id: "col_int",
          tool: "wait",
          status: "interrupted",
          receiverThreadIds: [],
          prompt: null,
        },
        false,
      );
      expect(events.at(-1)).toMatchObject({
        kind: "tool_result",
        content: "interrupted",
        isError: true,
      });

      projector.projectRootItem(
        {
          type: "collabAgentToolCall",
          id: "col_ok",
          tool: "wait",
          status: "inProgress",
          receiverThreadIds: [],
          prompt: null,
        },
        true,
      );
      projector.projectRootItem(
        {
          type: "collabAgentToolCall",
          id: "col_ok",
          tool: "wait",
          status: "completed",
          receiverThreadIds: [],
          prompt: null,
        },
        false,
      );
      expect(events.at(-1)).toEqual({
        kind: "tool_result",
        content: "done",
        toolUseId: "col_ok",
        durationMs: 0,
      });
    },
  );
});
