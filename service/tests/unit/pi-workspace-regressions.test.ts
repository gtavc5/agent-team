import { stubAgy } from "../agy-stub";
import { deferred } from "./helpers/async";
import { proxyFixture, postOp } from "./helpers/ccpa-proxy";
import { RecordingSession } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { listNotes, readNote, writeNote } from "../../src/project/notes";
import { type PiSession } from "../../src/session/pi";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import {
  expandAcpTree,
  identifyAcpRoots,
  parsePosixSnapshot,
  parseWindowsSnapshot,
} from "../../src/session/acp/process-exit";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ccpaObservation, type ProxyFailure } from "../../src/acp-proxy/limit-evidence";
import { LocalHost } from "../../src/session/host";
import { type HostSessionHandle } from "../../src/session/handle";
import { saveWorkspace, saveIndex, closeHistory, historyOf } from "../../src/workspace/state";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import type { Message } from "../../src/workspace/types";
import type { DispatchAttempt, PromptEnvelope, SendReceipt } from "../../src/session/types";
import { summarizeEvent } from "../../src/workspace/summary";
import { decideIsolationResume } from "../../src/workspace/dispatcher";
import { ScheduleStore } from "../../src/workspace/schedule-store";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { type TurnInput } from "../../src/workspace/types";
import { piFrame, piFrames, piReply } from "../snap/pi-wire";
import {
  capturedUserEnd,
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

function makeWorkspace(
  callbacks: Partial<WorkspaceCallbacks> = {},
  pi?: PiSession,
  model = "mock/test",
) {
  const session = Object.assign(new RecordingSession({ backend: "pi", cwd: "." }), {
    sessionId: "fixture",
    send: vi.fn<HostSessionHandle["send"]>(),
    abort() {
      session.isRunning = false;
    },
    interrupt() {
      session.abort();
      return Promise.resolve(true);
    },
  });
  const registry = stubLocalRegistry("local", {
    createSession: () => pi ?? session,
    restoreSession: () => session,
  });
  const ws = new Workspace("ws", "Lead", "proj", "local", files.tempDir(), registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("A", model, "", "", { backend: "pi" });
  const agentMsgs = () => ws.getMessages().filter((m) => m.kind === "agent");
  return { ws, session, agent, registry, agentMsgs };
}

function report(ws: Workspace, agentId: string, text = "report body") {
  const envelope = { inputId: "input", text, reportId: "r1" };
  const worker = { workspaceId: "worker", name: "Worker", role: "worker" } as const;
  return ws.ensureReportQueued(envelope.inputId, agentId, envelope, worker, text);
}

function deferTurn(ws: Workspace, session: ReturnType<typeof makeWorkspace>["session"]) {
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

// Pi append times pace the replay. They cannot establish RPC start times.
it("drains queued reports once without recycling Pi during preflight", async () => {
  // [milliseconds from first persisted report, final line UTF-16 length, multi-byte characters].
  const attempts = [
    [0, 307, 0],
    [439511, 345, 0],
    [498434, 1390, 0],
    [532053, 170, 0],
    [564048, 191, 0],
    [594944, 172, 0],
    [625754, 989, 8],
  ] as const;
  const [start, end] = fs
    .readFileSync(path.join(__dirname, "fixtures/pi-compact-overflow.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string })
    .filter((frame) => frame.type.startsWith("compaction_"));
  const h = piHarness(files, { holdPromptReply: true });
  const { ws, agent } = makeWorkspace({}, h.session);
  await h.session.ensureStarted();
  const client = h.clients[0];
  const prompts = () => client.wire.filter((f) => f.type === "prompt");
  const rows: Message[] = [];
  vi.useFakeTimers();
  try {
    let previous = 0;
    for (const [offset, length, wide] of attempts) {
      await vi.advanceTimersByTimeAsync(offset - previous);
      previous = offset;
      const id = String(rows.length + 1).padStart(36, "0");
      const text = [
        `[agent-team:report:${id}]`,
        "x".repeat(70),
        "",
        "x".repeat(9),
        "",
        "界".repeat(wide).padEnd(length, "x"),
      ].join("\n");
      rows.push(
        ws.ensureReportQueued(
          id,
          agent.id,
          { inputId: id, text, reportId: id },
          { workspaceId: "worker", name: "Worker", role: "worker" },
          text,
        ),
      );
      if (rows.length === 1) {
        ws.dequeueNext(agent.id);
        await vi.waitFor(() => expect(prompts()).toHaveLength(1));
        client.event(start);
      }
    }
    await vi.advanceTimersByTimeAsync(739271 - previous);
    expect(rows.map((r) => r.status)).toEqual(["dispatching", ...Array<string>(6).fill("queued")]);
    client.event(end);
    for (const [index, row] of rows.entries()) {
      await vi.waitFor(() => expect(prompts()).toHaveLength(index + 1));
      const prompt = prompts()[index];
      expect(prompt.message).toContain(row.content);
      client.event({ ...piReply("prompt"), id: prompt.id });
      client.event(piFrame("agent_start"));
      client.event(capturedUserEnd(prompt.message));
      client.event(piFrame("agent_settled"));
      expect(row.status).toBe("done");
    }
    expect(h.clients).toHaveLength(1);
    expect(prompts()).toHaveLength(7);
  } finally {
    vi.useRealTimers();
  }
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
function acpHarness(provider: PiProviderAdapter) {
  const startupModel = { provider: "antigravity-acp", id: "gemini-4-neon" };
  return piHarness(files, {
    startupModel,
    models: [startupModel],
    options: { provider, env: { ...stubAgy(files.tempDir()), AGY_ACP_CCPA_BASE_URL: undefined } },
  });
}

const stream = "streamGenerateContent";
const models = "fetchAvailableModels";
const gate = `${stream} failed: HTTP 502`;
const transportFailure: ProxyFailure = {
  kind: "proxy_error",
  operation: stream,
  model: "gemini-4-neon",
  status: 502,
  attempts: 2,
  errorClass: "pre_header_eof",
};
const failedMessage = {
  ...failedAssistant,
  message: {
    ...failedAssistant.message,
    provider: "antigravity-acp",
    model: transportFailure.model,
    errorMessage: gate,
  },
};
const retryFrame = (type: string) => failedRetry.find((f) => f.type === type)!;

it.each(["confirmed", "unclassified", "stopped"])(
  "updates the Lead outage after an ACP failure (%s)",
  async (mode) => {
    const { provider, observe } = privateAcpRoute();
    const { session, emit, done } = acpHarness(provider);
    const { ws, agentId } = makeLead(session);
    await ws.sendMessage("work");
    emit(piFrame("agent_start"));
    emit(capturedUserEnd("work"));
    emit(failedMessage);
    emit(retryFrame("agent_end"));
    emit(retryFrame("auto_retry_start"));
    emit(piFrame("agent_start"));
    observe(stream)({
      ...transportFailure,
      errorClass: mode === "unclassified" ? "upstream_error" : "pre_header_eof",
    });
    emit(failedMessage);
    emit({ ...retryFrame("auto_retry_end"), finalError: gate });
    const stopping = mode === "stopped" && ws.interruptAgent(agentId);
    emit(
      mode === "stopped"
        ? piFrames("interrupt-abort").find((f) => f.type === "agent_settled")!
        : retryFrame("agent_settled"),
    );
    await stopping;
    expect(ws.isNetworkWaiting(agentId)).toBe(mode === "confirmed");
    expect(ws.leadOutage?.phase).toBe(mode === "confirmed" ? "waiting" : undefined);
    const terminal = done.mock.lastCall?.[0];
    if (mode === "confirmed") expect(terminal).toHaveProperty("networkFailure", true);
    else expect(terminal).not.toHaveProperty("networkFailure");
    if (mode === "stopped") {
      expect(terminal).toMatchObject({ kind: "result", interrupted: true });
      emit(piFrame("agent_start"));
      emit(failedMessage);
      emit(retryFrame("agent_settled"));
      expect(done.mock.lastCall?.[0]).toMatchObject({ kind: "error", content: gate });
      expect(ws.leadOutage).toBeUndefined();
    } else {
      expect(terminal?.kind).toBe("error");
      expect(terminal?.content).toContain("YAAT");
    }
  },
);

it.each(["stale", "cancelled", "new final error"])(
  "drops superseded Pi retry evidence (%s)",
  async (mode) => {
    const { provider, observe } = privateAcpRoute();
    const h = acpHarness(provider);
    await h.session.send("work");
    h.emit(piFrame("agent_start"));
    h.emit(capturedUserEnd("work"));
    const stale = observe(stream);
    stale(transportFailure);
    h.emit(failedMessage);
    h.emit(retryFrame("agent_end"));
    h.emit(retryFrame("auto_retry_start"));
    stale(transportFailure);
    const finalError =
      mode === "cancelled"
        ? "Retry cancelled"
        : mode === "stale"
          ? gate
          : gate + ": authentication denied";
    if (mode !== "cancelled") {
      h.emit(piFrame("agent_start"));
      if (mode === "new final error") observe(stream)(transportFailure);
      h.emit(failedMessage);
    }
    h.emit({ ...retryFrame("auto_retry_end"), finalError });
    h.emit(retryFrame("agent_settled"));
    expect(h.done.mock.lastCall?.[0]).toMatchObject({ kind: "error", content: finalError });
    expect(h.done.mock.lastCall?.[0]).not.toHaveProperty("networkFailure");
  },
);

const acpFrames = piFrames("antigravity-acp-turn");
const acpFinal = acpFrames.find(
  (f) => f.type === "message_end" && f.message?.stopReason === "stop",
)!;
const refusal = "Request contains an invalid argument.";

function acpTurn(provider: PiProviderAdapter) {
  const h = acpHarness(provider);
  const prompts = () =>
    h.clients.flatMap((c) =>
      c.wire.filter((f) => f.type === "prompt").map((f) => String(f.message)),
    );
  const tool = acpFrames.find((f) => f.type === "tool_execution_start")!;
  const ready = (text: string, progress?: "tool" | "completed") => {
    const { event } = h.clients.at(-1)!;
    event(piFrame("agent_start"));
    event(capturedUserEnd(text));
    if (progress === "tool") event(tool);
    if (progress === "completed") {
      const start = acpFrames.findIndex(
        (f) => f.type === "message_start" && f.message?.role === "assistant",
      );
      acpFrames.slice(start, acpFrames.findIndex((f) => f.type === "turn_end") + 1).forEach(event);
      event(piFrame("message_start", { role: "assistant" }));
    }
  };
  const answer = (text: string) =>
    h.clients.at(-1)!.event({
      ...acpFinal,
      message: { ...acpFinal.message, content: [{ type: "text", text }] },
    });
  const settle = () => h.clients.at(-1)!.event(piFrame("agent_settled"));
  const queueBehind = async (ws: Workspace, text: string, progress?: "tool" | "completed") => {
    ready(text, progress);
    const rpc = h.clients[0].rpc;
    const exited = deferred();
    vi.spyOn(rpc, "isolateAcp").mockImplementation(async () => {
      await exited.promise;
      await rpc.shutdown();
    });
    await ws.sendMessage("B");
    return exited;
  };
  return { ...h, prompts, ready, answer, settle, queueBehind, tool };
}

it("waits for decoding at settlement and ignores obsolete request evidence", async () => {
  const route = privateAcpRoute();
  const h = acpTurn(route.provider);
  const model = "gemini-4-neon";
  for (const kind of ["response", "unobserved", "rejected"] as const) {
    await h.session.send("A");
    h.ready("A");
    const stale = route.observe(stream);
    stale({ kind: "rejected", model, status: 403 });
    const current = route.observe(stream);
    const decoded = deferred();
    current({ kind: "decoding", model, drained: decoded.promise });
    h.answer(refusal);
    h.done.mockClear();
    h.settle();
    expect(h.done).not.toHaveBeenCalled();
    current(
      kind === "rejected"
        ? { kind, model, status: 400, streamMessage: refusal }
        : kind === "response"
          ? { kind, model, limited: false }
          : { kind, model },
    );
    route.observe(models)({ ...transportFailure, operation: models });
    stale({ kind: "interrupted", model });
    decoded.resolve();
    await vi.waitFor(() => expect(h.done).toHaveBeenCalledOnce());
    const terminal = h.done.mock.lastCall?.[0];
    if (kind === "rejected")
      expect(terminal).toMatchObject({
        kind: "error",
        content: "Antigravity ACP stream interrupted (API 400 inside HTTP 200).",
      });
    else expect(terminal?.kind).toBe("result");
  }
});

it("chooses the ACP handoff from the accepted input and its effects", () => {
  const input: TurnInput = { id: "A", replies: [] };
  const envelope = { inputId: "A", text: "work" };
  const active = { available: true, repeated: false, progress: false };
  expect(decideIsolationResume(input, envelope, active)).toBe(envelope);
  expect(decideIsolationResume(input, { ...envelope, reportId: "report" }, active)).toBe(
    "continue",
  );
  expect(decideIsolationResume(input, envelope, { ...active, progress: true })).toBe("continue");
  for (const blocked of [
    undefined,
    { ...input, stopped: "user" as const },
    { ...input, finished: true },
    { ...input, recovery: true as const },
  ])
    expect(decideIsolationResume(blocked, envelope, active)).toBeUndefined();
  expect(decideIsolationResume(input, undefined, active)).toBeUndefined();
  expect(decideIsolationResume(input, envelope, { ...active, repeated: true })).toBeUndefined();
  expect(decideIsolationResume(input, envelope, { ...active, available: false })).toBeUndefined();
});

function acpQueue(callbacks: Partial<WorkspaceCallbacks> = {}) {
  const route = privateAcpRoute();
  const h = acpTurn(route.provider);
  const { ws, agent } = makeWorkspace(callbacks, h.session, "antigravity-acp/gemini-4-neon");
  const cut = (text = "") => {
    route.observe(stream)({ kind: "interrupted", model: "gemini-4-neon" });
    h.answer(text);
  };
  return { ...h, ws, agent, cut, observe: route.observe };
}

it("replays a refused scheduled input once and automatically releases B after an empty cut", async () => {
  let now = Date.now();
  const schedules = new ScheduleStore(files.tempDir(), { now: () => now, onWake() {} });
  files.cleanup.push(() => schedules.close());
  const onRateLimit = vi.fn();
  const h = acpQueue({ schedules, onRateLimit });
  schedules.create({
    workspaceId: h.ws.id,
    text: "A",
    trigger: { kind: "once", runAt: now + 1 },
    createdBy: "user",
  });
  now++;
  h.ws.dequeueNext(h.agent.id);
  const original = "[Scheduled follow-up]\nA";
  await vi.waitFor(() => expect(h.prompts()).toEqual([original]));
  const exited = await h.queueBehind(h.ws, original);
  h.observe(stream)({
    kind: "rejected",
    model: "gemini-4-neon",
    status: 400,
    streamMessage: refusal,
  });
  h.answer(refusal);
  h.settle();
  expect(h.ws.messages.find((m) => m.status === "error")?.content).toBe(refusal);
  expect(h.done.mock.lastCall?.[0]).not.toHaveProperty("networkFailure");
  expect(onRateLimit).not.toHaveBeenCalled();
  expect(h.prompts()).toEqual([original]);
  exited.resolve();
  await vi.waitFor(() => expect(h.prompts()).toEqual([original, original]));
  expect(h.ws.messages.find((m) => m.content === "B")?.status).toBe("queued");
  h.ready(original);
  h.cut();
  h.settle();
  expect(h.ws.messages.filter((m) => m.status === "error").at(-1)?.content).toBe("");
  await vi.waitFor(() => expect(h.prompts()).toEqual([original, original, "B"]));
  expect(
    h.ws.messages
      .flatMap((m) => m.events ?? [])
      .some((e) => e.content.includes("no further retry")),
  ).toBe(true);
});

it.each(["before settlement", "during isolation", "unfinished tool"] as const)(
  "dispatches B only after the ACP process exits (%s)",
  async (boundary) => {
    const h = acpQueue();
    await h.ws.sendMessage("A");
    const exit = await h.queueBehind(
      h.ws,
      "A",
      boundary === "unfinished tool" ? "tool" : undefined,
    );
    h.cut(refusal);
    const stopping = boundary === "before settlement" && h.ws.interruptAll();
    h.settle();
    await stopping;
    if (boundary === "during isolation") await h.ws.interruptAll();
    if (boundary === "before settlement") {
      expect(h.done.mock.lastCall?.[0]).toMatchObject({ kind: "result", interrupted: true });
      expect(h.ws.lastResult).toBeUndefined();
    }
    if (boundary === "unfinished tool") {
      const failed = h.ws.messages.find((m) => m.status === "error")!;
      expect(failed.content).toContain(refusal);
      expect(failed.events?.find((e) => e.kind === "error")?.content).toContain(
        "Verify its effects",
      );
      expect(failed.events?.filter((e) => e.kind === "tool_use").map((e) => e.toolResult)).toEqual([
        undefined,
      ]);
    }
    h.ws.dequeueNext(h.agent.id);
    expect(h.prompts()).toEqual(["A"]);
    exit.resolve();
    await vi.waitFor(() => expect(h.prompts()).toEqual(["A", "B"]));
  },
);

it("persists the dispatch hold when Stop cancels recovery but process exit cannot be confirmed", async () => {
  const base = files.tempDir();
  files.cleanup.push(() => closeHistory(base));
  const h = acpQueue({
    onSaveNow: () => {
      saveWorkspace(base, h.ws.getState());
    },
  });
  await h.ws.sendMessage("A");
  const exit = await h.queueBehind(h.ws, "A");
  h.cut();
  h.settle();
  await h.ws.interruptAll();
  exit.reject(Error("old group still alive"));
  await vi.waitFor(() =>
    expect(historyOf(base).load(h.ws.id).at(-1)?.content).toContain("queue is held"),
  );
  h.ws.dequeueNext(h.agent.id);
  expect(h.prompts()).toEqual(["A"]);
});

it("publishes and persists an interrupted stream before continuing on a fresh process", async () => {
  const base = files.tempDir();
  fs.writeFileSync(path.join(base, "config.toml"), "");
  vi.stubEnv("HOME", base);
  const partial = "The first half of the reply";
  const received = deferred();
  const bytes = `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: partial, thoughtSignature: "x".repeat(145000) }] } }] } })}\n\n`;
  const { proxy } = await proxyFixture(
    (_req, res) => {
      res.write(bytes);
      void received.promise.then(() => res.destroy());
    },
    { baseDir: base },
  );
  const h = acpTurn(new PiProviderAdapter(proxy));
  vi.spyOn(LocalHost.prototype, "restoreSession").mockReturnValue(h.session);
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
  const state = makeWorkspace().ws.getState();
  saveWorkspace(base, state);
  saveIndex(base, [state.id]);
  closeHistory(base);
  await using live = await startSeededServer(base);
  const ws = live.server["registry"].root(state.id)!;
  live.send({ type: "load_messages", workspaceId: ws.id });
  await live.next("workspace_messages");
  await ws.sendMessage("A");
  const first = h.clients[0];
  const exit = await h.queueBehind(ws, "A", "completed");
  const url = h.factory.mock.calls[0][0].env!.YAAT_CCPA_ROUTE_URL!;
  const reader = (await postOp(url, stream, { model: "gemini-4-neon" })).body!.getReader();
  let size = 0;
  while (size < bytes.length) size += (await reader.read()).value!.length;
  received.resolve();
  await expect(reader.read()).rejects.toThrow();
  h.answer(partial);
  h.settle();
  expect((await postOp(url, stream, { model: "gemini-4-neon" })).status).toBe(410);
  const fresh = await connectClient(live.port);
  const snapshot = async () => {
    fresh.send({ type: "load_messages", workspaceId: ws.id });
    return (await fresh.next("workspace_messages")).messages as Message[];
  };
  const rows = await snapshot();
  const a = rows.find((m) => m.status === "error")!,
    b = rows.find((m) => m.content === "B")!;
  expect(b.status).toBe("queued");
  expect(a.content).toContain(partial);
  expect(a.events?.filter((e) => e.kind === "tool_use")).toHaveLength(1);
  const banner = a.events!.find((e) => e.kind === "error")!;
  // The snapshot reply and the live frames travel on separate sockets.
  await vi.waitFor(() => {
    expect(live.all("new_message").map((f) => f.message)).toContainEqual(
      expect.objectContaining({ id: b.id, status: b.status, queuedFor: b.queuedFor }),
    );
    const terminal = live.all("message_done").filter((f) => f.messageId === a.id);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ status: a.status, content: a.content });
    expect((terminal[0].events as NonNullable<Message["events"]>).map(summarizeEvent)).toEqual(
      a.events,
    );
    expect(
      live
        .all("stream_event")
        .filter((f) => f.messageId === a.id)
        .map((f) => f.event),
    ).toContainEqual(expect.objectContaining({ kind: "error", content: banner.content }));
  });
  expect(h.prompts()).toEqual(["A"]);
  exit.resolve();
  await vi.waitFor(() => expect(h.prompts()).toHaveLength(2));
  const retry = h.prompts()[1];
  expect(retry).toContain("Do not repeat completed actions");
  const resuming = await snapshot();
  expect(resuming.find((m) => m.id === b.id)?.status).toBe("queued");
  const notice = resuming.find((m) => m.content.startsWith("↻"))!;
  await vi.waitFor(() =>
    expect(live.all("new_message").map((f) => f.message)).toContainEqual(notice),
  );
  // The pong fences earlier frames on the live socket before checking for absence.
  live.send({ type: "ping" });
  await live.next("pong");
  expect(live.all("message_done").some((f) => f.messageId === b.id)).toBe(false);
  h.ready(retry);
  h.answer("done");
  h.settle();
  await vi.waitFor(() => expect(h.prompts()).toEqual(["A", retry, "B"]));
  first.rpc.emit(
    "event",
    acpFrames.find((f) => f.type === "tool_execution_end")!,
  );
  first.rpc.emit("event", h.tool);
  h.ready("B");
  h.answer("done");
  h.settle();
  const ended = await snapshot();
  expect(ended.find((m) => m.id === a.id)).toEqual(a);
  expect(
    ended
      .filter((m) => m.replyTo === b.id)
      .map((m) => m.events?.filter((e) => e.kind === "tool_use" || e.kind === "tool_result")),
  ).toEqual([[]]);
  expect(
    historyOf(base)
      .load(ws.id)
      .find((m) => m.id === a.id),
  ).toMatchObject({ content: a.content, status: a.status });
});

it("classifies only the last primary response matching the recorded ACP reply", () => {
  const { provider, observe } = privateAcpRoute();
  const model = "gemini-4-neon",
    variant = model + "-high",
    sidecar = "gemini-2.5-flash-lite";
  provider.bind({});
  const begin = () => provider.begin("antigravity-acp", model, [variant]);
  const status = (code: number, requestModel = variant) =>
    observe(stream)(ccpaObservation(stream, requestModel, code, {}));
  const recorded = acpFinal.message as unknown as AssistantMessage;
  const reply = {
    ...recorded,
    model,
    content: [{ type: "text" as const, text: refusal }],
    usage: { ...recorded.usage, input: 47079, output: 11606, totalTokens: 58685 },
  };
  const toolReply = acpFrames.find(
    (f) => f.type === "message_end" && f.message?.stopReason === "toolUse",
  )!.message as unknown as AssistantMessage;
  const classified = () => provider.classify(reply);
  for (const code of [401, 403, 404, 504]) {
    begin();
    status(code);
    status(200, sidecar);
    observe(models)(ccpaObservation(models, "unknown", 403, {}));
    expect(classified()).toEqual({
      error: `Antigravity ACP request failed (HTTP ${code}).`,
      refusalText: refusal,
    });
    expect(provider.classify({ ...reply, model: "other" })).toBeUndefined();
    expect(provider.classify({ ...reply, content: toolReply.content })).toBeUndefined();
    status(200);
    status(404, sidecar);
    expect(classified()).toBeUndefined();
  }
  begin();
  status(400, "other");
  expect(classified()).toBeUndefined();
  observe(stream)({ kind: "rejected", model, status: 400, streamMessage: "different text" });
  expect(classified()).toBeUndefined();
  observe(stream)({ kind: "rejected", model, status: 400, streamMessage: refusal });
  expect(classified()?.error).toContain("inside HTTP 200");
  status(200);
  expect(classified()).toBeUndefined();
});

it("parses POSIX/Windows process snapshots and identifies only direct ACP supervisor roots", () => {
  const posixDir = "/Users/Alice Smith/My Packages/acp-provider";
  const posixBin = "/Users/Alice Smith/My Tools/agy";
  const posixRows = parsePosixSnapshot(
    [
      "  100     1   100 Ss   /Users/Alice Smith/bin/node /opt/pi/cli.js --mode rpc",
      `  110   100   100 S    /bin/zsh -c rg ${posixDir}/agy-acp-supervisor.mjs`,
      `  111   100   100 S    /bin/cat ${posixDir}/README.md`,
      `  112   100   100 S    /usr/local/bin/node /tmp/ordinary-tool.mjs --command ${posixBin} acp`,
      `  113   100   100 S    ${posixBin} --help`,
      "  120   100   120 Ss   /usr/local/bin/node /opt/jobs/runner.mjs /tmp/job.json",
      `  121   120   121 Ss   /usr/local/bin/node ${posixDir}/agy-acp-supervisor.mjs --command ${posixBin} acp`,
      `  140   100   140 Z+   `,
      `  200   100   200 Ss   /Users/Alice Smith/bin/node ${posixDir}/agy-acp-supervisor.mjs --command ${posixBin} acp`,
      `  201   100   201 Ss   /opt/yaat/dist/agy-acp-supervisor.mjs`,
      "  210   100   210 Ss   /usr/local/bin/node /opt/yaat/dist/agy-acp-supervisor.mjs --command /opt/any/bin acp",
    ].join("\r\n"),
    100,
  );
  expect(posixRows.find((r) => r.pid === 140)).toMatchObject({ zombie: true, command: "" });
  expect([
    ...identifyAcpRoots(posixRows, 100, { providerDir: posixDir, binary: posixBin }, false),
  ]).toEqual([200]);
  expect([...identifyAcpRoots(posixRows, 100, {}, false)]).toEqual([200, 210]);
  expect(() => parsePosixSnapshot("bad line", 100)).toThrow("Could not read process inventory");
  expect(() => parsePosixSnapshot("  100 1 100 S node", 999)).toThrow(
    "Incomplete process inventory",
  );

  const winDir = "C:\\Users\\Alice Smith\\Packages\\acp-provider";
  const winBin = "C:\\Program Files\\My ACP\\agy.exe";
  const winRows = parseWindowsSnapshot(
    "\uFEFF" +
      JSON.stringify([
        { ProcessId: 0, ParentProcessId: 0, CommandLine: null },
        {
          ProcessId: 10,
          ParentProcessId: 4,
          CommandLine: '"C:\\Program Files\\nodejs\\node.exe" cli.js',
        },
        {
          ProcessId: 20,
          ParentProcessId: 10,
          CommandLine: `"C:\\Program Files\\nodejs\\node.exe" "${winDir}\\agy-acp-supervisor.mjs" --command "c:\\program files\\my acp\\agy" acp`,
        },
        {
          ProcessId: 21,
          ParentProcessId: 10,
          CommandLine: `"${winBin}" --help`,
        },
      ]),
    10,
  );
  expect([...identifyAcpRoots(winRows, 10, { providerDir: winDir, binary: winBin }, true)]).toEqual(
    [20],
  );
  expect(
    parseWindowsSnapshot(
      JSON.stringify({ ProcessId: 10, ParentProcessId: 4, CommandLine: null }),
      10,
    ),
  ).toHaveLength(1);
  expect(() =>
    parseWindowsSnapshot(
      JSON.stringify([
        { ProcessId: 10, ParentProcessId: 4, CommandLine: "node cli.js" },
        { ProcessId: 20, ParentProcessId: 10 },
      ]),
      10,
    ),
  ).toThrow("Could not read process inventory");
  expect(() => parseWindowsSnapshot("[]", 10)).toThrow("Incomplete process inventory");
});

it("expands ACP trees across proven ACP groups while excluding shared, sibling-led, and unrelated processes", () => {
  const target = {
    providerDir: "/opt/node_modules/pi-antigravity-acp-provider",
    binary: "/home/user/.local/bin/agy",
  };
  const run = (lines: string[], excluded: number, initialGroups: number[] = []) => {
    const rows = parsePosixSnapshot(lines.join("\n"), 100);
    const owned = identifyAcpRoots(rows, 100, target, false);
    const groups = new Set(initialGroups);
    const acpGroups = new Set<number>();
    expandAcpTree(rows, owned, groups, acpGroups, excluded);
    return { owned, groups, acpGroups };
  };

  // Tracks native agy, its MCP child, and a later reparented member of the proven ACP group
  // while ignoring Pi's foreground tool (110) and runner (120).
  const tree = run(
    [
      "100   1 100 Ss /usr/bin/node /opt/pi/cli.js --mode rpc",
      "110 100 100 S  unshare --user --map-root-user --mount sh -c sleep 10",
      "120 100 120 Ss /usr/bin/node /opt/jobs/runner.mjs",
      `200 100 200 Ss /usr/bin/node ${target.providerDir}/agy-acp-supervisor.mjs --command ${target.binary} acp`,
      "201 200 201 Ss /home/user/.local/bin/agy acp",
      "203   1 201 S  /usr/bin/node /opt/external-mcp/worker.js",
      "204 203 204 S  /usr/bin/node /opt/external-mcp/server.js",
    ],
    100,
    [100],
  );
  expect([...tree.owned].sort((a, b) => a - b)).toEqual([200, 201, 203, 204]);
  expect([...tree.acpGroups].sort((a, b) => a - b)).toEqual([200, 201, 204]);
  expandAcpTree(
    parsePosixSnapshot("100 1 100 Ss pi\n205 1 201 S /home/user/.local/bin/late-child", 100),
    tree.owned,
    tree.groups,
    tree.acpGroups,
    100,
  );
  expect(tree.owned.has(205)).toBe(true);

  // Excludes shared parent group (50) and refuses to adopt a sibling-led group (300) or its runner (301).
  const isolated = run(
    [
      " 50   1  50 Ss /usr/bin/node /opt/yaat/server.cjs",
      "100  50  50 S  /usr/bin/node /opt/pi/cli.js --mode rpc",
      `200 100  50 S  /usr/bin/node ${target.providerDir}/agy-acp-supervisor.mjs --command ${target.binary} acp`,
      "201 200 300 S  /home/user/.local/bin/agy acp",
      "300 100 300 Ss /usr/bin/node /opt/jobs/sibling.mjs",
      "301 300 301 Ss /usr/bin/node /opt/jobs/detached-runner.mjs",
    ],
    50,
  );
  expect([...isolated.owned].sort((a, b) => a - b)).toEqual([200, 201]);
  expect([...isolated.groups]).toEqual([]);
  expect([...isolated.acpGroups]).toEqual([]);

  // Windows snapshots carry group=0 and expand strictly by parent PID.
  const winRows = parseWindowsSnapshot(
    JSON.stringify([
      { ProcessId: 100, ParentProcessId: 4, CommandLine: "node cli.js" },
      {
        ProcessId: 200,
        ParentProcessId: 100,
        CommandLine:
          'node "C:\\pi\\pi-antigravity-acp-provider\\agy-acp-supervisor.mjs" --command "C:\\bin\\agy.exe" acp',
      },
      {
        ProcessId: 201,
        ParentProcessId: 200,
        CommandLine: '"C:\\bin\\agy.exe" acp',
      },
      { ProcessId: 300, ParentProcessId: 100, CommandLine: "node other.js" },
    ]),
    100,
  );
  const winOwned = identifyAcpRoots(
    winRows,
    100,
    { providerDir: "C:\\pi\\pi-antigravity-acp-provider", binary: "C:\\bin\\agy.exe" },
    true,
  );
  const winGroups = new Set<number>();
  const winAcpGroups = new Set<number>();
  expandAcpTree(winRows, winOwned, winGroups, winAcpGroups, 0);
  expect([...winOwned].sort((a, b) => a - b)).toEqual([200, 201]);
  expect([...winGroups]).toEqual([]);
});
