import { stubAgy } from "../agy-stub";
import { deferred } from "./helpers/async";
import { proxyFixture, postOp } from "./helpers/ccpa-proxy";
import { RecordingSession } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { type PiSession } from "../../src/session/pi";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import {
  expandAcpTree,
  identifyAcpRoots,
  parsePosixSnapshot,
} from "../../src/session/acp/process-exit";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ccpaObservation, type ProxyFailure } from "../../src/acp-proxy/limit-evidence";
import { LocalHost } from "../../src/session/host";
import { saveWorkspace, saveIndex, closeHistory, historyOf } from "../../src/workspace/state";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import type { Message } from "../../src/workspace/types";
import { summarizeEvent } from "../../src/workspace/summary";
import { ScheduleStore } from "../../src/workspace/schedule-store";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { piFrame, piFrames, piReply } from "../snap/pi-wire";
import {
  capturedUserEnd,
  piSessionTestFiles,
  stubLocalRegistry,
} from "./helpers/pi-test-scenarios";
import { piHarness, privateAcpRoute } from "./helpers/pi-session-harness";
import { setupProjects } from "./projectHarness";
const files = piSessionTestFiles("pi-workspace-");
function makeWorkspace(
  callbacks: Partial<WorkspaceCallbacks> = {},
  pi?: PiSession,
  model = "mock/test",
) {
  const session = new RecordingSession({ backend: "pi", cwd: "." });
  session.sessionId = "fixture";
  const registry = stubLocalRegistry("local", {
    createSession: () => pi ?? session,
    restoreSession: () => session,
  });
  const ws = new Workspace("ws", "Lead", "proj", "local", files.tempDir(), registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("A", model, "", "", { backend: "pi" });
  return { ws, agent };
}

function report(ws: Workspace, agentId: string, text: string) {
  const envelope = { inputId: "input", text, reportId: "r1" };
  const worker = { workspaceId: "worker", name: "Worker", role: "worker" } as const;
  return ws.ensureReportQueued(envelope.inputId, agentId, envelope, worker, text);
}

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

it.each(["before write", "busy", "started"] as const)(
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
      c.event(frame);
    }
    expect(row.status).toBe(written ? "dispatching" : "starting");
    expect(states).toEqual(written ? ["dispatching"] : []);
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

it("defers ACP settlement until a pending rejection has decoded", async () => {
  const route = privateAcpRoute();
  const h = acpTurn(route.provider);
  const model = "gemini-4-neon";
  await h.session.send("A");
  h.ready("A");
  const current = route.observe(stream);
  const decoded = deferred();
  current({ kind: "decoding", model, drained: decoded.promise });
  h.answer(refusal);
  h.settle();
  expect(h.done).not.toHaveBeenCalled();
  current({ kind: "rejected", model, status: 400, streamMessage: refusal });
  decoded.resolve();
  await vi.waitFor(() => expect(h.done).toHaveBeenCalledOnce());
  expect(h.done.mock.lastCall?.[0]).toMatchObject({
    kind: "error",
    content: "Antigravity ACP stream interrupted (API 400 inside HTTP 200).",
  });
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
  const h = acpQueue({ schedules });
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
  expect(h.ws.messages.some((m) => m.kind === "system" && /limit|quota/i.test(m.content))).toBe(
    false,
  );
  expect(h.ws.pendingRetryCount).toBe(0);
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

it("dispatches B after the ACP process exits without retrying the unfinished tool", async () => {
  const h = acpQueue();
  await h.ws.sendMessage("A");
  const exit = await h.queueBehind(h.ws, "A", "tool");
  h.cut(refusal);
  h.settle();
  const failed = h.ws.messages.find((m) => m.status === "error")!;
  expect(failed.content).toContain(refusal);
  expect(failed.events?.find((e) => e.kind === "error")?.content).toContain("Verify its effects");
  expect(failed.events?.filter((e) => e.kind === "tool_use").map((e) => e.toolResult)).toEqual([
    undefined,
  ]);
  h.ws.dequeueNext(h.agent.id);
  expect(h.prompts()).toEqual(["A"]);
  exit.resolve();
  await vi.waitFor(() => expect(h.prompts()).toEqual(["A", "B"]));
});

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

it.each([404, 504])("preserves the primary ACP HTTP %s after cumulative tool usage", (code) => {
  const { provider, observe } = privateAcpRoute();
  const model = "gemini-4-neon";
  const variant = model + "-high";
  provider.bind({});
  provider.begin("antigravity-acp", model, [variant]);
  observe(stream)(ccpaObservation(stream, variant, code, {}));
  observe(stream)(ccpaObservation(stream, "gemini-2.5-flash-lite", 200, {}));
  const recorded = acpFinal.message as unknown as AssistantMessage;
  expect(
    provider.classify({
      ...recorded,
      model,
      content: [{ type: "text", text: refusal }],
      usage: { ...recorded.usage, input: 47079, output: 11606, totalTokens: 58685 },
    }),
  ).toEqual({ error: `Antigravity ACP request failed (HTTP ${code}).`, refusalText: refusal });
});

it("identifies the attached Go ACP supervisor without a localharness child", () => {
  const providerDir = "/Users/Alice Smith/My Packages/acp-provider";
  const binary = "/Users/Alice Smith/My Tools/agy";
  const rows = parsePosixSnapshot(
    [
      "100 1 100 Ss /usr/bin/node /opt/pi/cli.js --mode rpc",
      `110 100 100 S /usr/local/bin/node /tmp/ordinary-tool.mjs --command ${binary} acp`,
      "120 100 120 Ss /usr/local/bin/node /opt/jobs/runner.mjs",
      `121 120 121 Ss /usr/local/bin/node ${providerDir}/agy-acp-supervisor.mjs --command ${binary} acp`,
      `200 100 200 Ss /usr/local/bin/node ${providerDir}/agy-acp-supervisor.mjs --command ${binary} acp`,
      `201 200 201 Ss ${binary} acp`,
    ].join("\n"),
    100,
  );
  expect([...identifyAcpRoots(rows, 100, { providerDir, binary }, false)]).toEqual([200]);
});

it("tracks a detached ACP descendant through its reparented group member", () => {
  const providerDir = "/opt/node_modules/pi-antigravity-acp-provider";
  const binary = "/home/user/.local/bin/agy";
  const rows = parsePosixSnapshot(
    [
      "100 1 100 Ss /usr/bin/node /opt/pi/cli.js --mode rpc",
      `200 100 200 Ss /usr/bin/node ${providerDir}/agy-acp-supervisor.mjs --command ${binary} acp`,
      `201 200 201 Ss ${binary} acp`,
      "203 1 201 S /usr/bin/node /opt/external-mcp/worker.js",
      "204 203 204 S /usr/bin/node /opt/external-mcp/server.js",
    ].join("\n"),
    100,
  );
  const owned = identifyAcpRoots(rows, 100, { providerDir, binary }, false);
  const groups = new Set([100]);
  expandAcpTree(rows, owned, groups, new Set(), 100);
  expect([...owned]).toEqual([200, 201, 203, 204]);
});
