import { deferred } from "./helpers/async";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { listNotes, readNote, writeNote } from "../../src/project/notes";
import { type PiSession } from "../../src/session/pi";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import type { ProxyFailure } from "../../src/acp-proxy/limit-evidence";
import { startCcpaProxy } from "../../src/acp-proxy/proxy";
import type { HostSessionHandle } from "../../src/session/host";
import type {
  DispatchAttempt,
  PromptEnvelope,
  SendReceipt,
  SessionState,
} from "../../src/session/types";
import { toWireMessage } from "../../src/workspace/summary";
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

function makeWorkspace(callbacks: Partial<WorkspaceCallbacks> = {}, pi?: PiSession) {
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
  const agent = ws.addAgent("A", "mock/test", "", "", { backend: "pi" });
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
    const startupModel = { provider: "antigravity-acp", id: model };
    const { provider, observe } = privateAcpRoute();
    const { session, emit, done } = piHarness(files, {
      startupModel,
      models: [startupModel],
      options: {
        provider,
        env: { AGY_ACP_BIN: process.execPath, AGY_ACP_CCPA_BASE_URL: undefined },
      },
    });
    const { ws, agentId } = makeLead(session);
    const assistant = { ...failedAssistant.message, model, provider: startupModel.provider };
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
] as const)(
  "projects ACP HTTP %i (%s) through the proxy, terminal and snapshot",
  async (status, scenario) => {
    let upstreamStatus: number = status;
    const origin = http.createServer((req, res) => {
      if (req.url?.endsWith(":fetchAvailableModels")) req.socket.destroy();
      else res.writeHead(upstreamStatus).end();
    });
    const port = await listenOnLoopback(origin);
    files.cleanup.push(() => closeLoopback(origin));
    const proxy = await startCcpaProxy({
      baseDir: files.tempDir(),
      upstreamUrl: `http://127.0.0.1:${port}`,
      maxRetries: 0,
    });
    files.cleanup.push(() => proxy.close());
    const model = scenario.startsWith("sidecar") ? "gemini-4-hydrogen" : "gemini-4-neon";
    const variant = model + "-high";
    const startupModel = { provider: "antigravity-acp", id: model };
    const h = piHarness(files, {
      startupModel,
      models: [{ ...startupModel, reasoning: true, thinkingLevelMap: { high: variant } }],
      options: {
        provider: new PiProviderAdapter(proxy),
        env: { AGY_ACP_BIN: process.execPath, AGY_ACP_CCPA_BASE_URL: undefined },
      },
    });
    const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
    const onRateLimit = vi.fn();
    const { ws } = makeWorkspace({ onMessageDone, onRateLimit }, h.session);
    await ws.sendMessage("work");
    const frames = piFrames("antigravity-acp-turn");
    const start = frames.findIndex((f) => f.type === "agent_start");
    const toolEnd = frames.findIndex((f) => f.type === "turn_end");
    for (const frame of frames.slice(start, toolEnd + 2)) h.emit(frame);
    const op = scenario === "quota endpoint" ? "fetchAvailableModels" : "streamGenerateContent";
    const url = h.factory.mock.calls[0][0].env!.AGY_ACP_CCPA_BASE_URL;
    const request = async (model: string, code: number) => {
      upstreamStatus = code;
      const response = await fetch(`${url}/v1internal:${op}?alt=sse`, {
        method: "POST",
        body: JSON.stringify({ model }),
      });
      expect(response.status).toBe(code);
      await response.text();
    };
    await request(scenario === "different request model" ? "other" : variant, status);
    if (scenario === "primary retry") await request(model, 200);
    if (scenario === "sidecar fails") await request("gemini-4-hydrogen-sonar", 404);
    if (scenario === "sidecar succeeds") await request("gemini-2.5-flash-lite", 200);
    if (scenario === "rejected")
      expect(
        (await fetch(`${url}/v1internal:fetchAvailableModels`, { method: "POST" })).status,
      ).toBe(502);
    // Use the ACP recording's completed assistant and toolCall envelopes. Vary
    // only the refusal and the evidence being tested, never infer from its text.
    const end = frames.find((f) => f.type === "message_end" && f.message?.stopReason === "stop")!;
    const refusal =
      status === 404
        ? "Requested entity was not found."
        : "User location is not supported for the API use.";
    const tool = frames.find(
      (f) => f.type === "message_end" && f.message?.stopReason === "toolUse",
    )!;
    const content =
      scenario === "tool call" ? tool.message!.content : [{ type: "text", text: refusal }];
    h.emit(piFrame("message_start", { role: "assistant" }));
    h.emit({
      ...end,
      message: {
        ...end.message,
        model: scenario === "different reply model" ? "other" : model,
        content,
        usage: { input: 47079, output: 11606, reasoning: 4166, totalTokens: 58685 },
      },
    });
    h.emit(piFrame("agent_settled"));
    const failed = ["rejected", "cumulative usage", "sidecar succeeds"].includes(scenario);
    const reply = ws.getInfo().messages.find((m) => m.kind === "agent")!;
    const done = onMessageDone.mock.calls.filter(([, id]) => id === reply.id);
    expect(reply.status).toBe(failed ? "error" : "done");
    expect(done.map((args) => args.slice(2, 5))).toEqual([
      [reply.status, reply.content, reply.events],
    ]);
    expect(onRateLimit).not.toHaveBeenCalled();
    if (failed)
      expect(reply.events?.find((e) => e.kind === "error")?.content).toBe(
        `Antigravity ACP request failed (HTTP ${status}).`,
      );
  },
);
