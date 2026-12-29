// @module-tag mixed-tier
import { stubAgy } from "../agy-stub";
import { once } from "node:events";
import { historyMessage } from "./helpers/history";
import { deferred } from "./helpers/async";
import { emptyUsage } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ccpaObservation } from "../../src/acp-proxy/limit-evidence";
import { classifyNetworkFailure } from "../../src/session/network-failure";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { PiSession } from "../../src/session/pi";
import type { SessionConfig, SessionState, StreamEvent } from "../../src/session/types";

import { formatReportMarker } from "../../src/session/types";
import { piFrame, piFrames } from "../snap/pi-wire";
import { piHarness, privateAcpRoute, type PiHarnessOverrides } from "./helpers/pi-session-harness";
import { writeSession } from "./helpers/pi-wire-harness";
import { workspaceCallbacks } from "./helpers/workspace-fixture";

import {
  piSessionTestFiles,
  stubLocalRegistry,
  capturedUserEnd,
  type PiTestRequest as Frame,
} from "./helpers/pi-test-scenarios";
import { sessionMessage } from "./helpers/subagent-artifacts";

type SessionHarness = ReturnType<typeof harness>;
type SessionClient = SessionHarness["clients"][number];
type EmitFrame = SessionClient["event"];
const files = piSessionTestFiles("pi-session-test-");
const { tempDir: temp } = files;
const harness = (options?: PiHarnessOverrides) => piHarness(files, options);

function requests(wire: Frame[], type: string) {
  return wire.filter((frame) => frame.type === type);
}

function promptTexts(wire: Frame[] = []) {
  return requests(wire, "prompt").map((frame) => frame.message);
}

function waitForWrite(h: SessionHarness, type: string, index = 0) {
  return vi.waitFor(() => {
    const frame = h.clients[0]?.wire.filter((item) => item.type === type)[index];
    expect(frame).toBeDefined();
    return frame;
  });
}

function confirmed(config: SessionConfig): SessionState {
  const file = path.join(config.cwd, "saved.jsonl");
  writeSession(file, "saved", config.cwd, [
    sessionMessage("one", null, { role: "user", content: "first" }),
  ]);
  return { config, sessionId: "saved", sessionFile: file, usage: emptyUsage };
}

function assistantStart() {
  return piFrame("message_start", { role: "assistant" });
}

function assistantEnd(
  content: Array<Record<string, unknown>>,
  stopReason = "stop",
  fields?: {
    errorMessage?: string;
    diagnostics?: Array<{
      type: string;
      timestamp: number;
      error: { code: string; message: string };
    }>;
    provider?: string;
    model?: string;
  },
) {
  const frame = piFrame("message_end", { role: "assistant" });
  return { ...frame, message: { ...frame.message, content, stopReason, ...fields } };
}

function workspaceWithPi(h: SessionHarness, callbacks: Partial<WorkspaceCallbacks> = {}) {
  const registry = stubLocalRegistry("Local", {
    createSession: () => h.session,
    restoreSession: (_id, state) => PiSession.fromState(state),
  });
  const ws = new Workspace("ws", "test", "project", "local", h.dir, registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("Pi", "mock/test", "", "", { backend: "pi" });
  return { ws, registry, agent };
}
function workspaceContext(ws: Workspace) {
  return ws.getInfo().agents[0].context;
}
function finishRecordedAssistant(event: EmitFrame) {
  event(piFrame("message_end", { role: "assistant" }));
  event(piFrame("agent_settled"));
}

function readRecordedPrompt(event: EmitFrame) {
  event(piFrame("agent_start"));
  event(piFrame("message_end", { role: "user" }));
}

it("awaits startup RPC shutdown before disposal resolves", async () => {
  const h = harness({ config: { effort: "high" }, holdCommand: "set_thinking_level" });
  const boot = expect(h.session.ensureStarted()).rejects.toThrow();
  await waitForWrite(h, "set_thinking_level");
  const { rpc } = h.clients[0];
  const shutdown = rpc.shutdown.bind(rpc);
  const entered = deferred();
  const release = deferred();
  const stop = vi.spyOn(rpc, "shutdown").mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    await shutdown();
  });
  const disposed = vi.fn();
  const closing = h.session.dispose().then(disposed);
  try {
    await Promise.race([entered.promise, closing]);
    expect(stop).toHaveBeenCalledOnce();
    expect(disposed).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
  await closing;
  await boot;
  expect(stop).toHaveBeenCalledOnce();
});

describe("Pi idle retirement", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    PiSession.hooks = { idleTimeoutMs: 40 };
  });
  afterEach(() => {
    PiSession.hooks = null;
    vi.useRealTimers();
  });

  it("retains the id but never persists a pre-turn path Pi has not created", async () => {
    const h = harness({ retire: {} });
    // The wire harness normally writes a header eagerly, unlike Pi before turn one.
    const spawn = h.factory.getMockImplementation()!;
    h.factory.mockImplementationOnce((options) => {
      const rpc = spawn(options);
      fs.unlinkSync(h.clients[0].sessionFile);
      return rpc;
    });
    await h.session.ensureStarted();
    const id = h.session.sessionId!;
    expect(h.session.getState().sessionFile).toBeNull();
    await vi.advanceTimersByTimeAsync(40);
    expect(h.session.backendLive).toBe(false);
    expect(h.session.getState().sessionFile).toBeNull();
    await expect(h.session.send("first")).resolves.toEqual({ disposition: "started" });
    const args = h.factory.mock.lastCall![0].args!;
    expect(args).not.toContain("--session");
    expect(args).toContain("--session-dir");
    expect(args[args.indexOf("--session-id") + 1]).toBe(id);
  });
});

describe("Pi deployment retirement", () => {
  it("holds a busy turn and can start a replacement after clean idle retirement", async () => {
    const active = harness({ retire: {} });
    await active.session.send("busy");
    const signal = new AbortController().signal;
    await expect(active.session.retireIdleProcess(signal)).rejects.toThrow("busy");
    expect(active.clients[0].end).not.toHaveBeenCalled();
    const idle = harness({ retire: {} });
    await idle.session.ensureStarted();
    const state = vi.fn();
    idle.session.on("runState", state);
    await idle.session.retireIdleProcess(signal);
    expect(state).not.toHaveBeenCalled();
    await idle.session.send("after unseal");
    expect(idle.clients).toHaveLength(2);
  });

  it("blocks a seal while an aborted idle process is still shutting down", async () => {
    const { session, clients } = harness();
    await session.ensureStarted();
    const shutdown = clients[0].rpc.shutdown.bind(clients[0].rpc);
    const closing = deferred();
    vi.spyOn(clients[0].rpc, "shutdown").mockImplementation(async () => {
      await closing.promise;
      await shutdown();
    });
    session.abort();
    try {
      expect(session.deployBusy).toBe(true);
      await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
        "Pi is busy",
      );
    } finally {
      closing.resolve();
    }
    await vi.waitFor(() => expect(session.deployBusy).toBe(false));
  });

  it("closes a half-dead idle Pi process after deploy retireOnEof timeout without wedging retries or sends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { session, clients } = harness({ retire: { ignoreEof: true } });
    try {
      await session.ensureStarted();
      const shutdown = vi.spyOn(clients[0].rpc, "shutdown").mockImplementation(() => {
        clients[0].exit?.(0);
        return Promise.resolve();
      });

      const retiring = session.retireIdleProcess(new AbortController().signal);
      const caught = retiring.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await caught).toMatchObject({ message: "Idle backend did not retire" });
      expect(clients[0].rpc.stdinEnded).toBe(true);
      expect(shutdown).toHaveBeenCalledOnce();
      expect(session.backendLive).toBe(false);
      expect(session.deployBusy).toBe(false);

      // Next deploy seal retry succeeds immediately instead of hanging another 5s.
      await session.retireIdleProcess(new AbortController().signal);

      // Future user send spawns a fresh Pi process.
      await expect(session.send("after timeout")).resolves.toEqual({ disposition: "started" });
      expect(clients).toHaveLength(2);
    } finally {
      for (const client of clients) client.exit?.(0);
      vi.useRealTimers();
    }
  });

  it("preserves unsolicited Pi work during a timed-out deploy retireOnEof and recovers once idle", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const created: SessionClient[] = [];
    try {
      for (const nextAction of ["retire", "send"] as const) {
        const { session, clients } = harness({ retire: { ignoreEof: true } });
        try {
          await session.ensureStarted();
          const shutdown = vi.spyOn(clients[0].rpc, "shutdown").mockImplementation(() => {
            clients[0].exit?.(0);
            return Promise.resolve();
          });
          const lease = new AbortController();
          session.on("runState", (state: string) => {
            if (state === "working") lease.abort(new Error("seal revoked"));
          });

          const retiring = session.retireIdleProcess(lease.signal);
          const caught = retiring.catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(10);
          clients[0].event(piFrame("agent_start"));
          await vi.advanceTimersByTimeAsync(5000);
          expect(await caught).toMatchObject({ message: "Idle backend did not retire" });
          expect(lease.signal.aborted).toBe(true);
          expect(shutdown).not.toHaveBeenCalled();
          expect(session.isRunning).toBe(true);
          expect(session.deployBusy).toBe(true);

          finishRecordedAssistant(clients[0].event);
          await vi.advanceTimersByTimeAsync(1);
          expect(session.isRunning).toBe(false);
          expect(session.deployBusy).toBe(false);
          expect(clients[0].rpc.stdinEnded).toBe(true);

          if (nextAction === "retire") {
            await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
              "Pi retirement unavailable",
            );
            expect(shutdown).toHaveBeenCalledOnce();
            expect(session.backendLive).toBe(false);
            await session.retireIdleProcess(new AbortController().signal);
          } else {
            await expect(session.send("after unsolicited")).resolves.toEqual({
              disposition: "started",
            });
            expect(shutdown).toHaveBeenCalledOnce();
            expect(clients).toHaveLength(2);
          }
        } finally {
          created.push(...clients);
        }
      }
    } finally {
      for (const client of created) client.exit?.(0);
      vi.useRealTimers();
    }
  });
});

describe("Pi boundary steering", { tags: ["fast"] }, () => {
  async function setup() {
    const h = harness();
    const claim = vi.fn(() => true);
    const finish = vi.fn();
    h.session.setBoundarySteerSource(() => ({
      envelope: { text: "follow", inputId: "B" },
      claim,
      finish,
    }));
    await h.session.send("first");
    const client = h.clients[0];
    const boundary = () => h.register.mock.calls[0][0].onOp!({ kind: "steer", open: () => true });
    readRecordedPrompt(client.event);
    return { ...h, client, boundary, claim, finish };
  }

  it("invalidates the cycle on Stop before agent_settled", async () => {
    const h = await setup();
    const changed = vi.fn();
    h.session.on("steer_turn_changed", changed);
    const stopping = h.session.interrupt();
    expect(h.session.steerTurnId).toBeNull();
    await h.boundary();
    h.client.event(piFrame("agent_settled"));
    expect(await stopping).toBe(true);
    expect(h.claim).not.toHaveBeenCalled();
    expect(changed.mock.calls).toEqual([[null]]);
  });

  it("keeps a written steer rejected when Pi denies it just before settlement", async () => {
    const h = await setup();
    const handoff = h.boundary();
    const frame = await waitForWrite(h, "steer");
    h.client.respond(frame, undefined, false);
    h.client.event(piFrame("agent_settled"));
    await handoff;
    expect(h.finish.mock.calls).toEqual([["rejected"]]);
  });
});

describe("PiSession ACP readiness", () => {
  it("preserves uncorroborated ACP errors without prescribing login", async () => {
    const model = { provider: "antigravity-acp", id: "test" };
    const options = { env: stubAgy(temp()) };
    const { session, emit, done } = harness({ startupModel: model, models: [model], options });
    await session.send("hello");
    readRecordedPrompt(emit);
    const errorMessage = "RPC error -32000: Authentication required";
    emit(assistantEnd([], "error", { errorMessage }));
    emit(piFrame("agent_settled"));
    expect(done.mock.lastCall?.[0]).toMatchObject({ kind: "error", content: errorMessage });
  });
});

describe("PiSession dispatch and stream state", () => {
  it("projects the confirmed Pi window over previous usage across a switch and restore", async () => {
    const large = { provider: "mock", id: "large", contextWindow: 1_000_000 };
    const h = harness({
      models: [{ provider: "mock", id: "test", contextWindow: 131_072 }, large],
    });
    let live;
    const options: WorkspaceCallbacks = {
      ...workspaceCallbacks,
      modelOptions: () => [
        { id: "mock/large", label: "Large", backend: "pi", contextWindow: large.contextWindow },
      ],
      onAgentUpdated: (_, agent) => {
        live = agent.context;
      },
    };
    const { ws, agent, registry } = workspaceWithPi(h, options);
    const context = { tokens: 78_000, window: 131_072, estimated: true as const };
    ws.messages.push(
      historyMessage("reply", "done", 1, { agentId: agent.id, model: agent.model, context }),
    );
    await h.session.ensureStarted();
    expect(workspaceContext(ws)).toEqual(context);
    const applied = once(h.session, "config_applied");
    await ws.sendMessage("/model mock/large");
    await applied;
    const expected = { ...context, window: 1_000_000 };
    expect.soft(live).toEqual(expected);
    await ws.sendMessage("/context");
    expect.soft(ws.messages.at(-1)?.content).toContain("78.0k / 1000.0k");
    const restored = Workspace.fromState(ws.getState(), registry, options);
    expect(workspaceContext(restored)).toEqual(expected);
    expect(restored.messages.find((m) => m.id === "reply")?.context?.window).toBe(131_072);
  });

  it.each(["send", "retire"])(
    "tracks Pi tool steps and late stats through a deferred switch on %s",
    async (boundary) => {
      const h = harness({
        models: [
          { provider: "mock", id: "test", contextWindow: 272_000 },
          { provider: "mock", id: "large", contextWindow: 1_000_000 },
        ],
        retire: {},
        holdCommand: "get_session_stats",
      });
      let live;
      const { ws } = workspaceWithPi(h, {
        onAgentUpdated: (_, agent) => {
          live = agent.context;
        },
      });
      await ws.sendMessage("first");
      readRecordedPrompt(h.emit);
      finishRecordedAssistant(h.emit);
      const first = ws.messages.at(-1)!;
      const stats = await waitForWrite(h, "get_session_stats");
      await ws.sendMessage("tools");
      readRecordedPrompt(h.emit);
      const reply = ws.messages.at(-1)!;
      const tape = piFrames("tools-bash-edit");
      const steps = tape.filter((f) => f.type === "message_end" && f.message?.role === "assistant");
      h.emit(steps[0]);
      expect.soft(live).toEqual({ tokens: 1337, window: 272_000, estimated: true });
      await ws.sendMessage("/model mock/large");
      h.emit(steps[1]);
      h.emit(steps[2]);
      h.clients[0].respond(stats, piFrame("response", { command: "get_session_stats" }).data);
      await vi.waitFor(() => expect(first.context?.tokens).toBe(449));
      expect.soft(workspaceContext(ws)).toEqual({ tokens: 1464, window: 272_000, estimated: true });
      h.emit(steps[3]);
      h.emit(steps[4]);
      h.emit(piFrame("agent_settled"));
      const second = await waitForWrite(h, "get_session_stats", 1);
      expect(live).toEqual({ tokens: 1556, window: 272_000, estimated: true });
      h.clients[0].respond(second, tape.find((f) => f.command === "get_session_stats")!.data);
      await vi.waitFor(() => expect(reply.context?.tokens).toBe(1556));
      if (boundary === "send") await ws.sendMessage("next");
      else expect(await h.session.tryAutoRetire("lru_cap")).toBe(true);
      expect(live).toEqual(workspaceContext(ws));
      expect(live).toEqual({ tokens: 1556, window: 1_000_000, estimated: true });
      expect(reply.context?.window).toBe(272_000);
    },
  );

  it("keeps missing terminal context unknown when earlier Pi stats arrive late", async () => {
    const h = harness();
    const { ws, registry, agent } = workspaceWithPi(h);
    await h.session.ensureStarted();
    const delayedStats = deferred<Record<string, unknown>>();
    vi.spyOn(h.clients[0].rpc, "getSessionStats")
      .mockReturnValueOnce(delayedStats.promise)
      .mockResolvedValueOnce({});
    const reply = async (text: string) => {
      await ws.sendMessage(text, agent.id);
      readRecordedPrompt(h.emit);
      finishRecordedAssistant(h.emit);
      return ws.getMessages().at(-1)!;
    };
    const firstReply = await reply("first"),
      secondReply = await reply("second");
    delayedStats.resolve({ contextUsage: { tokens: 17, contextWindow: 100 } });
    await vi.waitFor(() =>
      expect(firstReply.context).toEqual({ tokens: 17, window: 100, estimated: true }),
    );
    expect(secondReply.context).toBeNull();
    expect(workspaceContext(ws)).toBeNull();
    const restored = Workspace.fromState(ws.getState(), registry);
    expect(workspaceContext(restored)).toBeNull();
    await restored.sendMessage("/model mock/large");
    expect(workspaceContext(restored)).toBeNull();
  });

  it("applies updated Pi model filters to /model and /compact in the same session", async () => {
    const target = { provider: "openai-codex", id: "gpt-6.3-astra", reasoning: true };
    const id = `${target.provider}/${target.id}`;
    const h = harness({ models: [{ provider: "mock", id: "test" }, target] });
    const { ws, agent } = workspaceWithPi(h, {
      modelOptions: () => [{ id, label: "Astra", backend: "pi" }],
    });
    const allow = (...enabledModels: string[]) =>
      fs.writeFileSync(
        path.join(h.dir, "home", "settings.json"),
        JSON.stringify({ enabledModels }),
      );
    allow("mock/*");
    await h.session.ensureStarted();
    const client = h.clients[0];
    expect(h.session.getAvailableModels().map((m) => m.id)).toEqual(["mock/test"]);
    await ws.sendMessage(`/model ${id}`, agent.id);
    expect(ws.getInfo().agents[0].model).toBe("mock/test");
    expect(ws.getMessages().at(-1)?.content).toContain("Pi model not available");

    allow("openai-codex/gpt-6.3-*");
    h.session.setPiConfig({});
    expect(h.session.getAvailableModels().map((m) => m.id)).toEqual([id]);
    await ws.sendMessage(`/model ${id}`, agent.id);
    const sending = h.session.send("/compact");
    const compact = await waitForWrite(h, "compact");
    expect(requests(client.wire, "set_model")).toMatchObject([
      { provider: target.provider, modelId: target.id },
    ]);
    const tape = fs.readFileSync(path.join(__dirname, "fixtures/pi-compact-empty.jsonl"), "utf8");
    for (const line of tape.trim().split("\n")) {
      const frame = JSON.parse(line) as Frame;
      client.event(frame.id ? { ...frame, id: compact.id } : frame);
    }
    await expect(sending).resolves.toEqual({ disposition: "handled" });
    await ws.sendMessage("/model mock/test", agent.id);
    expect(ws.getInfo().agents[0].model).toBe(id);
    expect(ws.getMessages().at(-1)?.content).toContain("Pi model not available");
  });

  it(
    "reports a rejected Pi model change as selected until a live engine confirms it",
    { tags: ["fast"] },
    async () => {
      const h = harness({
        models: [
          { provider: "mock", id: "test" },
          { provider: "mock", id: "other" },
        ],
        holdCommand: "set_model",
        retire: {},
      });
      const { ws, registry, agent } = workspaceWithPi(h);
      await h.session.ensureStarted();

      await ws.sendMessage("/model mock/other", agent.id);
      const request = await waitForWrite(h, "set_model");
      h.clients[0].respond(request, undefined, false);
      await vi.waitFor(() =>
        expect(ws.getMessages().at(-1)?.content).toContain("preflight denied"),
      );

      for (const cmd of ["/model", "/model mock/other"]) {
        await ws.sendMessage(cmd, agent.id);
        const reply = ws.getMessages().at(-1)!.content;
        expect(reply).toContain(
          "**mock/other** (`mock/other`) is selected for **Pi**. Pi settings are pending.",
        );
        expect(reply).not.toContain("runs on");
      }

      // After process retirement and on a cold restore, the persisted selection is still unconfirmed.
      await h.session.retireIdleProcess(new AbortController().signal);
      const restored = Workspace.fromState(ws.getState(), registry);
      try {
        for (const target of [ws, restored]) {
          for (const cmd of ["/model", "/model mock/other"]) {
            await target.sendMessage(cmd, agent.id);
            const reply = target.getMessages().at(-1)!.content;
            expect(reply).toContain(
              "**mock/other** (`mock/other`) is selected for **Pi**. Applies from the next message.",
            );
            expect(reply).not.toContain("runs on");
          }
        }
      } finally {
        await restored.dispose();
      }

      // Once a live Pi engine starts and confirms the selection, /model reports it as running.
      const restarting = h.session.ensureStarted();
      const confirmedRequest = await vi.waitFor(() => {
        const frame = h.clients[1]?.wire.find((item) => item.type === "set_model");
        expect(frame).toBeDefined();
        return frame!;
      });
      h.clients[1].respond(confirmedRequest, { provider: "mock", id: "other" });
      await restarting;

      await ws.sendMessage("/model", agent.id);
      expect(ws.getMessages().at(-1)?.content).toContain(
        "**Pi** runs on **mock/other** (`mock/other`).",
      );
      await ws.sendMessage("/model mock/other", agent.id);
      expect(ws.getMessages().at(-1)?.content).toBe("**Pi** already runs on **mock/other**.");
    },
  );

  it(
    "emits one idle transition when abort cancels an opening turn",
    { tags: ["fast"] },

    async () => {
      const { session, factory } = harness();
      const states: string[] = [];
      session.on("runState", (state: string) => states.push(state));
      const sending = session.send("stop during startup");
      expect(states).toEqual(["working"]);
      session.abort();
      await expect(sending).resolves.toMatchObject({ disposition: "rejected" });
      expect(states).toEqual(["working", "idle"]);
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it("explains only matching ACP proxy failures and keeps catalog probes route-free", () => {
    const { provider: adapter, registerSession, observe } = privateAcpRoute("private", "public");
    const env: NodeJS.ProcessEnv = {};
    adapter.bind(env, undefined, true);
    expect(env.AGY_ACP_CCPA_BASE_URL).toBe("public");
    expect(registerSession).not.toHaveBeenCalled();
    adapter.bind({});
    adapter.begin("antigravity-acp", "m");
    const error = "Antigravity ACP error -32603: Internal error: fetchAvailableModels failed";
    const failure = {
      kind: "proxy_error",
      operation: "fetchAvailableModels",
      model: "m",
      status: 502,
      attempts: 2,
      errorClass: "pre_header_eof",
    } as const;
    observe("fetchAvailableModels")(failure);
    expect(adapter.explain(error)).toMatch(/502.*closed before response headers/);
    observe("fetchAvailableModels")(ccpaObservation("fetchAvailableModels", "unknown", 200, {}));
    const empty = "Catalog unavailable";
    const diagnostics = [
      {
        type: "antigravity-acp:error",
        timestamp: 1,
        error: { code: "protocol", message: empty },
        details: { reason: "empty_model_catalog" },
      },
    ];
    const diagnose = () => adapter.diagnose(empty, diagnostics);
    const genuine = diagnose();
    expect(genuine).toEqual({ raw: empty, content: empty, diagnostics });
    expect(
      classifyNetworkFailure({
        backend: "pi",
        errorMessage: genuine.raw,
        proxyFailure: genuine.proxyFailure,
      }),
    ).toBe("not-transient");

    const load502 = {
      kind: "proxy_error",
      operation: "loadCodeAssist",
      model: "unknown",
      status: 502,
      attempts: 2,
      errorClass: "pre_header_eof",
    } as const;
    observe("loadCodeAssist")(load502);
    for (const code of ["model", "auth"]) {
      const message = "Unknown model ID";
      expect(
        adapter.diagnose(message, [
          { type: "antigravity-acp:error", timestamp: 1, error: { code, message } },
        ]).proxyFailure,
      ).toBeUndefined();
    }
    const diagnosed502 = diagnose();
    expect(diagnosed502.content).toMatch(/502.*loadCodeAssist.*closed before response headers/i);
    expect(diagnosed502.proxyFailure).toMatchObject(load502);
    expect(
      classifyNetworkFailure({
        backend: "pi",
        errorMessage: diagnosed502.raw,
        proxyFailure: diagnosed502.proxyFailure,
      }),
    ).toBe("transient");

    // A subsequent 200 on loadCodeAssist clears its metadata failure; fallback checks fetchAvailableModels.
    observe("loadCodeAssist")(ccpaObservation("loadCodeAssist", "unknown", 200, {}));
    expect(diagnose()).toEqual(genuine);
    observe("fetchAvailableModels")(failure);
    const diagnosedModels = diagnose();
    expect(diagnosedModels.content).toMatch(/502.*fetchAvailableModels/i);
    expect(
      classifyNetworkFailure({
        backend: "pi",
        errorMessage: diagnosedModels.raw,
        proxyFailure: diagnosedModels.proxyFailure,
      }),
    ).toBe("transient");
  });

  it.each(["auth", "model", "quota", "overflow", "invalid_input", "aborted", "spawn", "protocol"])(
    "uses ACP %s diagnostics before primary transport evidence",
    async (code) => {
      const model = { provider: "antigravity-acp", id: "test" };
      const { provider, observe } = privateAcpRoute();
      const h = harness({
        startupModel: model,
        models: [model],
        options: { env: { ...stubAgy(temp()), AGY_ACP_CCPA_BASE_URL: undefined }, provider },
      });
      await h.session.send("work");
      readRecordedPrompt(h.emit);
      observe("streamGenerateContent")({
        kind: "proxy_error",
        operation: "streamGenerateContent",
        model: model.id,
        status: 502,
        attempts: 2,
        errorClass: "connect_error",
      });
      const errorMessage = code === "protocol" ? "Opaque ACP failure" : "read ECONNRESET";
      h.emit(
        assistantEnd([], "error", {
          provider: model.provider,
          model: model.id,
          errorMessage,
          diagnostics: [
            { type: "antigravity-acp:error", timestamp: 1, error: { code, message: errorMessage } },
          ],
        }),
      );
      h.emit(piFrame("agent_settled"));
      const terminal = h.done.mock.lastCall?.[0];
      expect(terminal).toMatchObject({ kind: "error" });
      if (code === "protocol")
        expect(terminal).toMatchObject({
          networkFailure: true,
          content: expect.stringContaining("HTTP 502") as unknown,
        });
      else {
        expect(terminal).toMatchObject({ content: errorMessage });
        expect(terminal).not.toHaveProperty("networkFailure");
      }
    },
  );

  it("binds ACP transport evidence to the admitted request's turn and final provider failure", async () => {
    const model = { provider: "antigravity-acp", id: "test" };
    const { provider, observe, monitor } = privateAcpRoute();
    const recordUsage = vi.fn();
    const h = harness({
      startupModel: model,
      models: [{ ...model, thinkingLevelMap: { high: "test-high" } }],
      options: {
        env: { ...stubAgy(temp()), AGY_ACP_CCPA_BASE_URL: undefined },
        recordUsage,
        provider,
      },
    });
    const resetsAt = Math.floor(Date.now() / 1000) + 900;
    const limits: unknown[] = [];
    h.session.on("event", (_e, meta?: { limit?: unknown }) => {
      if (meta?.limit) limits.push(meta.limit);
    });
    const begin = async () => {
      await h.session.send("work");
      readRecordedPrompt(h.clients[0].event);
      h.clients[0].event(assistantStart());
    };
    const refusalText =
      "Usage Limit Reached\n\nYou have reached your current quota for this period.";
    const end = (error = "Antigravity quota exceeded for test.") => {
      h.clients[0].event(
        assistantEnd([{ type: "text", text: refusalText }], error ? "error" : "stop", {
          provider: model.provider,
          model: model.id,
          errorMessage: error,
        }),
      );
      h.clients[0].event(piFrame("agent_settled"));
    };
    const response = { kind: "response" as const, model: "test", limited: true, resetsAt };
    await begin();
    expect(monitor()?.activeModel()).toBe(model.id);
    monitor()?.record({
      reqId: "monitor-request",
      model: "gemini-2.5-flash-lite",
      timestamp: Date.now(),
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: "monitor:monitor-request",
        source: "acp",
        sessionId: h.session.sessionId,
      }),
    );
    const metadataFailure = () =>
      observe("fetchAvailableModels")({
        kind: "proxy_error",
        operation: "fetchAvailableModels",
        status: 502,
        model: "unknown",
        attempts: 2,
        errorClass: "pre_header_eof",
      });
    const previous = observe("streamGenerateContent");
    end(); // quota alone
    await begin();
    previous(response);
    end(); // delayed previous turn
    for (const { replies, error } of [
      { replies: [response], error: "" },
      { replies: [{ ...response, model: "other" }] },
      { replies: [response, { ...response, limited: false }] },
    ]) {
      await begin();
      for (const reply of replies) observe("streamGenerateContent")(reply);
      end(error);
    }
    expect(limits).toEqual([]);
    await begin();
    observe("streamGenerateContent")({ ...response, model: "test-high" });
    metadataFailure();
    end();
    expect(limits).toEqual([{ resetsAt, refusalText }]);
  });

  it.each(["resume", "cancel", "clear", "refusal", "expired"] as const)(
    "holds queued reports after a reset-less 429 (%s)",
    async (action) => {
      const h = harness();
      const receipts: string[] = [];
      const { ws, agent, registry } = workspaceWithPi(h, {
        onReportDeliveryState: (id, state) => receipts.push(`${id}:${state}`),
        ensureLoaded: (w) => w.messagesLoaded,
        takeStartSlot: (delay = 0) => delay,
      });
      await h.session.ensureStarted();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const prompts = () => h.clients.flatMap((client) => promptTexts(client.wire));
        for (const id of ["first", "second"]) {
          const text = formatReportMarker(id);
          ws.ensureReportQueued(
            id,
            agent.id,
            { inputId: id, reportId: id, text },
            { workspaceId: "worker", name: "Worker", role: "worker" },
            text,
          );
        }
        ws.dequeueNext(agent.id);
        await vi.advanceTimersByTimeAsync(0);
        expect(prompts()).toEqual([formatReportMarker("first")]);
        // Replay the recorded exhausted retry, substituting the incident's error for scrubbed text.
        const error = action === "expired" ? "spent" : "429 usage_limit_reached: model_cooldown";
        const tape = piFrames("messages/retry-failed");
        const last = tape
          .filter((f) => f.type === "message_end" && f.message?.stopReason === "error")
          .at(-1)!;
        if (action === "refusal") last.message!.content = [{ type: "text", text: error }];
        if (action === "expired") last.message!.yaatLimitReset = Date.now() / 1000 + 0.01;
        for (const frame of tape) {
          if (action === "expired" && frame.type === "agent_settled")
            vi.setSystemTime(Date.now() + 20);
          if (frame.type === "response") continue;
          if (frame.type === "message_end" && frame.message?.role === "user") {
            h.emit(capturedUserEnd(prompts()[0]));
            continue;
          }
          if (frame.message?.stopReason === "error") frame.message.errorMessage = error;
          if (frame.type === "auto_retry_end") frame.finalError = error;
          h.emit(frame);
        }
        await vi.advanceTimersByTimeAsync(1);
        const until = ws.retryDeadline(agent.id)!;
        expect(until - Date.now()).toBe(59_999);
        expect(ws.getInfo().agents[0].retryPending).toBe(false);
        expect(ws.hasPendingWake(agent.id)).toBe(true);
        expect(ws.deployBusy).toBe(true);
        expect(
          ws.messages.some(
            (m) => m.kind === "system" && m.content.includes("without a reset time"),
          ),
        ).toBe(true);
        expect(receipts).toContain("first:settled");
        expect(ws.findMessage("second")?.status).toBe("queued");
        const state = structuredClone(ws.getState());
        expect(state.agents[0].lastEnvelope).toBeUndefined();
        const restored = Workspace.fromState(state, registry, workspaceCallbacks);
        expect(restored.retryDeadline(agent.id)).toBe(until);
        expect(restored.hasPendingWake(agent.id)).toBe(true);
        if (action === "clear") {
          expect(ws.clearContext(agent.id)).toBe(true);
        }
        if (action === "cancel") {
          expect(ws.cancelQueued("second")).toBe(true);
          expect(restored.cancelQueued("second")).toBe(true);
        }
        await vi.advanceTimersByTimeAsync(until - Date.now() - 1);
        expect(prompts()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(2);
        expect(ws.hasPendingWake(agent.id)).toBe(false);
        if (action === "clear") {
          await vi.waitFor(() => expect(prompts()).toHaveLength(2));
        }
        expect(prompts()).toEqual(
          action !== "cancel"
            ? [formatReportMarker("first"), formatReportMarker("second")]
            : [formatReportMarker("first")],
        );
        if (action !== "clear")
          expect(
            fs.readFileSync(h.clients[0].sessionFile, "utf8").split(formatReportMarker("first")),
          ).toHaveLength(2);
        if (action === "cancel") {
          expect(ws.deployBusy).toBe(false);
          expect(restored.retryLast(agent.id)).toBe(false);
          expect(restored.hasPendingWake(agent.id)).toBe(false);
        }
        await restored.dispose();
      } finally {
        ws.cancelAllRetries();
        vi.useRealTimers();
      }
    },
  );
});

describe("native Pi session recovery", () => {
  it("clears old child tasks and fences the retiring Pi process during provider drain", async () => {
    const { provider } = privateAcpRoute();
    const drain = deferred();
    vi.spyOn(provider, "draining", "get").mockReturnValueOnce(drain.promise);
    const taskId = "pi:run/step%3A0";
    const h = harness({
      options: { provider },
      state(config) {
        const state = confirmed(config);
        fs.writeFileSync(
          path.join(config.cwd, "status.json"),
          JSON.stringify({
            sessionId: state.sessionFile,
            runId: "run",
            steps: [{ status: "running" }],
          }),
        );
        return { ...state, asyncTasks: [{ runId: "run", asyncDir: config.cwd, taskId }] };
      },
    });
    const { session, emit } = h;
    const event = vi.fn<(e: StreamEvent) => void>();
    session.on("event", event);
    await vi.waitFor(() => expect(session.backgroundTaskList).toHaveLength(1));
    await expect(session.reload()).rejects.toThrow(/idle/);
    await session.send("work");
    readRecordedPrompt(emit);
    emit(assistantEnd([{ type: "text", text: "done" }]));
    emit(piFrame("agent_settled"));
    try {
      expect(h.done).not.toHaveBeenCalled();
      session.resetContext();
      expect(session.getState().asyncTasks).toEqual([]);
      expect(event.mock.lastCall?.[0]).toMatchObject({
        kind: "subagent_done",
        subagent: { taskId, status: "stopped" },
      });
      await h.register.mock.calls[0][0].onOp?.({
        kind: "jobs_changed",
        started: { runId: "old", asyncDir: h.dir },
      });
      const reopening = session.ensureStarted();
      drain.resolve();
      await reopening;
      expect(h.clients).toHaveLength(2);
      expect(session.getState().sessionFile).not.toBe(h.state!.sessionFile);
      expect(session.getState().asyncTasks).toEqual([]);
      expect(h.done.mock.lastCall?.[0]).toMatchObject({ kind: "result", interrupted: true });
    } finally {
      drain.resolve();
    }
  });

  it("refuses a saved session with empty cwd before spawning", async () => {
    const h = harness({ state: confirmed });
    h.session.setPiConfig({ cwd: process.cwd() });
    writeSession(h.state!.sessionFile!, "saved", "");
    await expect(h.session.ensureStarted()).rejects.toThrow(/header/);
    expect(h.factory).not.toHaveBeenCalled();
  });

  it("starts and sends with a torn body", async () => {
    const h = harness({ state: confirmed });
    const file = h.state!.sessionFile!;
    fs.appendFileSync(file, "\0".repeat(1494));
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await h.session.ensureStarted();
    expect(warn).not.toHaveBeenCalled();
    await expect(h.session.send("next")).resolves.toEqual({ disposition: "started" });
  });
});

it("allows an exact legacy effort-qualified ACP enabledModels pin to match and start the canonical model", async () => {
  const opus = {
    provider: "antigravity-acp",
    id: "claude-opus-5-5",
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "claude-opus-5-5-low",
      medium: "claude-opus-5-5-medium",
      high: "claude-opus-5-5-high",
      xhigh: null,
      max: null,
    },
  };
  const sonnet = {
    provider: "antigravity-acp",
    id: "claude-sonnet-5-5",
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: null,
      low: "claude-sonnet-5-5-low",
      medium: "claude-sonnet-5-5-medium",
      high: "claude-sonnet-5-5-high",
      xhigh: null,
      max: null,
    },
  };
  const flash = { provider: "antigravity-acp", id: "gemini-3.8-flash" };
  const catalog = [opus, sonnet, flash];

  const writeFilter = (dir: string, enabledModels: string[]) =>
    fs.writeFileSync(path.join(dir, "home", "settings.json"), JSON.stringify({ enabledModels }));

  // Catalog-only discovery must not throw PiModelsFilteredError for an exact legacy pin.
  const discovery = harness({
    options: { catalogOnly: true },
    startupModel: { provider: "antigravity-acp", id: "gemini-3.8-flash" },
    models: catalog,
  });
  writeFilter(discovery.dir, ["antigravity-acp/claude-opus-5-5-high"]);
  await discovery.session.ensureStarted();
  expect(discovery.session.getAvailableModels().map((m) => m.id)).toEqual([
    "antigravity-acp/claude-opus-5-5",
  ]);

  // A real PiSession with the same legacy pin starts and applies canonical + implied high.
  const h = harness({
    config: { model: "antigravity-acp/claude-opus-5-5-high" },
    startupModel: { provider: "antigravity-acp", id: "gemini-3.8-flash" },
    models: catalog,
  });
  writeFilter(h.dir, ["antigravity-acp/claude-opus-5-5-high"]);
  await h.session.ensureStarted();
  expect(h.session.getAvailableModels().map((m) => m.id)).toEqual([
    "antigravity-acp/claude-opus-5-5",
  ]);
  expect(requests(h.clients[0].wire, "set_model")).toEqual([
    expect.objectContaining({
      type: "set_model",
      provider: "antigravity-acp",
      modelId: "claude-opus-5-5",
    }),
  ]);
  expect(requests(h.clients[0].wire, "set_thinking_level")).toEqual([
    expect.objectContaining({ type: "set_thinking_level", level: "high" }),
  ]);
  expect(h.session.getState().config).toMatchObject({
    model: "antigravity-acp/claude-opus-5-5",
    effort: "high",
  });

  // Preserve glob matching on canonical IDs and exact-pin semantics on variants.
  writeFilter(h.dir, ["antigravity-acp/claude-*"]);
  h.session.setPiConfig({});
  expect(h.session.getAvailableModels().map((m) => m.id)).toEqual([
    "antigravity-acp/claude-opus-5-5",
    "antigravity-acp/claude-sonnet-5-5",
  ]);

  writeFilter(h.dir, ["claude-opus-5-5-high"]);
  h.session.setPiConfig({});
  expect(h.session.getAvailableModels().map((m) => m.id)).toEqual([
    "antigravity-acp/claude-opus-5-5",
  ]);

  for (const unmatched of [["antigravity-acp/*-high"], ["other-provider/claude-opus-5-5-high"]]) {
    writeFilter(h.dir, unmatched);
    h.session.setPiConfig({});
    expect(h.session.getAvailableModels()).toEqual([]);
  }
});
