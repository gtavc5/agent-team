import { deferred } from "./helpers/async";
import { proxyFixture, postOp, expectPaused } from "./helpers/ccpa-proxy";
import { gzipSync } from "node:zlib";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { applyEventsToMessage } from "../../../webview/src/state/stream";
import type { Message as ClientMessage } from "../../../webview/src/state/useServer";
import { streamEventFrame, workspaceMessagesFrame } from "../../src/server/transcript-wire";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { listNotes, readNote, writeNote } from "../../src/project/notes";
import { type PiSession } from "../../src/session/pi";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import type { ProxyFailure } from "../../src/acp-proxy/limit-evidence";
import { LocalHost, type HostSessionHandle } from "../../src/session/host";
import { saveWorkspace, saveIndex, closeHistory, historyOf } from "../../src/workspace/state";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import type { Message } from "../../src/workspace/workspace";
import type {
  DispatchAttempt,
  PromptEnvelope,
  SendReceipt,
  SessionState,
} from "../../src/session/types";
import { summarizeMessage, toWireMessage } from "../../src/workspace/summary";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { piFrame, piFrames, piReply } from "../snap/pi-wire";
import {
  capturedUserEnd,
  emptyPiUsage,
  piSessionTestFiles,
  stubLocalRegistry,
} from "./helpers/pi-test-scenarios";
import { piHarness, privateAcpRoute } from "./helpers/pi-session-harness";
import { setupProjects } from "./projectHarness";
vi.mock("node:timers/promises", { spy: true });
const files = piSessionTestFiles("pi-workspace-");
function firstWrite(
  input: { inputId: string; reportId?: string },
  startedAt = Date.now(),
): DispatchAttempt {
  return { ...input, generation: 0, beforeLeafId: null, beforeEntryCount: 0, startedAt };
}

class StubSession extends EventEmitter implements HostSessionHandle {
  sessionId = "fixture";
  usage = emptyPiUsage;
  isRunning = false;
  send = vi.fn<HostSessionHandle["send"]>();
  interrupt() {
    this.abort();
    return Promise.resolve(true);
  }
  abort() {
    this.isRunning = false;
  }
  getState(): SessionState {
    return { sessionId: this.sessionId, config: { backend: "pi", cwd: "." }, usage: this.usage };
  }
}

function makeWorkspace(
  callbacks: Partial<WorkspaceCallbacks> = {},
  pi?: PiSession,
  model = "mock/test",
) {
  const session = new StubSession();
  const registry = stubLocalRegistry("local", {
    createSession: () => pi ?? session,
    restoreSession: () => session,
  });
  const ws = new Workspace("ws", "Lead", "proj", "local", files.tempDir(), registry, {
    onNewMessage: () => {},
    onStreamEvent: () => {},
    onMessageDone: () => {},
    ...callbacks,
  });
  const agent = ws.addAgent("A", model, "", "", { backend: "pi" });
  const agentMsgs = () => ws.getMessages().filter((m) => m.kind === "agent");
  return { ws, session, agent, registry, agentMsgs };
}

it("refreshes the root clock when only foreground child activity time changes", async () => {
  const h = piHarness(files);
  const onAgentUpdated = vi.fn<NonNullable<WorkspaceCallbacks["onAgentUpdated"]>>();
  const { ws } = makeWorkspace({ onAgentUpdated }, h.session);
  await ws.sendMessage("run");
  h.emit(piFrame("agent_start"));
  const frames = piFrames("crash-and-restore").filter((f) => f.toolName === "subagent");
  const update = frames.find((f) => f.type === "tool_execution_update")!;
  h.emit(frames.find((f) => f.type === "tool_execution_start")!);
  h.emit(update);
  const previous = ws.getInfo(false).agents[0].lastStreamAt!;
  const at = previous + 120_001;
  vi.spyOn(Date, "now").mockReturnValue(at);
  const result = update.partialResult as {
    details: { workflowChildren: { children: { activity: { lastActivityAt: number } }[] } };
  };
  result.details.workflowChildren.children[0].activity.lastActivityAt += at - previous;
  onAgentUpdated.mockClear();
  ws.takeChanged();
  h.emit(update);
  const fresh = ws.getInfo(false).agents[0];
  expect(fresh.lastStreamAt).toBe(at);
  expect(onAgentUpdated.mock.calls).toEqual([[ws.id, fresh, true]]);
  expect(ws.hasChanges()).toBe(false);
});

function report(ws: Workspace, agentId: string, text = "report body") {
  const envelope = { inputId: "input", text, reportId: "r1" };
  const worker = { workspaceId: "worker", name: "Worker", role: "worker" } as const;
  return ws.ensureReportQueued(envelope.inputId, agentId, envelope, worker, text);
}

function deferTurn(ws: Workspace, session: StubSession) {
  const result = deferred<SendReceipt>();
  let write!: () => void;
  session.send.mockImplementationOnce((input, hooks) => {
    const { inputId, reportId } = input as PromptEnvelope;
    write = () => hooks?.onBeforeWrite?.(firstWrite({ inputId, reportId }));
    return result.promise;
  });
  const sending = ws.sendMessage("work");
  return {
    ...result,
    sending,
    write: () => write(),
    input: ws.getMessages().find((m) => m.kind === "user")!,
  };
}

it("publishes one slow-start reply whether acceptance or output opens it", async () => {
  vi.useFakeTimers();
  try {
    for (const acceptedFirst of [true, false]) {
      const done = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
      const { ws, session, registry, agentMsgs } = makeWorkspace({ onMessageDone: done });
      const { input, sending, write, resolve } = deferTurn(ws, session);
      const restore = () => {
        const fresh = Workspace.fromState(structuredClone(ws.getState()), registry);
        fresh.settleStartingOnRestore();
        fresh.settlePlainDispatchingOnRestore();
        return fresh.findMessage(input.id)?.status;
      };
      vi.advanceTimersByTime(1_000);
      expect(done.mock.lastCall?.[2]).toBe("starting");
      expect(restore()).toBe("error");
      write();
      expect(restore()).toBe("outcome_unknown");
      expect(agentMsgs()).toEqual([]);
      expect(toWireMessage(input)).toMatchObject({
        status: "dispatching",
        pendingDelivery: "starting",
      });
      expect(done.mock.lastCall?.[5]?.pendingDelivery).toBe("starting");
      session.isRunning = true;
      const accept = () => session.emit("user_message_accepted", { inputId: input.id });
      const reply = () => session.emit("event", { kind: "text_delta", content: "answer" });
      for (const frame of acceptedFirst ? [accept, reply] : [reply, accept]) frame();
      resolve({ disposition: "started" });
      await sending;
      expect(input).toMatchObject({ status: "done" });
      expect(input.pendingDelivery).toBeUndefined();
      expect(agentMsgs().map((m) => m.content)).toEqual(["answer"]);
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "retires a stopped dispatch without a ghost reply (written=%s)",
  async (written) => {
    const { ws, session, agentMsgs } = makeWorkspace();
    const { input, write, reject, sending } = deferTurn(ws, session);
    session.isRunning = true;
    if (written) write();
    if (written) ws.abortAll();
    else await ws.interruptAll();
    expect(input.status).toBe(written ? "outcome_unknown" : "error");
    expect(() => write()).toThrow("Prompt dispatch cancelled");
    reject(new Error("late transport error"));
    await sending;
    expect(agentMsgs()).toEqual([]);
    expect(ws.isIdle).toBe(true);
  },
);

it("rolls back a report on failed save and flushes history before recording cancellation", () => {
  let fail = true;
  const order: string[] = [];
  const { ws, agent } = makeWorkspace({
    onSaveNow: () => {
      if (fail) throw new Error("disk full");
      order.push("saved");
    },
    onReportDeliveryState: (id, state) => order.push(`${id}:${state}`),
  });
  expect(() => report(ws, agent.id)).toThrow("disk full");
  expect(ws.findMessage("input")).toBeUndefined();
  expect(ws.takeChanged().has("input")).toBe(false);
  fail = false;
  report(ws, agent.id);
  order.length = 0;
  expect(ws.cancelQueued("input")).toBe(true);
  expect(order).toEqual(["saved", "r1:error"]);
});

it.each(["before write", "busy", "started", "unknown"] as const)(
  "isolates a native wake from a worker report (%s)",
  async (receipt) => {
    const h = piHarness(files, { holdPromptReply: true });
    const states: string[] = [];
    const { ws, agent } = makeWorkspace(
      { onReportDeliveryState: (_, state) => states.push(state) },
      h.session,
    );
    const text = "[agent-team:report:r1]\nFinished: worker report";
    const row = report(ws, agent.id, text);
    await h.session.ensureStarted();
    ws.dequeueNext(agent.id);
    const c = h.clients[0];
    const prompts = () => c.wire.filter((f) => f.type === "prompt");
    const written = receipt !== "before write";
    if (written) await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const wake = piFrames("pi-subagents-async");
    for (const frame of wake.slice(wake.map((f) => f.type).lastIndexOf("agent_start"))) {
      if (frame.type === "response") continue;
      if (frame.type === "agent_settled" && receipt === "busy")
        c.event({
          ...piReply("prompt"),
          id: prompts()[0].id,
          success: false,
          error:
            "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        });
      if (frame.type === "agent_settled" && receipt === "unknown") {
        c.respond(prompts()[0], {});
        break;
      }
      c.event(frame);
    }
    expect(row.status).toBe(written ? "dispatching" : "starting");
    expect(states).toEqual(written ? ["dispatching"] : []);
    if (receipt === "unknown") {
      await vi.waitFor(() => expect(row.status).toBe("outcome_unknown"));
      await h.session.ensureStarted();
      expect(h.clients).toHaveLength(2);
      expect(
        h.clients.flatMap((client) => client.wire.filter((f) => f.type === "prompt")),
      ).toHaveLength(1);
      return;
    }
    await vi.waitFor(() => expect(prompts()).toHaveLength(receipt === "busy" ? 2 : 1));
    c.event({ ...piReply("prompt"), id: prompts().at(-1)!.id });
    c.event(piFrame("agent_start"));
    c.event(capturedUserEnd(text));
    c.event(piFrame("agent_settled"));
    expect(row.status).toBe("done");
    expect(states).toEqual([
      ...(written ? ["dispatching"] : []),
      ...(receipt !== "started" ? ["enqueued", "dispatching"] : []),
      "sent_to_pi",
      "settled",
    ]);
  },
);

it("rejects a symlinked notes base directory escaping the project", () => {
  const projectDir = files.tempDir();
  const outsideDir = files.tempDir();
  fs.writeFileSync(path.join(outsideDir, "secret.md"), "top-secret");
  const symlinkNotes = path.join(projectDir, "notes");
  fs.symlinkSync(outsideDir, symlinkNotes);

  expect(() => listNotes(symlinkNotes)).toThrow(/symbolic link/i);
  expect(() => readNote(symlinkNotes, "secret")).toThrow(/symbolic link/i);
  expect(() => writeNote(symlinkNotes, "leak", "payload", null)).toThrow(/symbolic link/i);
});

function makeLead(session: PiSession) {
  const { registry, create } = setupProjects();
  vi.spyOn(registry.get("local")!, "createSession").mockReturnValue(session);
  const { lead: ws } = create("Lead");
  return { ws, agentId: [...ws.agents.keys()][0] };
}

const failedRetry = piFrames("messages/retry-failed");
const failedAssistant = failedRetry.find(
  (f) => f.type === "message_end" && f.message?.stopReason === "error",
)!;
const incident =
  "Antigravity ACP error -32603: Internal error: ('Connection aborted.', ConnectionAbortedError(10053, '你的主机中的软件中止了一个已建立的连接。'))";

function acpHarness(provider: PiProviderAdapter, id = "gemini-4-neon", variant?: string) {
  const startupModel = { provider: "antigravity-acp", id };
  return piHarness(files, {
    startupModel,
    models: [
      { ...startupModel, ...(variant && { reasoning: true, thinkingLevelMap: { high: variant } }) },
    ],
    options: { provider, env: { AGY_ACP_BIN: process.execPath, AGY_ACP_CCPA_BASE_URL: undefined } },
  });
}

const stream = "streamGenerateContent";
const models = "fetchAvailableModels";
const gate = `${stream} failed: HTTP 502`;
const breaker = `${models} failed: HTTP 503`;
it.each([
  ["Windows connection abort", stream, incident, undefined, true],
  ["Stop after connection abort", stream, incident],
  ["Stop after local proxy error", stream, gate, "pre_header_eof"],
  ["final breaker", models, breaker, "circuit_breaker", true],
  ["final transport", stream, gate, "pre_header_eof", true],
  ["stale stream", stream, gate],
  ["breaker while probing", stream, `${stream} failed: HTTP 503`, "circuit_breaker", true],
  [
    "breaker superseded by streaming headers",
    stream,
    "Antigravity ACP session/prompt timed out: no progress for 1000ms",
  ],
  ["stale metadata", models, breaker],
  ["different operation", "retrieveUserQuotaSummary", gate, "pre_header_eof"],
  ["401 after 502", stream, `${stream} failed: HTTP 401`],
  ["cancelled backoff", stream, "Retry cancelled"],
  ["unclassified upstream", stream, gate, "upstream_error"],
  ["unclassified handler", stream, gate, "proxy_error"],
  ["bare 503", models, "HTTP 503 Service Unavailable"],
  ["final 403", models, `${models} failed: HTTP 403`, "circuit_breaker"],
  ["final quota", stream, `${gate}: 429 quota exceeded`, "pre_header_eof"],
  ["final certificate", stream, `${gate}: certificate verification failed`, "pre_header_eof"],
  ["newer error", stream, `${stream} failed: authentication denied`, "pre_header_eof"],
] as const)(
  "uses only the final ACP proxy evidence for Lead recovery (%s)",
  async (scenario, operation, error, errorClass?: string, recover?: boolean) => {
    const model = "gemini-4-hydrogen";
    const { provider, observe } = privateAcpRoute();
    const { session, emit, done } = acpHarness(provider, model);
    const { ws, agentId } = makeLead(session);
    const assistant = { ...failedAssistant.message, model, provider: "antigravity-acp" };
    const failed = (errorMessage: string) =>
      emit({ ...failedAssistant, message: { ...assistant, errorMessage } });
    const proxyError = (errorClass: string): ProxyFailure => ({
      kind: "proxy_error",
      operation,
      model,
      attempts: 2,
      errorClass,
      ...(errorClass === "circuit_breaker"
        ? { status: 503, retryAfterMs: 15000 }
        : { status: 502 }),
    });
    await ws.sendMessage("work");
    emit(piFrame("agent_start"));
    emit(capturedUserEnd("work"));
    const prior = proxyError(operation === models ? "circuit_breaker" : "pre_header_eof");
    observe(operation)(prior);
    const late = observe(operation);
    failed(`${operation} failed: HTTP ${prior.status}`);
    emit(failedRetry.find((f) => f.type === "agent_end")!);
    emit(failedRetry.find((f) => f.type === "auto_retry_start")!);
    late(prior);
    if (error !== "Retry cancelled") {
      emit(piFrame("agent_start"));
      emit(piFrame("message_start", { role: "assistant" }));
      if (errorClass) observe(operation)(proxyError(errorClass));
      if (
        scenario === "breaker while probing" ||
        scenario === "breaker superseded by streaming headers"
      ) {
        if (!errorClass) observe(stream)(proxyError("circuit_breaker"));
        const probe = observe(stream);
        probe({ kind: "probing", model });
        if (scenario === "breaker superseded by streaming headers")
          probe({ kind: "streaming", model });
      }
      if (scenario === "401 after 502") observe(stream)({ kind: "rejected", model, status: 401 });
      failed(scenario === "newer error" ? gate : error);
    }
    emit({ ...failedRetry.find((f) => f.type === "auto_retry_end")!, finalError: error });
    const stop = scenario.startsWith("Stop");
    const stopping = stop && ws.interruptAgent(agentId);
    emit(
      (stop ? piFrames("interrupt-abort") : failedRetry).find((f) => f.type === "agent_settled")!,
    );
    await stopping;
    const diagnosed = (recover && errorClass) || scenario.startsWith("unclassified");
    const terminal = done.mock.lastCall?.[0];
    expect(terminal).toMatchObject(
      stop
        ? { kind: "result", interrupted: true }
        : {
            kind: "error",
            content: diagnosed ? (expect.stringContaining("YAAT") as unknown) : error,
          },
    );
    if (recover) expect(terminal).toHaveProperty("networkFailure", true);
    else expect(terminal).not.toHaveProperty("networkFailure");
    expect(ws.isNetworkWaiting(agentId)).toBe(Boolean(recover));
    expect(ws.leadOutage?.phase).toBe(recover ? "waiting" : undefined);
    if (stop && errorClass) {
      emit(piFrame("agent_start")); // Autonomous wake: no new prompt and no proxy request.
      failed(error);
      emit(piFrame("agent_settled"));
      expect(done.mock.lastCall?.[0]).toMatchObject({ kind: "error", content: error });
      expect(done.mock.lastCall?.[0]).not.toHaveProperty("networkFailure");
      expect(ws.leadOutage).toBeUndefined();
    }
  },
);

const acpFrames = piFrames("antigravity-acp-turn");
const acpFinal = acpFrames.find(
  (f) => f.type === "message_end" && f.message?.stopReason === "stop",
)!;
const refusal = "Request contains an invalid argument.";

it("does not open a Lead network recovery after the one ACP replay fails locally", async () => {
  const model = { provider: "antigravity-acp", id: String(acpFinal.message?.model) };
  const route = privateAcpRoute();
  const h = piHarness(files, {
    startupModel: model,
    models: [model],
    options: {
      provider: route.provider,
      env: { AGY_ACP_BIN: process.execPath, AGY_ACP_CCPA_BASE_URL: undefined },
    },
  });
  const { ws, agentId } = makeLead(h.session);
  await ws.sendMessage("A");
  h.emit(piFrame("agent_start"));
  h.emit(capturedUserEnd("A"));
  route.observe(stream)({ kind: "rejected", model: model.id, status: 502 });
  h.emit({ ...acpFinal, message: { ...acpFinal.message, content: [] } });
  h.emit(piFrame("agent_settled"));
  await vi.waitFor(() =>
    expect(h.clients[1]?.wire).toContainEqual(
      expect.objectContaining({ type: "prompt", message: "A" }),
    ),
  );

  const retry = h.clients[1];
  retry.event(piFrame("agent_start"));
  retry.event(capturedUserEnd("A"));
  route.observe(stream)({ kind: "response", model: model.id, limited: false });
  retry.event({
    ...acpFinal,
    message: {
      ...acpFinal.message,
      content: [
        { type: "text", text: "Agent execution error: dial tcp 127.0.0.1:54667: i/o timeout" },
      ],
    },
  });
  retry.event(piFrame("agent_settled"));
  expect(ws.isNetworkWaiting(agentId)).toBe(false);
  expect(ws.leadOutage).toBeUndefined();
  expect(ws.messages.at(-1)?.events?.at(-1)?.content).toContain("no further retry");
});

// Resume the captured ACP turn at the model wait after its first tool result.
async function startAcpTurn(
  proxy: Awaited<ReturnType<typeof proxyFixture>>["proxy"],
  callbacks: Partial<WorkspaceCallbacks>,
  model = "gemini-4-neon",
  variant?: string,
) {
  const h = acpHarness(new PiProviderAdapter(proxy), model, variant);
  const { ws } = makeWorkspace(callbacks, h.session, `antigravity-acp/${model}`);
  await ws.sendMessage("work");
  const start = acpFrames.findIndex((f) => f.type === "agent_start");
  acpFrames.slice(start, acpFrames.findIndex((f) => f.type === "turn_end") + 2).forEach(h.emit);
  return { ws, ...h, url: h.factory.mock.calls[0][0].env!.AGY_ACP_CCPA_BASE_URL! };
}

it("shows transport retries through recovery without mistaking them for model progress", async () => {
  let time = 0;
  vi.spyOn(performance, "now").mockImplementation(() => time);
  vi.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000 + time);
  const dial = vi.fn<http.RequestListener>((_, res) => res.end());
  const { proxy } = await proxyFixture(dial);
  let live!: ClientMessage;
  const banners: string[] = [];
  const { ws, session, emit, url } = await startAcpTurn(proxy, {
    onNewMessage: (_, m) => {
      if (m.kind === "agent") live = structuredClone(toWireMessage(m));
    },
    onStreamEvent: (...args) => {
      const { event, streamAt, retryLabel } = streamEventFrame(...args);
      live = applyEventsToMessage(live, [structuredClone(event)]);
      if (event.kind === "retry") {
        expect(streamAt).toBeUndefined();
        expect(retryLabel).toBe(event.content || null);
        banners.push(event.content);
      }
    },
  });
  const clocks = () => [live.waitingSince, ws.getInfo(false).agents[0].lastStreamAt];
  const initial = clocks();
  expect(initial).toEqual([expect.any(Number), expect.any(Number)]);
  const check = (expected?: RegExp) => {
    const label = ws.getInfo(false).agents[0].retryLabel;
    expect(banners.splice(0)).toEqual(expected ? [expect.stringMatching(expected)] : []);
    expect(live.events?.filter((e) => e.kind === "retry").map((e) => e.content)).toEqual(
      label ? [label] : [],
    );
    expect(summarizeMessage(live as Message)).toEqual(
      workspaceMessagesFrame(ws, null, 1).messages.at(-1),
    );
    expect(clocks()).toEqual(initial);
  };
  const post = (key = "turn", model = "gemini-4-neon", route = url) =>
    postOp(route, stream, { model, key });
  const hold = async (key: string) => {
    const upstream = deferred<http.ServerResponse>();
    dial.mockImplementationOnce((_, res) => upstream.resolve(res));
    const reply = post(key);
    return { res: await upstream.promise, reply };
  };
  const old = await hold("old");
  time += 600_000;
  expect(session.isRunning).toBe(true);
  check();
  const drop: http.RequestListener = (req) => req.socket.destroy();
  dial.mockImplementationOnce(drop).mockImplementationOnce(drop);
  vi.mocked(delay).mockClear().mockResolvedValueOnce(undefined);
  const failure = await post();
  expect(delay).toHaveBeenCalledOnce();
  expect(failure.status).toBe(502);
  expect(await failure.json()).toEqual({ error: "pre_header_eof" });
  check(/502/);
  for (const delay of [4000, 7766]) {
    time += delay;
    await expectPaused(await post(), 615_000 - time, 2);
    check(/paused.*503/);
  }
  expect((await post("turn", "gemini-4-neon", proxy.url)).status).toBe(503);
  expect(dial).toHaveBeenCalledTimes(3); // older request + two failed dials, no blocked dials
  expect((await post("sidecar", "gemini-2.5-flash-lite")).status).toBe(200);
  check();
  time += 15046;
  const probe = await hold("turn");
  check(/reconnecting/);
  expect((await post("turn", "gemini-4-neon", proxy.url)).status).toBe(503);
  expect(dial).toHaveBeenCalledTimes(5);
  probe.res.writeHead(429).flushHeaders();
  expect((await probe.reply).status).toBe(429);
  const next = await hold("turn"); // A 429 header admits the next normal request before its body finishes.
  check();
  next.res.write("data: {}\n\n");
  expect((await next.reply).status).toBe(200);
  check(/^$/); // Streaming clears the notice before EOF or any Pi output.
  next.res.end();
  probe.res.end();
  old.res.destroy(); // A stale primary failure after recovery cannot reopen the banner.
  expect((await old.reply).status).toBe(502);
  check();
  emit(piFrame("auto_retry_start"));
  check(/^Retrying/);
  expect((await post()).status).toBe(200);
  check();
  const late = await hold("late");
  emit(acpFinal);
  emit(piFrame("agent_settled"));
  const settled = structuredClone(ws.getMessages());
  time += 240_000;
  late.res.destroy();
  expect((await late.reply).status).toBe(502);
  expect(ws.getMessages()).toEqual(settled);
});

it.each([
  "carry on",
  "replay",
  "second failure",
  "unconfirmed",
  "stop",
  "interrupt",
  "outage",
  "scheduled",
  "delayed decoder",
  "empty cut twice",
  "upstream cut",
  "terminal then cut",
  "unobservable retry",
  "unresolved tool",
])("fences queued B on swallowed ACP error: %s", async (scenario) => {
  const base = files.tempDir();
  vi.stubEnv("HOME", base);
  fs.writeFileSync(path.join(base, "config.toml"), "");
  const route = privateAcpRoute();
  const cut = [
    "upstream cut",
    "terminal then cut",
    "unobservable retry",
    "unresolved tool",
  ].includes(scenario);
  const partial = "The first half of the reply";
  const received = deferred();
  const bytes = `data: ${JSON.stringify({
    response: {
      candidates: [
        {
          content: {
            parts: [
              {
                text: partial,
                thoughtSignature: "x".repeat(scenario === "unobservable retry" ? 2 ** 20 : 145000),
              },
            ],
          },
          ...(scenario === "terminal then cut" && { finishReason: "STOP" }),
        },
      ],
    },
  })}\n\n`;
  if (cut) {
    const { proxy } = await proxyFixture(
      (_req, res) => {
        res.write(bytes);
        void received.promise.then(() => res.destroy());
      },
      { baseDir: base },
    );
    route.registerSession.mockImplementation((...args) => proxy.registerSession(...args));
  }
  const model = "gemini-4-neon";
  const h = acpHarness(route.provider, model);
  vi.spyOn(LocalHost.prototype, "restoreSession").mockReturnValue(h.session);
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
  const state = makeWorkspace().ws.getState();
  saveWorkspace(base, state);
  saveIndex(base, [state.id]);
  closeHistory(base);
  await using live = await startSeededServer(base);
  const ws = live.server["workspaces"].get(state.id)!;
  live.send({ type: "open_workspace", workspaceId: ws.id });
  await live.next("workspace_messages");
  const original = scenario === "scheduled" ? "[Scheduled follow-up]\nA" : "A";
  if (scenario === "scheduled") {
    live.server["schedules"].create({
      workspaceId: ws.id,
      text: "A",
      trigger: { kind: "once", runAt: Date.now() + 20 },
      createdBy: "user",
    });
    await vi.waitFor(() => expect(h.clients[0]?.wire.some((f) => f.type === "prompt")).toBe(true));
  } else await ws.sendMessage(original);
  const first = h.clients[0];
  const fence = deferred();
  const isolation = vi.spyOn(first.rpc, "isolateAcp").mockImplementation(async () => {
    await fence.promise;
    await first.rpc.shutdown();
  });
  try {
    const prompts = () =>
      h.clients.flatMap((c) =>
        c.wire.filter((f) => f.type === "prompt").map((f) => String(f.message)),
      );
    const fail = async (index: number) => {
      const decoded = deferred(),
        observe = route.observe(stream);
      const decoding = scenario === "delayed decoder";
      const evidence = () =>
        observe({
          kind: "rejected",
          model,
          status: 400,
          streamMessage: refusal,
        });
      if (cut) {
        if (scenario === "unobservable retry") observe({ kind: "rejected", model, status: 403 });
        const { url } = registration;
        const res = await postOp(url, stream, { model });
        const reader = res.body!.getReader();
        let size = 0;
        while (size < bytes.length) size += (await reader.read()).value!.length;
        received.resolve();
        await expect(reader.read()).rejects.toThrow();
        // This callback belongs to an older request on the same primary model.
        if (scenario === "terminal then cut") observe({ kind: "interrupted", model });
      } else if (scenario === "empty cut twice") observe({ kind: "interrupted", model });
      else if (decoding) observe({ kind: "decoding", model, drained: decoded.promise });
      else evidence();
      const event = h.clients[index].event;
      event({
        ...acpFinal,
        message: {
          ...acpFinal.message,
          content: [
            { type: "text", text: cut ? partial : scenario === "empty cut twice" ? "" : refusal },
          ],
        },
      });
      const stop = scenario === "interrupt" && ws.interruptAll();
      event(piFrame("agent_settled"));
      if (decoding) {
        expect(h.done).not.toHaveBeenCalled();
        evidence();
        decoded.resolve();
        await Promise.resolve();
      }
      await stop;
    };
    h.emit(piFrame("agent_start"));
    h.emit(capturedUserEnd(original));
    const tool = acpFrames.find((f) => f.type === "tool_execution_start")!;
    if (scenario === "unresolved tool") h.emit(tool);
    if (scenario === "carry on" || scenario === "upstream cut") {
      const from = acpFrames.findIndex(
        (f) => f.type === "message_start" && f.message?.role === "assistant",
      );
      acpFrames.slice(from, acpFrames.findIndex((f) => f.type === "turn_end") + 1).forEach(h.emit);
      h.emit(piFrame("message_start", { role: "assistant" }));
    }
    await ws.sendMessage("B");
    const registration = route.registerSession.mock.results[0].value as ReturnType<
      typeof route.registerSession
    >;
    const retire = vi.spyOn(registration, "dispose");
    if (scenario === "outage")
      ws.leadOutage = {
        phase: "held",
        id: "outage",
        agentId: state.agents[0].id,
        started: 0,
        deadline: 0,
        next: 0,
        attempts: 1,
        supersedes: [],
        retainedReports: [],
        reason: "network",
      };
    await fail(0);
    if (["terminal then cut", "unobservable retry"].includes(scenario)) {
      await vi.waitFor(() => expect(prompts()).toEqual([original, "B"]));
      expect(retire).not.toHaveBeenCalled();
      expect(isolation).not.toHaveBeenCalled();
      expect(ws.messages.find((m) => m.content === partial)?.status).toBe("done");
      expect(h.clients).toHaveLength(1);
      return;
    }
    expect(retire).toHaveBeenCalledOnce();
    ws.dequeueNext(state.agents[0].id);
    h.emit(tool);
    expect(prompts()).toEqual([original]);
    if (scenario === "interrupt" || scenario === "outage") {
      expect(h.done.mock.lastCall?.[0]).toMatchObject(
        scenario === "interrupt" ? { kind: "result", interrupted: true } : { kind: "error" },
      );
      expect(ws.lastResult).toBe(scenario === "interrupt" ? undefined : "failed");
      fence.resolve();
      await vi.waitFor(() => expect(h.session.dispatchBlocked).toBe(false));
      ws.dequeueNext(state.agents[0].id);
      expect(prompts()).toEqual(scenario === "outage" ? [original] : [original, "B"]);
      return;
    }
    const fresh = await connectClient(live.port);
    const snapshot = async () => {
      fresh.send({ type: "open_workspace", workspaceId: ws.id });
      return (await fresh.next("workspace_messages")).messages as Message[];
    };
    const rows = await snapshot(),
      a = rows.find((m) => m.status === "error")!,
      b = rows.find((m) => m.content === "B")!;
    expect(b.status).toBe("queued");
    expect(live.all("new_message").map((f) => f.message)).toContainEqual(
      expect.objectContaining({ id: b.id, status: b.status, queuedFor: b.queuedFor }),
    );
    if (scenario === "empty cut twice") expect(a.content).toBe("");
    else expect(a.content).toContain(cut ? partial : refusal);
    expect(a.events?.filter((e) => e.kind === "tool_use")).toHaveLength(
      scenario === "carry on" || cut ? 1 : 0,
    );
    expect(live.all("message_done").find((f) => f.messageId === a.id)).toMatchObject({
      status: a.status,
      content: a.content,
    });
    const banner = a.events!.find((e) => e.kind === "error")!;
    expect(
      live
        .all("stream_event")
        .filter((f) => f.messageId === a.id)
        .map((f) => f.event),
    ).toContainEqual(expect.objectContaining({ kind: "error", content: banner.content }));
    expect(h.done.mock.lastCall?.[0]).not.toHaveProperty("networkFailure");
    if (scenario === "unconfirmed") {
      await ws.interruptAll();
      fence.reject(Error("old group still alive"));
      await vi.waitFor(() => expect(ws.messages.at(-1)?.content).toContain("queue is held"));
      ws.dequeueNext(state.agents[0].id);
      expect(prompts()).toEqual([original]);
      expect(historyOf(base).load(ws.id).at(-1)?.content).toContain("queue is held");
      return;
    }
    if (scenario === "stop") await ws.interruptAll();
    fence.resolve();
    await vi.waitFor(() => expect(prompts()).toHaveLength(2));
    if (scenario === "unresolved tool") {
      expect(banner.content).toContain("Verify its effects");
      expect(a.events?.find((e) => e.kind === "tool_use")).not.toHaveProperty("toolResult");
      expect(prompts()).toEqual([original, "B"]);
      return;
    }
    if (scenario === "stop") {
      expect(prompts()).toEqual(["A", "B"]);
      return;
    }
    const retry = prompts()[1];
    if (scenario === "carry on" || cut) expect(retry).toContain("Do not repeat completed actions");
    else expect(retry).toBe(original);
    const resuming = await snapshot();
    expect(resuming.find((m) => m.id === b.id)?.status).toBe("queued");
    expect(live.all("message_done").some((f) => f.messageId === b.id)).toBe(false);
    const notice = resuming.find((m) => m.content.startsWith("↻"))!;
    expect(live.all("new_message").map((f) => f.message)).toContainEqual(notice);
    const second = h.clients[1];
    second.event(piFrame("agent_start"));
    second.event(capturedUserEnd(retry));
    if (["second failure", "empty cut twice"].includes(scenario)) await fail(1);
    else {
      second.event(acpFinal);
      second.event(piFrame("agent_settled"));
    }
    await vi.waitFor(() => expect(prompts()).toEqual([original, retry, "B"]));
    // Deliver a late old-generation frame while B is actually running.
    first.rpc.emit(
      "event",
      acpFrames.find((f) => f.type === "tool_execution_end")!,
    );
    first.rpc.emit("event", tool);
    const last = h.clients.at(-1)!;
    last.event(piFrame("agent_start"));
    last.event(capturedUserEnd("B"));
    last.event(acpFinal);
    last.event(piFrame("agent_settled"));
    const ended = await snapshot();
    expect(ended.find((m) => m.id === a.id)).toEqual(a);
    expect(
      ended
        .filter((m) => m.replyTo === b.id)
        .map((m) => m.events?.filter((e) => e.kind === "tool_use" || e.kind === "tool_result")),
    ).toEqual([[]]);
    if (["second failure", "empty cut twice"].includes(scenario))
      expect(
        ended.flatMap((m) => m.events ?? []).some((e) => e.content.includes("no further retry")),
      ).toBe(true);
  } finally {
    received.resolve();
    fence.resolve();
  }
});

it("keeps private dispatch data out of wire messages", () => {
  const wire = toWireMessage({
    id: "m1",
    kind: "user",
    agentId: null,
    content: "hi",
    timestamp: 1,
    status: "queued",
    queuedEnvelope: { inputId: "m1", text: "secret prompt" },
    dispatchAttempt: firstWrite({ inputId: "m1" }, 1),
  });
  expect("queuedEnvelope" in wire).toBe(false);
  expect("dispatchAttempt" in wire).toBe(false);
});

it.each([
  [401, "rejected"],
  [403, "rejected"],
  [403, "quota endpoint"],
  [400, "different request model"],
  [401, "different reply model"],
  [404, "cumulative usage"],
  [502, "primary retry"],
  [200, "sidecar fails"],
  [504, "sidecar succeeds"],
  [401, "tool call"],
  [200, "stream error"],
  [200, "stream recovered"],
  [200, "different final text"],
] as const)(
  "projects ACP HTTP %i (%s) through the proxy, terminal and snapshot",
  async (status, scenario) => {
    let upstreamStatus: number = status;
    let body = ["stream error", "stream recovered", "different final text"].includes(scenario)
      ? `data: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"${refusal}"}}\n\n`
      : "";
    const { proxy } = await proxyFixture(
      (req, res) => {
        if (req.url?.endsWith(":fetchAvailableModels")) req.socket.destroy();
        else if (upstreamStatus === 200)
          res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(body));
        else res.writeHead(upstreamStatus).end(body);
      },
      { maxRetries: 0 },
    );
    const model = scenario.startsWith("sidecar") ? "gemini-4-hydrogen" : "gemini-4-neon";
    const variant = model + "-high";
    const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>(),
      onRateLimit = vi.fn();
    const { ws, url, emit } = await startAcpTurn(
      proxy,
      { onMessageDone, onRateLimit },
      model,
      variant,
    );
    const op = scenario === "quota endpoint" ? models : stream;
    const request = async (model: string, code: number) => {
      upstreamStatus = code;
      const response = await postOp(url, op + "?alt=sse", { model });
      expect(response.status).toBe(code);
      expect(await response.text()).toBe(body);
    };
    await request(scenario === "different request model" ? "other" : variant, status);
    if (scenario === "primary retry" || scenario === "stream recovered") {
      body = "";
      await request(model, 200);
    }
    if (scenario === "sidecar fails") await request("gemini-4-hydrogen-sonar", 404);
    if (scenario === "sidecar succeeds") await request("gemini-2.5-flash-lite", 200);
    if (scenario === "rejected")
      expect(
        (await fetch(`${url}/v1internal:fetchAvailableModels`, { method: "POST" })).status,
      ).toBe(502);
    // Use the ACP recording's completed assistant and toolCall envelopes. Vary
    // only the refusal and the evidence being tested, never infer from its text.
    const text = scenario.startsWith("stream ")
      ? refusal
      : status === 404
        ? "Requested entity was not found."
        : "User location is not supported for the API use.";
    const tool = acpFrames.find(
      (f) => f.type === "message_end" && f.message?.stopReason === "toolUse",
    )!;
    const content = scenario === "tool call" ? tool.message!.content : [{ type: "text", text }];
    emit(piFrame("message_start", { role: "assistant" }));
    emit({
      ...acpFinal,
      message: {
        ...acpFinal.message,
        model: scenario === "different reply model" ? "other" : model,
        content,
        usage: { input: 47079, output: 11606, reasoning: 4166, totalTokens: 58685 },
      },
    });
    emit(piFrame("agent_settled"));
    const failed = ["rejected", "cumulative usage", "sidecar succeeds", "stream error"].includes(
      scenario,
    );
    const reply = ws.getInfo().messages.find((m) => m.kind === "agent")!;
    const done = onMessageDone.mock.calls.filter(([, id]) => id === reply.id);
    expect(reply.status).toBe(failed ? "error" : "done");
    expect(done.map((args) => args.slice(2, 5))).toEqual([
      [reply.status, reply.content, reply.events],
    ]);
    expect(onRateLimit).not.toHaveBeenCalled();
    if (failed)
      expect(reply.events?.find((e) => e.kind === "error")?.content).toBe(
        scenario === "stream error"
          ? "Antigravity ACP stream interrupted (API 400 inside HTTP 200)."
          : `Antigravity ACP request failed (HTTP ${status}).`,
      );
  },
);
