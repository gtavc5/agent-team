// @module-tag mixed-tier
import { agyStubEnv, installAgyStub, stubAgy } from "../agy-stub";
import { deferred } from "./helpers/async";
import { emptyUsage } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ccpaObservation } from "../../src/acp-proxy/limit-evidence";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { classifyNetworkFailure } from "../../src/session/network-failure";
import { ACP_PREPARE_STEP } from "../../src/acp-provider/primitives/constants";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import type { SessionEventMeta } from "../../src/session/handle";
import { PiRpcResponseError } from "../../src/session/pi-rpc";
import { GeminiPoolRouter } from "../../src/quota/gemini-pools";
import { replayNeedsCompaction } from "../../src/session/pi-replay-context";
import { PiSession } from "../../src/session/pi";
import { readLifecycle } from "../../src/session/lifecycle";
import {
  createPiBranchedSession,
  entriesStrict,
  validatePiLeafChain,
} from "../../src/session/pi-storage";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionConfig, SessionState, StreamEvent } from "../../src/session/types";

import { RateLimitRetryScheduler } from "../../src/server/retry-scheduler";
import { formatReportMarker } from "../../src/session/types";
import { piFrame, piFrames, piReply } from "../snap/pi-wire";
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

function waitForWrite(h: SessionHarness, type: string) {
  return vi.waitFor(() => {
    const frame = h.clients[0]?.wire.find((item) => item.type === type);
    expect(frame).toBeDefined();
    return frame!;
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
    api?: string;
    yaatLimitReset?: number;
  },
) {
  const frame = piFrame("message_end", { role: "assistant" });
  return { ...frame, message: { ...frame.message, content, stopReason, ...fields } };
}

function workspaceWithPi(
  h: SessionHarness,
  callbacks: Partial<WorkspaceCallbacks> = {},
  logicalModel = "mock/test",
) {
  const registry = stubLocalRegistry("Local", {
    createSession: () => h.session,
    restoreSession: (_id, state) => PiSession.fromState(state),
  });
  const ws = new Workspace("ws", "test", "project", "local", h.dir, registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("Pi", logicalModel, "", "", { backend: "pi" });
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

function acpMessage(
  provider: string,
  model: string,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    api: "antigravity-acp",
    provider,
    model,
    content,
    stopReason,
    usage: {
      input: 412,
      output: 37,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 449,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 0,
  };
}

describe("PiProviderAdapter ACP transport error classification", () => {
  const error =
    'Agent execution error: doRequest: error sending request: Post "http://127.0.0.1:54667/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse": dial tcp 127.0.0.1:54667: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.';

  it("classifies a loopback transport error as recyclable even without an observation", () => {
    const adapter = new PiProviderAdapter();
    adapter.begin("antigravity-acp", "test");
    expect(
      adapter.classify(acpMessage("antigravity-acp", "test", [{ type: "text", text: error }])),
    ).toEqual({ error, refusalText: error, localTransport: true });
  });

  it("does not classify normal ACP prose quoting the error mid-sentence", () => {
    const adapter = new PiProviderAdapter();
    adapter.begin("antigravity-acp", "test");
    expect(
      adapter.classify(
        acpMessage("antigravity-acp", "test", [
          { type: "text", text: `I saw ${error} in the logs earlier` },
        ]),
      ),
    ).toBeUndefined();
  });

  it("does not treat a harness authentication failure as local transport", () => {
    const adapter = new PiProviderAdapter();
    adapter.begin("antigravity-acp", "test");
    expect(
      adapter.classify(
        acpMessage("antigravity-acp", "test", [
          { type: "text", text: `${error} HTTP 401 Unauthorized` },
        ]),
      ),
    ).toBeUndefined();
  });

  it("does not classify a non-ACP provider message with the same text", () => {
    const adapter = new PiProviderAdapter();
    expect(
      adapter.classify(acpMessage("openai-codex", "test", [{ type: "text", text: error }])),
    ).toBeUndefined();
  });

  it("does not classify an ACP message that also carries a tool call", () => {
    const adapter = new PiProviderAdapter();
    adapter.begin("antigravity-acp", "test");
    expect(
      adapter.classify(
        acpMessage("antigravity-acp", "test", [
          { type: "text", text: error },
          { type: "toolCall", id: "id-1", name: "read", arguments: { path: "fixture.ts" } },
        ]),
      ),
    ).toBeUndefined();
  });
});

it("resumes the exact saved Pi leaf without sending a new prompt", async () => {
  const h = harness({
    state(cfg) {
      const state = confirmed(cfg);
      const saved = path.join(cfg.cwd, "instance/logs/pi-sessions/ws/native.jsonl");
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.renameSync(state.sessionFile!, saved);
      return { ...state, sessionFile: saved };
    },
  });
  await h.session.ensureStarted();
  expect(h.factory.mock.calls[0][0].args).toContain(
    path.join(h.dir, "instance/logs/pi-sessions/ws/native.jsonl"),
  );
  expect(promptTexts(h.clients[0].wire)).toEqual([]);
});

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

  it("retires quietly after stats settle and resumes the persisted file on send", async () => {
    const h = harness({ retire: {}, holdCommand: "get_session_stats" });
    const errors: StreamEvent[] = [];
    h.session.on("event", (event: StreamEvent) => {
      if (event.kind === "error") errors.push(event);
    });
    await h.session.send("first");
    readRecordedPrompt(h.emit);
    await vi.advanceTimersByTimeAsync(80);
    expect(h.clients[0].end).not.toHaveBeenCalled();
    finishRecordedAssistant(h.emit);
    await vi.advanceTimersByTimeAsync(80);
    const first = h.clients[0];
    expect(first.end).not.toHaveBeenCalled();
    first.respond(requests(first.wire, "get_session_stats")[0], {});
    await vi.advanceTimersByTimeAsync(40);
    expect(first.end).toHaveBeenCalledOnce();
    expect(h.session.backendLive).toBe(false);
    await expect(h.session.send("next")).resolves.toEqual({ disposition: "started" });
    expect(h.factory.mock.lastCall![0].args).toEqual(
      expect.arrayContaining(["--session", first.sessionFile]),
    );
    expect(errors).toEqual([]);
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

  it("protects goals and extension dialogs until both clear", async () => {
    const { session, emit } = harness({ retire: {} });
    await session.ensureStarted();
    session.setGoal("keep working");
    await vi.advanceTimersByTimeAsync(80);
    expect(session.backendLive).toBe(true);
    emit({ type: "extension_ui_request", id: "ui", method: "confirm", title: "Continue?" });
    session.setGoal(null);
    await vi.advanceTimersByTimeAsync(80);
    expect(session.backendLive).toBe(true);
    expect(session.respondToUiDialog("ui", { requestId: "ui", confirmed: true })).toBe("accepted");
    await vi.advanceTimersByTimeAsync(40);
    expect(session.backendLive).toBe(false);
  });

  it("waits for in-flight retirement before writing to a fresh process", async () => {
    const h = harness({ retire: {} });
    await h.session.ensureStarted();
    const { rpc, wire } = h.clients[0];
    const release = deferred();
    const retire = rpc.retire.bind(rpc);
    const retireSpy = vi
      .spyOn(rpc, "retire")
      .mockImplementation(() => release.promise.then(retire));
    await vi.advanceTimersByTimeAsync(40);
    expect(retireSpy).toHaveBeenCalledOnce();
    const send = h.session.send("racing");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.clients).toHaveLength(1);
    release.resolve();
    await expect(send).resolves.toEqual({ disposition: "started" });
    expect(promptTexts(wire)).toEqual([]);
    expect(promptTexts(h.clients[1].wire)).toHaveLength(1);
  });

  it.each(["exit", "timeout"] as const)(
    "contains double-fault retire (%s) and shutdown failures without an unhandled rejection",
    async (fault) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const h = harness(fault === "exit" ? { retire: { code: 1 } } : undefined);
        await h.session.ensureStarted();
        if (fault === "timeout") {
          vi.spyOn(h.clients[0].rpc, "retire").mockRejectedValueOnce(new Error("retire timed out"));
        }
        vi.spyOn(h.clients[0].rpc, "shutdown").mockRejectedValueOnce(new Error("shutdown failed"));
        await vi.advanceTimersByTimeAsync(40);
        await Promise.resolve();
        expect(unhandled).toEqual([]);
        expect(warn).toHaveBeenCalled();
        expect(h.session.backendLive).toBe(false);
        expect(h.session.deployBusy).toBe(false);
        await expect(h.session.send("recover")).resolves.toEqual({ disposition: "started" });
        expect(h.clients).toHaveLength(2);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );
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

  it("rejects deployment retirement when an idle process exits nonzero", async () => {
    const { session } = harness({ retire: { code: 1 } });
    await session.ensureStarted();
    await expect(session.retireIdleProcess(new AbortController().signal)).rejects.toThrow(
      "did not exit cleanly",
    );
  });

  it("observes an unsolicited start between process exit and stdout close", async () => {
    const { session } = harness({ retire: { trailing: { type: "agent_start" } } });
    await session.ensureStarted();
    const lease = new AbortController();
    session.on("runState", (state: string) => {
      if (state === "working") lease.abort(new Error("seal revoked"));
    });
    await expect(session.retireIdleProcess(lease.signal)).rejects.toThrow("seal revoked");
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
  async function setup(override?: PiHarnessOverrides) {
    const h = harness(override);
    const claim = vi.fn(() => true);
    const finish = vi.fn();
    const source = vi.fn((_explicitOnly: boolean) => ({
      envelope: { text: "follow", inputId: "B" },
      claim,
      finish,
    }));
    h.session.setBoundarySteerSource(source);
    await h.session.send("first");
    const client = h.clients[0];
    const boundary = (open = () => true) =>
      h.register.mock.calls[0][0].onOp!({ kind: "steer", open });
    readRecordedPrompt(client.event);
    return { ...h, client, boundary, source, claim, finish, write: () => waitForWrite(h, "steer") };
  }

  it("never writes after the boundary expires during the durable claim", async () => {
    const h = await setup();
    let open = true;
    h.claim.mockImplementation(() => {
      open = false;
      return true;
    });
    await h.boundary(() => open);
    expect(h.source).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.finish.mock.calls).toEqual([["rejected"]]);
    expect(requests(h.client.wire, "steer")).toHaveLength(0);
  });

  it.each([false, true])(
    "withholds the steer cycle during compaction (retry=%s)",
    async (retry) => {
      const h = await setup();
      const changed = vi.fn();
      h.session.on("steer_turn_changed", changed);
      const before = h.session.steerTurnId;
      expect(before).toEqual(expect.any(String));
      if (retry) {
        h.client.event(piFrame("agent_end"));
        expect(h.session.steerTurnId).toBeNull();
      }
      h.client.event(piFrame("compaction_start"));
      expect(h.session.steerTurnId).toBeNull();
      await h.boundary();
      expect(h.claim).not.toHaveBeenCalled();
      h.client.event(piFrame("compaction_end"));
      expect(h.session.steerTurnId).toBe(retry ? null : before);
      if (retry) h.client.event(piFrame("agent_start"));
      const after = h.session.steerTurnId;
      if (retry) {
        expect(after).toEqual(expect.any(String));
        expect(after).not.toBe(before);
        h.client.event(piFrame("agent_end"));
        h.client.event(piFrame("agent_settled"));
      }
      expect(changed.mock.calls).toEqual(retry ? [[null], [after], [null]] : [[null], [before]]);
    },
  );

  it.each([
    ["bundled-default", true, false, undefined],
    ["excluded-package", false, true, undefined],
    ["no-extensions-long", false, false, "--no-extensions"],
    ["no-extensions-short", false, false, "-ne"],
  ] as const)(
    "enables ACP boundary steering with the bundled provider unless excluded or disabled (%s)",
    async (_case, enabled, excluded, flag?: "--no-extensions" | "-ne") => {
      const staleHostProvider = path.join(temp(), "pi-antigravity-acp-provider");
      fs.mkdirSync(path.join(staleHostProvider, "extensions"), { recursive: true });
      fs.writeFileSync(path.join(staleHostProvider, "extensions/index.ts"), "");
      fs.writeFileSync(path.join(staleHostProvider, "package.json"), "{");
      const model = { provider: "antigravity-acp", id: "test" };
      const h = await setup({
        config: {
          piAgentDir: undefined,
          dataDir: temp(),
          piPackages: [staleHostProvider],
          piExcludePackages: excluded ? ["pi-antigravity-acp-provider"] : undefined,
        },
        startupModel: model,
        models: [model],
        options: {
          piArgs: flag ? [flag, "-e", "other-provider.ts"] : undefined,
          env: { ...stubAgy(temp()), YAAT_PI_ACP_BOUNDARY_STEER: "1" },
        },
      });
      expect(h.session.isRunning).toBe(true);
      expect(h.factory.mock.calls[0][0].env?.YAAT_PI_ACP_BOUNDARY_STEER).toBe(
        enabled ? "1" : undefined,
      );
      if (enabled) {
        expect(h.session.steerTurnId).toEqual(expect.any(String));
        const handoff = h.boundary();
        const frame = await h.write();
        h.client.respond(frame, { disposition: "queued" });
        await handoff;
        expect(h.claim).toHaveBeenCalledOnce();
        expect(h.source).toHaveBeenCalledExactlyOnceWith(true);
      } else {
        expect(h.session.steerTurnId).toBeNull();
        await h.boundary();
        expect(h.claim).not.toHaveBeenCalled();
        expect(requests(h.client.wire, "steer")).toHaveLength(0);
      }
    },
  );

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

  it.each(["denied", "exited", "admitted", "malformed"])(
    "finishes a written steer at the settlement boundary (%s)",
    async (outcome) => {
      const h = await setup();
      const handoff = h.boundary();
      const frame = await h.write();
      const reply = piReply("steer");
      if (outcome === "denied") {
        h.client.respond(frame, undefined, false);
        h.client.event(piFrame("agent_settled"));
      } else if (outcome === "exited") h.client.disconnect();
      else {
        if (outcome === "malformed") {
          delete reply.data;
          delete reply.success;
        }
        h.client.event({ ...reply, id: frame.id });
      }
      await handoff;
      if (outcome === "admitted") h.client.event(piFrame("agent_settled"));
      if (outcome === "exited") expect(h.session.steerTurnId).toBeNull();
      expect(h.finish.mock.calls).toEqual([
        [outcome === "denied" ? "rejected" : "outcome_unknown"],
      ]);
    },
  );

  it("keeps the matched input across another user message and assigns end-only output to its reply", async () => {
    const h = await setup();
    const handoff = h.boundary();
    const frame = await h.write();
    h.client.event({ ...piReply("steer"), id: frame.id });
    await handoff;
    let owner = "A";
    const replies: Record<string, string> = { A: "initial", B: "" };
    h.finish.mockImplementation(() => {
      owner = "B";
    });
    h.session.on("event", (event: StreamEvent) => {
      if (event.kind === "text_delta") replies[owner] += event.content;
    });
    for (const text of [frame.message, "another input"]) h.client.event(capturedUserEnd(text));
    h.client.event(piFrame("message_update", { update: "text_end" }));
    expect(replies).toEqual({ A: "initial", B: "xxxxx" });
    expect(h.finish.mock.calls).toEqual([["read"]]);
  });
});

it("rejects startup when the required child extensions did not register without ACP", async () => {
  const { session } = harness({
    config: { piSubagentsRoot: "fixture" },
    requiredExtensionsRegistered: false,
  });
  await expect(session.ensureStarted()).rejects.toThrow("Pi subagent RPC unavailable");
});

it("routes only 0.91.0 run/resume subagent tools to child cards and exports delegation env only when active", async () => {
  const h = harness({
    config: {
      piSubagentsRoot: "fixture",
      piSubagents: { delegation: "manual" },
    },
  });
  const events: StreamEvent[] = [];
  h.session.on("event", (event: StreamEvent) => events.push(event));
  await h.session.send("check subagents");
  expect(h.factory.mock.calls[0][0].env).toMatchObject({
    YAAT_PI_SUBAGENTS_ROOT: "fixture",
    YAAT_PI_SUBAGENTS_DELEGATION: "manual",
    YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "0",
  });

  // Management/read-only split tools must never project subagent cards even if details include results.
  for (const toolName of [
    "subagent_agents",
    "subagent_status",
    "subagent_steer",
    "subagent_stop",
    "subagent_wait",
    "subagent_reply",
  ]) {
    const id = `call-${toolName}`;
    h.emit({ type: "tool_execution_start", toolCallId: id, toolName, args: { id: "r1" } });
    h.emit({
      type: "tool_execution_end",
      toolCallId: id,
      toolName,
      isError: false,
      result: {
        content: [{ type: "text", text: "ok" }],
        details: {
          runId: `bogus-${toolName}`,
          results: [{ index: 0, agent: "scout", exitCode: 0 }],
        },
      },
    });
  }
  expect(events.filter((e) => e.kind.startsWith("subagent_"))).toEqual([]);

  // subagent_workflow (foreground) projects child cards cleanly, and subagent_resume (async)
  // registers the resumed run while management errors produce no cards.
  h.emit({
    type: "tool_execution_start",
    toolCallId: "call-wf",
    toolName: "subagent_workflow",
    args: { async: false, script: "return 1;" },
  });
  h.emit({
    type: "tool_execution_end",
    toolCallId: "call-wf",
    toolName: "subagent_workflow",
    isError: false,
    result: {
      content: [{ type: "text", text: "done" }],
      details: {
        runId: "wf-1",
        results: [{ index: 0, agent: "worker", exitCode: 0, finalOutput: "workflow ok" }],
      },
    },
  });
  expect(events.filter((e) => e.kind === "subagent_done")).toMatchObject([
    { subagent: { taskId: "pi:wf-1/step%3A0", status: "completed", summary: "workflow ok" } },
  ]);

  h.emit({
    type: "tool_execution_start",
    toolCallId: "call-resume-err",
    toolName: "subagent_resume",
    args: { id: "old", message: "continue", options: { async: false } },
  });
  h.emit({
    type: "tool_execution_end",
    toolCallId: "call-resume-err",
    toolName: "subagent_resume",
    isError: true,
    result: {
      content: [{ type: "text", text: "subagent_resume always continues in the background" }],
      details: { mode: "management", results: [] },
    },
  });
  expect(events.filter((e) => e.kind === "subagent_done")).toHaveLength(1);

  // Read-only sessions strip YAAT_PI_SUBAGENTS_* env vars.
  const ro = harness({
    config: {
      readOnly: true,
      piSubagentsRoot: "fixture",
      piSubagents: { delegation: "proactive" },
    },
    options: {
      env: {
        YAAT_PI_SUBAGENTS_ROOT: "inherited",
        YAAT_PI_SUBAGENTS_DELEGATION: "proactive",
        YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "1",
      },
    },
  });
  await ro.session.ensureStarted();
  expect(ro.factory.mock.calls[0][0].env?.YAAT_PI_SUBAGENTS_ROOT).toBeUndefined();
  expect(ro.factory.mock.calls[0][0].env?.YAAT_PI_SUBAGENTS_DELEGATION).toBeUndefined();
  expect(
    ro.factory.mock.calls[0][0].env?.YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED,
  ).toBeUndefined();
});

describe("PiSession ACP readiness", () => {
  const acp = { provider: "antigravity-acp", id: "sample" };
  const rejected = {
    disposition: "rejected",
    error: ACP_PREPARE_STEP,
  };

  it.each([undefined, "sample"])(
    "rejects an ACP turn on model %s before writing and retries in the same Pi after setup",
    async (model) => {
      const env = agyStubEnv(temp());
      const h = harness({
        config: { model },
        options: { env },
        startupModel: model ? undefined : acp,
        models: [acp],
      });
      const onBeforeWrite = vi.fn();
      expect(await h.session.send("hello", { onBeforeWrite })).toEqual(rejected);
      expect(await h.session.send("/compact", { onBeforeWrite })).toEqual(rejected);
      expect(onBeforeWrite).not.toHaveBeenCalled();
      expect(h.clients[0].wire.some(({ type }) => type === "prompt" || type === "compact")).toBe(
        false,
      );

      installAgyStub(env.YAAT_AGY_BIN);
      expect(await h.session.send("hello", { onBeforeWrite })).toEqual({ disposition: "started" });
      expect(onBeforeWrite).toHaveBeenCalledOnce();
      expect(h.factory).toHaveBeenCalledOnce();
    },
  );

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

  it("redirects setup and policy changes for both ACP aliases even with a ready runtime", async () => {
    const h = harness({
      options: { env: stubAgy(temp()) },
      disposition: "handled",
      delayedQuota: true,
    });
    const onBeforeWrite = vi.fn();
    for (const alias of ["antigravity-acp", "gemini-acp"]) {
      for (const cmd of ["setup", "update-runtime"]) {
        const result = await h.session.send(`/${alias} ${cmd}`, { onBeforeWrite });
        expect(result.disposition).toBe("rejected");
        expect(result.error).toContain(ACP_PREPARE_STEP);
      }
      for (const cmd of ["permissions  yolo", "updates automatic", "tool-activity off"]) {
        const result = await h.session.send(`/${alias}  ${cmd}`, { onBeforeWrite });
        expect(result.disposition).toBe("rejected");
        expect(result.error).toContain("managed by YAAT");
      }
    }
    expect(onBeforeWrite).not.toHaveBeenCalled();
    expect(requests(h.clients[0].wire, "prompt")).toHaveLength(0);
    expect(await h.session.send("/gemini-acp status")).toEqual({ disposition: "handled" });
    vi.useFakeTimers();
    try {
      const quota = h.session.send("/quota");
      await vi.advanceTimersByTimeAsync(31_001);
      await expect(quota).resolves.toEqual({ disposition: "handled" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PiSession dispatch and stream state", () => {
  it.each([false, true])(
    "settles manual compaction without prompting (empty=%s)",
    async (empty) => {
      const h = harness({ state: empty ? undefined : confirmed });
      const { ws, agent, registry } = workspaceWithPi(h);
      const events: StreamEvent[] = [];
      h.session.on("event", (e: StreamEvent) => events.push(e));
      const sending = empty
        ? h.session.send("/compact")
        : ws.sendMessage("/compact Keep\ndecisions", agent.id);
      const request = await waitForWrite(h, "compact");
      const client = h.clients[0];
      if (empty) {
        const tape = fs.readFileSync(
          path.join(__dirname, "fixtures/pi-compact-empty.jsonl"),
          "utf8",
        );
        for (const line of tape.trim().split("\n")) {
          const frame = JSON.parse(line) as Frame;
          client.event(frame.id ? { ...frame, id: request.id } : frame);
        }
        await expect(sending).resolves.toEqual({ disposition: "handled" });
        expect(events.find((e) => e.kind === "error")?.content).toContain("Nothing to compact");
      } else {
        expect(request.customInstructions).toBe("Keep\ndecisions");
        const result = {
          summary: "S",
          firstKeptEntryId: "kept",
          tokensBefore: 1234,
          estimatedTokensAfter: 17,
        };
        client.event({ type: "compaction_start", reason: "manual" });
        client.event({ type: "compaction_end", reason: "manual", result });
        client.respond(request, result);
        await sending;
        const expected = { tokens: 17, window: 100, estimated: true };
        expect(workspaceContext(ws)).toEqual(expected);
        expect(workspaceContext(Workspace.fromState(ws.getState(), registry))).toEqual(expected);
      }
      expect(promptTexts(client.wire)).toEqual([]);
      expect(h.session.isRunning).toBe(false);
    },
  );

  it("pairs recorded compaction timing with the newly appended Pi entry", async () => {
    const dataDir = temp();
    const h = harness({ state: confirmed, config: { dataDir } });
    await h.session.ensureStarted();
    const start = piFrame("compaction_start");
    const end = piFrame("compaction_end");
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(1000);
      h.emit(start);
      expect(readLifecycle(dataDir, "workspace")).toEqual([]);
      fs.appendFileSync(
        h.state!.sessionFile!,
        JSON.stringify({
          ...(end.result as Record<string, unknown>),
          type: "compaction",
          id: "actual-compact",
          parentId: "one",
          timestamp: new Date(1350).toISOString(),
        }) + "\n",
      );
      clock.mockReturnValue(1350);
      h.emit(end);
      expect(readLifecycle(dataDir, "workspace")).toEqual([
        expect.objectContaining({
          kind: "compaction",
          marker: "compaction",
          source: "pi",
          sessionId: "saved",
          piCompactionEntryId: "actual-compact",
          at: 1350,
          durationMs: 350,
        }),
      ]);
      clock.mockReturnValue(2000);
      h.emit(start);
      h.emit({ ...end, aborted: true });
      expect(readLifecycle(dataDir, "workspace")).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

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
    expect(workspaceContext(Workspace.fromState(ws.getState(), registry))).toBeNull();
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
    client.respond(compact);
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

  it(
    "separates prewrite, RPC admission, durable receipt and settlement",
    { tags: ["fast"] },

    async () => {
      const { session, clients, done } = harness();
      const accepted = vi.fn();
      session.on("user_message_accepted", accepted);
      const input = { text: "[agent-team:report:r] report", inputId: "input", reportId: "r" };
      const before = vi.fn(() => {
        expect(promptTexts(clients[0].wire)).toEqual([]);
        expect(session.sessionId).toBeTruthy();
      });
      const sending = session.send(input, { onBeforeWrite: before });
      await expect(session.send("concurrent")).resolves.toMatchObject({
        disposition: "rejected",
        retryable: true,
      });
      await expect(sending).resolves.toEqual({ disposition: "started" });
      expect(before).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          inputId: "input",
          beforeLeafId: null,
          beforeEntryCount: 0,
          generation: 0,
        }),
      );
      expect(promptTexts(clients[0].wire)).toEqual([input.text]);
      expect(accepted).not.toHaveBeenCalled();
      clients[0].event(piFrame("agent_start"));
      for (let i = 0; i < 2; i++) clients[0].event(capturedUserEnd(input.text));
      expect(accepted).toHaveBeenCalledExactlyOnceWith({
        inputId: "input",
        reportId: "r",
        generation: 0,
      });
      clients[0].event({ type: "agent_end", willRetry: true });
      expect(session.isRunning).toBe(true);
      expect(done).not.toHaveBeenCalled();
      for (let i = 0; i < 2; i++) clients[0].event(piFrame("agent_settled"));
      expect(session.isRunning).toBe(false);
      expect(done).toHaveBeenCalledOnce();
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

  it("recycles the ACP process after a loopback transport error without a second error", async () => {
    const model = { provider: "antigravity-acp", id: "test" };
    let observe!: import("../../src/acp-proxy/limit-evidence").ObserveRequest;
    const url = "http://127.0.0.1:12345";
    const h = harness({
      startupModel: model,
      models: [model],
      options: {
        env: { AGY_ACP_CCPA_BASE_URL: undefined, AGY_ACP_BIN: process.execPath },
        provider: new PiProviderAdapter({
          url,
          registerSession: (callback) => {
            observe = callback;
            return { url, dispose: () => {} };
          },
        }),
      },
    });
    const events: StreamEvent[] = [];
    let followup: Promise<unknown> | undefined;
    h.session.on("event", (event: StreamEvent) => {
      events.push(event);
      if (event.kind === "error" && !followup) followup = h.session.send("retry work");
    });
    await h.session.send("work");
    const sessionId = h.session.sessionId;
    const fence = deferred<void>();
    const old = h.clients[0];
    const isolate = vi.spyOn(old.rpc, "isolateAcp").mockImplementation(async () => {
      await old.rpc.shutdown();
      await fence.promise;
    });
    readRecordedPrompt(old.event);
    // ccpa-proxy observed the request succeed (HTTP 200) before the harness
    // surfaced the wedged loopback bridge as ordinary assistant text.
    observe("streamGenerateContent")!({ kind: "response", model: model.id, limited: false });
    h.clients[0].event(assistantStart());
    const error =
      'Agent execution error: doRequest: error sending request: Post "http://127.0.0.1:54667/v1beta/models/gemini-4-neon-high:streamGenerateContent?alt=sse": dial tcp 127.0.0.1:54667: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.';
    h.clients[0].event(
      assistantEnd([{ type: "text", text: error }], "stop", {
        provider: model.provider,
        model: model.id,
      }),
    );
    h.clients[0].event(piFrame("agent_settled"));

    expect(events.filter((event) => event.kind === "error" || event.kind === "result")).toEqual([
      expect.objectContaining({ kind: "error", content: error, networkFailure: true }),
    ]);
    expect(h.done).toHaveBeenCalledOnce();
    expect(h.done.mock.calls[0][0]).toMatchObject({ kind: "error", networkFailure: true });
    try {
      expect(isolate).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(old.end).toHaveBeenCalledOnce());
      expect(h.session.dispatchBlocked).toBe(true);
      expect(followup).toBeDefined();
      expect(h.clients).toHaveLength(1);
    } finally {
      fence.resolve();
    }
    expect(await followup).toEqual({ disposition: "started" });
    expect(h.clients).toHaveLength(2);
    expect(h.session.sessionId).toBe(sessionId);
  });
  it.each(["resume", "cancel", "clear", "refusal", "expired"] as const)(
    "holds queued reports after a reset-less 429 (%s)",
    async (action) => {
      const h = harness();
      const receipts: string[] = [];
      const { ws, agent, registry } = workspaceWithPi(h, {
        onReportDeliveryState: (id, state) => receipts.push(`${id}:${state}`),
        onRouteWake: (id, agentId, delay) =>
          delay === undefined
            ? retries.cancelRetry(id, agentId)
            : retries.scheduleRetry(id, agentId, delay),
      });
      const retries = new RateLimitRetryScheduler({
        workspace: () => ws,
        loadWorkspace: (w) => w.messagesLoaded,
        schedulePersist: () => {},
        takeStartSlot: (delay = 0) => delay,
        onWorkerIdle: () => {},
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
        retries.close();
        vi.useRealTimers();
      }
    },
  );

  it.each(["final", "retry-success", "unknown-delivery", "bare", "acp"])(
    "only promotes turn-final native evidence (%s)",

    async (scenario) => {
      const h = harness();
      const resetsAt = Math.floor(Date.now() / 1000) + 90;
      const limits: unknown[] = [];
      h.session.on("event", (_e, meta?: { limit?: unknown }) => {
        if (meta?.limit) limits.push(meta.limit);
      });
      await h.session.send("work");
      const { emit: event } = h;
      event(piFrame("agent_start"));
      if (scenario !== "unknown-delivery") event(piFrame("message_end", { role: "user" }));
      event(assistantStart());
      event(
        assistantEnd([{ type: "text", text: "429 refusal" }], "error", {
          errorMessage: "429 refusal",
          ...(scenario === "acp" && { provider: "antigravity-acp" }),
          ...(scenario !== "bare" && { yaatLimitReset: resetsAt }),
        }),
      );
      if (scenario === "retry-success") {
        event(piFrame("auto_retry_start"));
        event(assistantStart());
        event(assistantEnd([{ type: "text", text: "success" }]));
      }
      event(piFrame("agent_settled"));
      expect(limits).toEqual(
        scenario === "final" ? [{ resetsAt, refusalText: "429 refusal" }] : [],
      );
    },
  );

  it("enforces MIME, missing files, and the aggregate 12 MiB raw budget before dispatch", async () => {
    const { dir, session, factory, clients } = harness();
    const before = vi.fn();
    const png = Buffer.alloc(6 * 1024 * 1024);
    Buffer.from("89504e470d0a1a0a", "hex").copy(png);
    fs.writeFileSync(path.join(dir, "a.png"), png);
    fs.writeFileSync(path.join(dir, "b.png"), Buffer.concat([png, Buffer.alloc(1)]));
    fs.writeFileSync(path.join(dir, "fake.png"), "not a PNG");
    const send = (attachmentIds: string[]) =>
      session.send({ inputId: "img", text: "", attachmentIds }, { onBeforeWrite: before });
    for (const [files, error] of [
      [["fake.png"], /MIME/],
      [["missing.png"], /ENOENT/],
      [["a.png", "b.png"], /12 MiB/],
    ] as const)
      await expect(send([...files])).resolves.toMatchObject({
        disposition: "rejected",
        error: expect.stringMatching(error) as unknown,
      });
    expect(before).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(session.runState).toBe("idle");
    await expect(send(["uploads/a.png", "a.png"])).resolves.toEqual({ disposition: "started" });
    expect(before).toHaveBeenCalledTimes(1);
    expect(
      clients[0].wire.find((frame) => frame.type === "prompt")?.images as unknown[],
    ).toHaveLength(2);
  });

  it("bounds extension UI and clears a retired generation", async () => {
    const h = harness();
    const { session, emit } = h;
    const { ws, agent } = workspaceWithPi(h);
    await session.ensureStarted();
    const ui = (method: string, fields: object) =>
      emit({ type: "extension_ui_request", id: "ui", method, ...fields });
    for (let i = 0; i < 25; i++) {
      ui("setStatus", { statusKey: `s${i}`, statusText: "x".repeat(255) + "🐈" });
      ui("setWidget", { widgetKey: `w${i}`, widgetLines: Array<string>(20).fill("x".repeat(300)) });
    }
    const [saved] = ws.getExtensionUi();
    expect(saved.statuses).toHaveLength(16);
    expect(saved.statuses[0]).toEqual({ key: "s9", text: "x".repeat(255) });
    expect(saved.widgets).toHaveLength(8);
    expect(saved.widgets[0]).toMatchObject({
      key: "w17",
      lines: Array<string>(12).fill("x".repeat(256)),
    });
    ui("setStatus", { statusKey: "s24", statusText: null });
    expect(ws.getExtensionUi()).toEqual([saved]);
    session.resetContext();
    ui("setStatus", { statusKey: "late", statusText: "obsolete" });
    expect(ws.getExtensionUi()).toEqual([
      { workspaceId: ws.id, agentId: agent.id, processGeneration: 1, statuses: [], widgets: [] },
    ]);
  });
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

  it.each(["wrong owner", "not line one", "empty cwd", "hardlink", "missing"])(
    "refuses a saved session with %s before spawning",
    async (invalid) => {
      const h = harness({ state: confirmed });
      const file = h.state!.sessionFile!;
      h.session.setPiConfig({ cwd: invalid === "empty cwd" ? process.cwd() : h.dir });
      if (invalid === "wrong owner") writeSession(file, "wrong", h.dir);
      else if (invalid === "empty cwd") writeSession(file, "saved", "");
      else if (invalid === "not line one")
        fs.writeFileSync(file, "\n" + fs.readFileSync(file, "utf8"));
      else if (invalid === "hardlink") fs.linkSync(file, path.join(h.dir, "link.jsonl"));
      else fs.unlinkSync(file);
      await expect(h.session.ensureStarted()).rejects.toThrow(/header|private regular file|ENOENT/);
      expect(h.factory).not.toHaveBeenCalled();
    },
  );

  it.each(["header at EOF", "torn body"])("starts and sends with %s", async (kind) => {
    const h = harness({ state: confirmed });
    const file = h.state!.sessionFile!;
    if (kind === "header at EOF")
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n")[0]);
    else fs.appendFileSync(file, "\0".repeat(1494));
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await h.session.ensureStarted();
    expect(warn).not.toHaveBeenCalled();
    await expect(h.session.send("next")).resolves.toEqual({ disposition: "started" });
  });
});
describe("PiSession interrupt recovery", () => {
  it("retires an unconfirmed interrupt generation and drops its late settled, exit and stats", async () => {
    const h = harness({ options: { interruptTimeoutMs: 25 } });
    await h.session.send("previous");
    const old = h.clients[0];
    let delayedStats: ReturnType<typeof deferred<Record<string, unknown>>>;
    const stats = vi
      .spyOn(old.rpc, "getSessionStats")
      .mockImplementation(() => (delayedStats = deferred()).promise);
    writeSession(path.join(h.dir, "session.jsonl"), h.session.sessionId!, h.dir, [
      sessionMessage("previous", null, { role: "user", content: "previous" }),
    ]);
    old.event({ type: "turn_end" });
    old.event({ type: "agent_settled" });
    expect(stats).toHaveBeenCalledOnce();
    await h.session.send("timeout");
    await expect(h.session.interrupt()).resolves.toBe(false);
    await vi.waitFor(() => expect(old.end).toHaveBeenCalledOnce());
    expect(requests(old.wire, "abort")).toHaveLength(1);
    expect(requests(old.wire, "clear_queue")).toHaveLength(0);
    const before = vi.fn();
    await expect(h.session.send("replacement", { onBeforeWrite: before })).resolves.toEqual({
      disposition: "started",
    });
    expect(before).toHaveBeenCalledWith(expect.objectContaining({ generation: 1 }));
    expect(h.clients).toHaveLength(2);
    // Inject callbacks queued by the retired RPC generation.
    old.rpc.emit("event", { type: "agent_settled" });
    old.rpc.emit("exit", 1, null);
    delayedStats!.resolve({ tokens: { input: 500 }, contextUsage: { tokens: 42, window: 100 } });
    expect(await h.session.getContextUsage()).toBeNull();
    expect(h.session.isRunning).toBe(true);
    expect(h.session.usage.input_tokens).toBe(0);
    h.clients[1].event({ type: "agent_settled" });
    expect(h.session.runState).toBe("idle");
    expect(h.done).toHaveBeenCalledTimes(3);
  });
});

describe("aside fork Pi session anchoring", () => {
  const U = { role: "user", content: [{ type: "text", text: "question" }] };
  const A = { role: "assistant", content: [{ type: "text", text: "answer" }] };
  const U1 = sessionMessage("u1", null, U);
  const A1 = sessionMessage("a1", "u1", A);
  const U2 = sessionMessage("u2", "c1", U);
  const E = (type: string, id: string, parentId: string, extra: object = {}) => ({
    type,
    id,
    parentId,
    ...extra,
  });
  function branchedHarness(over: PiHarnessOverrides = {}) {
    const dir = temp();
    const file = path.join(dir, "branched.jsonl");
    writeSession(file, "branched-session", dir, [U1, A1]);
    const initial = { sessionId: "branched-session", sessionFile: file };
    const config = { cwd: dir, effort: "high", initialSession: initial, ...over.config };
    return { dir, file, h: harness({ ...over, config }) };
  }
  function branchTo(dir: string, file: string, id: string, leafId: string, out: string) {
    return createPiBranchedSession({
      source: { file, id },
      cwd: dir,
      leafId,
      targetDir: path.join(dir, out),
    });
  }
  it("resumes an initial branched session without spawning until first use, applying effort", async () => {
    const { file, h } = branchedHarness();
    expect(h.factory).not.toHaveBeenCalled();
    const state = h.session.getState();
    expect(state).toMatchObject({ sessionId: "branched-session", sessionFile: file });
    await h.session.ensureStarted();
    expect(h.factory.mock.calls[0][0].args).toContain(file);
    expect(h.clients[0].wire).toContainEqual(
      expect.objectContaining({ type: "set_thinking_level", level: "high" }),
    );
  });
  async function awaitHeldFrame(h: SessionHarness, client: number, match: object, type: string) {
    await vi.waitFor(() =>
      expect(h.clients[client]?.wire).toContainEqual(expect.objectContaining(match)),
    );
    return h.clients[client].wire.find((f) => f.type === type)!;
  }
  it("aborts startup when Stop races catalog.apply and never installs the ready engine", async () => {
    const { h } = branchedHarness({ holdCommand: "set_thinking_level" });
    const boot = h.session.ensureStarted();
    const bootRejection = expect(boot).rejects.toThrow("Pi startup identity mismatch");
    const held = await awaitHeldFrame(h, 0, { type: "set_thinking_level" }, "set_thinking_level");
    const shutdown = vi.spyOn(h.clients[0].rpc, "shutdown");
    h.session.abort();
    h.clients[0].respond(held);
    await bootRejection;
    expect(shutdown).toHaveBeenCalled();
  });
  it("rejects manual dispatch when Pi session header mismatches", async () => {
    const h = harness();
    await h.session.ensureStarted();
    const state = h.session.getState();
    writeSession(state.sessionFile!, "wrong-session-id", h.dir, [U1, A1]);

    const res = await h.session.send("should not write");
    expect(res).toMatchObject({ disposition: "rejected" });
    expect(h.clients[0].wire.find((f) => f.type === "prompt")).toBeUndefined();

    // Autonomous wake against the same mismatched file still settles cleanly.
    const client = h.clients[0];
    client.event(piFrame("agent_start"));
    finishRecordedAssistant(client.event);
    expect(h.done).toHaveBeenCalledOnce();
  });
  it("compaction firstKeptEntryId must be itself or an ancestor on the chain", () => {
    const dir = temp();
    for (const firstKeptEntryId of ["a1", "c1"]) {
      const file = path.join(dir, `${firstKeptEntryId}-compaction.jsonl`);
      const sessionId = `${firstKeptEntryId}-session`;
      const compaction = E("compaction", "c1", "a1", { firstKeptEntryId });
      writeSession(file, sessionId, dir, [U1, A1, compaction, U2]);
      const branched = branchTo(dir, file, sessionId, "u2", `${firstKeptEntryId}-out`);
      expect(entriesStrict(branched, dir).at(-1)?.id).toBe("u2");
    }
    const file = path.join(dir, "dangling-compaction.jsonl");
    const dangling = E("compaction", "c1", "a1", { firstKeptEntryId: "missing" });
    writeSession(file, "dangling-session", dir, [U1, A1, dangling, U2]);
    expect(() =>
      validatePiLeafChain(entriesStrict({ file, id: "dangling-session" }, dir), "u2"),
    ).toThrow("firstKeptEntryId");
    expect(() => branchTo(dir, file, "dangling-session", "u2", "out")).toThrow("firstKeptEntryId");
  });
  it("branching accepts context_edit replacements and Pi builds the branched context", () => {
    const cases: Array<[unknown, unknown]> = [
      [null, [[{ type: "text", text: "question" }]]],
      [
        { content: "edited" },
        [[{ type: "text", text: "question" }], [{ type: "text", text: "edited" }]],
      ],
    ];
    const dir = temp();
    for (const [replacement, expected] of cases) {
      const file = path.join(dir, "context-edit.jsonl");
      const edit = E("context_edit", "edit1", "a1", { targetId: "a1", replacement });
      writeSession(file, "context-edit-session", dir, [U1, A1, edit]);
      const branched = branchTo(dir, file, "context-edit-session", "edit1", "out");
      expect(entriesStrict(branched, dir).at(-1)?.id).toBe("edit1");
      const context = SessionManager.open(branched.file).buildSessionContext();
      expect(context.messages.map((m) => ("content" in m ? m.content : undefined))).toEqual(
        expected,
      );
    }
  });
  it(
    "emits config_applied only after a held setEffort RPC settles",
    { tags: ["fast"] },
    async () => {
      const h = harness({ holdCommand: "set_thinking_level" });
      await h.session.ensureStarted();
      const applied = vi.fn();
      h.session.on("config_applied", applied);
      h.session.setEffort("high");
      const frame = await awaitHeldFrame(
        h,
        0,
        { type: "set_thinking_level" },
        "set_thinking_level",
      );
      expect(applied).not.toHaveBeenCalled();
      h.clients[0].respond(frame);
      await vi.waitFor(() => expect(applied).toHaveBeenCalledTimes(1));
    },
  );
});

const ultra = { provider: "google-ai-ultra", id: "gemini-4-neon" };
const acp = { provider: "antigravity-acp", id: "gemini-4-neon" };
const model = (physical: typeof ultra) => `${physical.provider}/${physical.id}`;

// Error strings emitted by physical Pi 1.9.0's google-interactions transport
// against a local HTTP stand-in. The RPC event scaffolding is from Pi recordings.
const allowance = "429 You've reached your monthly Google AI Ultra allowance in third-party apps.";
const guide = "Learn more: https://ai.dev/connect";
const account =
  "403 Permission denied Your Google account does not have an eligible Google AI Ultra plan. Upgrade at https://ai.dev/ultra, or use a Gemini API key.";
const unsupported =
  "400 Model isn't supported for this request gemini-4-neon is not available on the Google AI Ultra plan. Choose another model.";
const unavailable = { rateLimitType: "ultra_unavailable", turnFinal: true };

const assistantError = (errorMessage: string, fields?: Parameters<typeof assistantEnd>[2]) =>
  assistantEnd([], "error", {
    provider: ultra.provider,
    model: ultra.id,
    api: "google-interactions",
    errorMessage,
    ...fields,
  });

describe("PiSession Ultra allowance and ineligibility", () => {
  it.each([
    ["long reset", `${allowance} Resets in 2h 2m. ${guide}`, 7301, undefined],
    ["Pi-formatted reset", `${allowance} Resets in 2h 2m. ${guide}`, 7320, undefined],
    ["estimated cooldown", `${allowance} ${guide}`, 1800, "ultra_cooldown"],
    ["account ineligible", account, undefined, "ultra_unavailable"],
    ["payment required", account.replace("403", "402"), undefined, "ultra_unavailable"],
    [
      "service disabled",
      "403 SERVICE_DISABLED The Google AI Ultra plan is currently unavailable in Pi.",
      undefined,
      "ultra_unavailable",
    ],
    [
      "zero plan limit",
      "429 Please upgrade your tier gemini-4-neon is not available on the Google AI Ultra plan. Choose another model.",
      undefined,
      "ultra_unavailable",
    ],
    ["unsupported request does not disqualify the account", unsupported, undefined, undefined],
    ["per-minute", "429 Rate limit exceeded (requests per minute)", undefined, undefined],
    ["transient", "503 Service unavailable", undefined, undefined],
    ["sign-in", "401 Permission denied Run /login to sign in again.", undefined, undefined],
  ] as const)("reports only settled evidence: %s", async (scenario, error, seconds, kind) => {
    const h = harness({ startupModel: ultra, models: [ultra] });
    const seen = vi.fn();
    h.session.on("event", (event: StreamEvent, meta?: SessionEventMeta) => {
      if (event.kind === "error") seen(meta?.limit, meta?.rateLimit);
    });
    await h.session.send("work");
    const at = 1_800_000_000;
    vi.spyOn(Date, "now").mockReturnValue(at * 1000);
    h.emit(piFrame("agent_start"));
    h.emit(capturedUserEnd("work"));
    h.emit(
      assistantError(error, {
        yaatLimitReset:
          scenario === "long reset" ? at + 7301 : scenario === "per-minute" ? at + 30 : undefined,
      }),
    );
    expect(seen).not.toHaveBeenCalled();
    h.emit(piFrame("agent_settled"));
    expect(seen).toHaveBeenCalledExactlyOnceWith(
      seconds
        ? {
            resetsAt: at + seconds,
            refusalText: "",
            ...(kind === "ultra_cooldown" && { rateLimitType: kind }),
          }
        : undefined,
      kind === "ultra_unavailable" ? unavailable : undefined,
    );
  });

  it.each([
    "replacement retry error",
    "later success",
    "unconfirmed input",
    "interrupted",
    "wrong model",
    "ACP",
  ] as const)("discards unsupported evidence: %s", async (scenario) => {
    const physical = scenario === "ACP" ? acp : ultra;
    const h = harness({ startupModel: physical, models: [physical] });
    const evidence = vi.fn();
    h.session.on("event", (_event: StreamEvent, meta?: SessionEventMeta) => {
      if (meta?.limit || meta?.rateLimit) evidence(meta);
    });
    await h.session.send("work");
    h.emit(piFrame("agent_start"));
    if (scenario !== "unconfirmed input") h.emit(capturedUserEnd("work"));
    h.emit(
      assistantError(account, {
        provider: physical.provider,
        model: scenario === "wrong model" ? "gemini-4-carbon" : physical.id,
      }),
    );
    if (scenario === "replacement retry error")
      h.emit({ ...piFrame("auto_retry_end"), success: false, finalError: "Retry cancelled" });
    if (scenario === "later success") {
      h.emit(piFrame("auto_retry_start"));
      h.emit(piFrame("message_end", { role: "assistant" }));
    }
    h.emit({ ...piFrame("agent_settled"), aborted: scenario === "interrupted" });
    expect(h.done).toHaveBeenCalledOnce();
    expect(evidence).not.toHaveBeenCalled();
  });
});

describe("PiSession.setRoutedModel", () => {
  it("applies an idle route before the first prompt and switches back on the same engine", async () => {
    const h = harness({
      startupModel: ultra,
      models: [ultra, acp],
      options: { env: stubAgy(temp()) },
    });
    const { session, factory } = h;
    await session.setRoutedModel(model(acp), "high");
    expect(factory).not.toHaveBeenCalled();
    expect(session.getState().config).toMatchObject({ model: model(acp), effort: "high" });
    await expect(session.send("work")).resolves.toEqual({ disposition: "started" });
    expect(factory.mock.calls[0][0].args?.slice(-4)).toEqual([
      "--model",
      model(acp),
      "--thinking",
      "high",
    ]);
    const client = h.clients[0];
    expect(
      client.wire.filter(({ type }) =>
        ["set_model", "set_thinking_level", "prompt"].includes(type),
      ),
    ).toEqual([
      expect.objectContaining({ type: "set_model", provider: acp.provider, modelId: acp.id }),
      expect.objectContaining({ type: "set_thinking_level", level: "high" }),
      expect.objectContaining({ type: "prompt" }),
    ]);
    await expect(session.setRoutedModel(model(ultra), "low")).rejects.toThrow("not idle");
    client.event(piFrame("agent_start"));
    client.event(capturedUserEnd("work"));
    finishRecordedAssistant(client.event);
    const native = session.getState();
    await session.setRoutedModel(model(ultra), "low");
    expect(session.effectiveEffort).toBe("low");
    expect(session.getState()).toMatchObject({
      sessionId: native.sessionId,
      sessionFile: native.sessionFile,
      config: { model: model(ultra), effort: "low" },
    });
    expect(factory).toHaveBeenCalledOnce();
  });

  it("checks a pre-start effort before claiming the first prompt", async () => {
    const h = harness({ startupModel: ultra, models: [ultra] });
    const claim = vi.fn();
    await h.session.setRoutedModel(model(ultra), "max");
    expect(h.factory).not.toHaveBeenCalled();
    await expect(h.session.send("work", { onBeforeWrite: claim })).resolves.toMatchObject({
      disposition: "rejected",
      error: expect.stringContaining("has no effort max") as unknown,
    });
    expect(claim).not.toHaveBeenCalled();
    expect(h.clients[0].wire.find(({ type }) => type === "prompt")).toBeUndefined();
  });

  it("rejects invalid physical model or effort without writing a prompt", async () => {
    const h = harness({ startupModel: ultra, models: [ultra, acp] });
    await h.session.ensureStarted();
    await expect(h.session.setRoutedModel("google-ai-ultra/missing")).rejects.toThrow(
      "not available",
    );
    const client = h.clients[0];
    const call = vi.spyOn(client.rpc, "call");
    call.mockRejectedValueOnce(new PiRpcResponseError("no ACP auth"));
    await expect(h.session.setRoutedModel(model(acp))).rejects.toThrow("no ACP auth");
    await expect(h.session.setRoutedModel(model(acp), "max")).rejects.toThrow("has no effort max");
    call.mockRejectedValueOnce(new PiRpcResponseError("effort update failed"));
    await expect(h.session.setRoutedModel(model(acp), "high")).rejects.toThrow(
      "effort update failed",
    );
    expect(h.session.getState().config.model).toBeUndefined();
    expect(client.wire.find(({ type }) => type === "prompt")).toBeUndefined();
  });
});

describe("cross-provider Pi replay", () => {
  const target = {
    ...ultra,
    name: ultra.id,
    api: "google-interactions" as const,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 1_048_576,
  };
  it("dispatches safely after manual selection", { tags: ["fast"] }, () => replay("manual"));
  it.each([
    "routed",
    "cold",
    "normal",
    "same provider",
    "smaller window",
    "cancelled",
    "stopped",
    "oversized retained tail",
    "mistral replay",
  ])("dispatches safely after %s selection", replay);

  async function replay(scenario: string) {
    const selected =
      scenario === "mistral replay" ? { ...target, api: "mistral-conversations" as const } : target;
    const previous =
      scenario === "same provider"
        ? selected
        : scenario === "smaller window"
          ? { ...target, id: "larger", contextWindow: target.contextWindow * 2 }
          : { ...target, ...acp };
    const source = scenario === "cold" ? target : previous;
    const check = (request: { target: string }, file: string) =>
      replayNeedsCompaction(
        selected,
        SessionManager.open(file),
        { find: () => previous },
        request.target,
      );
    const h = harness({
      startupModel: source,
      models: [selected, previous],
      retire: {},
      replayCheck: check,
      state(config) {
        const state = confirmed({ ...config, model: model(source) });
        const historical = assistantEnd([{ type: "text", text: "previous answer" }], "stop", {
          provider: previous.provider,
          model: previous.id,
        });
        const block = '诊断日志：{"status":200,"message":"finished"}\n';
        const history = Array.from({ length: scenario === "normal" ? 34 : 63 }, (_, index) =>
          sessionMessage(`old-${index}`, index ? `old-${index - 1}` : null, {
            role: "user",
            content: block.repeat(1000),
          }),
        );
        writeSession(state.sessionFile!, state.sessionId!, config.cwd, [
          ...history,
          sessionMessage("answer", history.at(-1)!.id, {
            ...historical.message,
            usage: { totalTokens: 207_592 },
          }),
          sessionMessage("kept", "answer", {
            role: "user",
            content: block.repeat(scenario === "oversized retained tail" ? 63_000 : 2100),
          }),
        ]);
        return state;
      },
    });

    const routed = scenario === "routed";
    const geminiPools = routed
      ? new GeminiPoolRouter({
          priority: () => ["google-ai-ultra", "antigravity-acp"],
          acpReady: () => true,
          acpRows: () => [],
          changed: () => {},
        })
      : undefined;
    geminiPools?.setModels([acp, ultra].map((physical) => ({ id: model(physical) })));
    const { ws, agent } = workspaceWithPi(h, { geminiPools }, model(source));
    const accepted = vi.fn();
    h.session.on("user_message_accepted", accepted);
    if (scenario !== "cold") await h.session.ensureStarted();
    if (scenario !== "cold" && scenario !== "same provider" && !routed) {
      await ws.sendMessage(`/model ${model(target)}`, agent.id);
      expect(ws.getInfo().agents[0].model).toBe(model(target));
    }
    const sending = ws.sendMessage("One user prompt", agent.id);

    if (scenario !== "normal" && scenario !== "same provider") {
      const compact = await waitForWrite(h, "compact");
      const client = h.clients[0];
      client.event({ ...piFrame("compaction_start"), reason: "manual" });
      expect(ws.getMessages().flatMap((msg) => msg.events ?? [])).toContainEqual(
        expect.objectContaining({
          kind: "compact",
          content: expect.stringContaining("Compacting context") as unknown,
        }),
      );
      expect(promptTexts(client.wire)).toEqual([]);
      expect(ws.getMessages().find((msg) => msg.content === "One user prompt")?.status).toBe(
        "starting",
      );
      expect(accepted).not.toHaveBeenCalled();
      expect(h.done).not.toHaveBeenCalled();

      if (scenario === "cancelled" || scenario === "stopped") {
        if (scenario === "cancelled") {
          client.event({
            ...piFrame("compaction_end"),
            reason: "manual",
            aborted: true,
            result: undefined,
          });
          client.respond(compact, undefined, false);
        } else await ws.interruptAgent(agent.id);
        await sending;
        expect(promptTexts(client.wire)).toEqual([]);
        expect(accepted).not.toHaveBeenCalled();
        expect(ws.getMessages().find((msg) => msg.content === "One user prompt")?.status).toBe(
          "error",
        );
        expect(fs.readFileSync(client.sessionFile, "utf8")).not.toContain('"type":"compaction"');
        expect(h.session.isRunning).toBe(false);
        return;
      }

      const result = {
        summary: "Kept history",
        firstKeptEntryId: "kept",
        tokensBefore: 1_180_000,
        estimatedTokensAfter: 23,
      };
      fs.appendFileSync(
        client.sessionFile,
        JSON.stringify({
          id: "checkpoint",
          parentId: "kept",
          type: "compaction",
          timestamp: new Date().toISOString(),
          ...result,
        }) + "\n",
      );
      client.event({ ...piFrame("compaction_end"), reason: "manual", result });
      expect(promptTexts(client.wire)).toEqual([]);
      client.respond(compact, result);
    }

    await sending;
    const client = h.clients[0];
    if (scenario === "oversized retained tail") {
      expect(ws.getMessages().find((msg) => msg.content === "One user prompt")?.status).toBe(
        "error",
      );
      for (const cold of [false, true]) {
        if (cold) await h.session.retireIdleProcess(new AbortController().signal);
        await expect(h.session.send("Retry the input")).resolves.toMatchObject({
          disposition: "rejected",
          error: expect.stringContaining("retained Pi context exceeds") as unknown,
        });
      }
      expect(h.clients.flatMap(({ wire }) => promptTexts(wire))).toEqual([]);
      expect(h.clients.flatMap(({ wire }) => requests(wire, "compact"))).toHaveLength(1);
      return;
    }
    expect(promptTexts(client.wire)).toEqual(["One user prompt"]);
    if (scenario === "normal" || scenario === "same provider")
      expect(requests(client.wire, "compact")).toEqual([]);
    client.event(piFrame("agent_start"));
    client.event(capturedUserEnd("One user prompt"));
    finishRecordedAssistant(client.event);
    expect(accepted).toHaveBeenCalledOnce();
    expect(h.session.isRunning).toBe(false);
    expect(ws.getMessages().find((msg) => msg.content === "One user prompt")?.status).toBe("done");
  }
});

it("resolves legacy effort-qualified ACP model IDs to canonical models while preserving effort intent", async () => {
  const canonical = {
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
  const h = harness({
    config: { model: "antigravity-acp/claude-opus-5-5-high" },
    startupModel: { provider: "antigravity-acp", id: "gemini-3.8-flash" },
    models: [canonical, { provider: "antigravity-acp", id: "gemini-3.8-flash" }],
  });
  await h.session.ensureStarted();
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

  // Restoring a persisted workspace/aside with a legacy variant normalizes in memory
  // without marking transcript/disk state dirty.
  const dir = temp();
  let restoredConfig: SessionConfig | undefined;
  const registry = stubLocalRegistry("Local", {
    createSession: () => h.session,
    restoreSession: (_id, state) => {
      restoredConfig = state.config;
      return h.session;
    },
  });
  const restored = Workspace.fromState(
    {
      id: "ws-legacy-claude",
      name: "Archived",
      project: "demo",
      hostId: "local",
      cwd: dir,
      createdAt: 1,
      archivedAt: 2,
      agents: [
        {
          id: "a1",
          name: "Perseus",
          model: "antigravity-acp/claude-opus-5-5-high",
          avatar: "p",
          color: "#fff",
          isDefault: true,
          session: {
            sessionId: "s1",
            config: {
              cwd: dir,
              backend: "pi",
              model: "antigravity-acp/claude-opus-5-5-high",
            },
            usage: { ...emptyUsage },
          },
        },
      ],
      messages: [],
    },
    registry,
  );
  expect(restored.hasChanges()).toBe(false);
  expect(restored.agents.get("a1")?.info.model).toBe("antigravity-acp/claude-opus-5-5");
  expect(restoredConfig).toMatchObject({
    model: "antigravity-acp/claude-opus-5-5",
    effort: "high",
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

it("canonicalizes legacy effort-qualified ACP /model switches without a not-in-list warning while applying implied effort", async () => {
  const opus = {
    provider: "antigravity-acp",
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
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
  const flash = {
    provider: "antigravity-acp",
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    reasoning: true,
  };
  const h = harness({
    config: { model: "antigravity-acp/gemini-3.8-flash", effort: "low" },
    startupModel: { provider: "antigravity-acp", id: "gemini-3.8-flash" },
    models: [flash, opus],
  });
  const { ws, agent } = workspaceWithPi(
    h,
    {
      modelOptions: () => [
        {
          id: "antigravity-acp/gemini-3.8-flash",
          label: "Gemini 3.8 Flash",
          backend: "pi",
          effortLevels: ["low", "medium", "high"],
        },
        {
          id: "antigravity-acp/claude-opus-5-5",
          label: "Claude Opus 5.5",
          backend: "pi",
          effortLevels: ["low", "medium", "high"],
        },
      ],
    },
    "antigravity-acp/gemini-3.8-flash",
  );
  await h.session.ensureStarted();

  await ws.sendMessage("/model antigravity-acp/claude-opus-5-5-high", agent.id);
  const switchReply = ws.getMessages().at(-1)!.content;
  expect(switchReply).toContain("**Claude Opus 5.5**");
  expect(switchReply).not.toContain("not in the model list");
  expect(switchReply).not.toContain("claude-opus-5-5-high");
  expect(ws.getInfo().agents[0].model).toBe("antigravity-acp/claude-opus-5-5");
  expect(h.session.getState().config).toMatchObject({
    model: "antigravity-acp/claude-opus-5-5",
    effort: "high",
  });
  await vi.waitFor(() => {
    expect(requests(h.clients[0].wire, "set_model")).toContainEqual(
      expect.objectContaining({ provider: "antigravity-acp", modelId: "claude-opus-5-5" }),
    );
    expect(requests(h.clients[0].wire, "set_thinking_level")).toContainEqual(
      expect.objectContaining({ level: "high" }),
    );
  });

  // Lowering effort then re-issuing the legacy -high model ID updates effort cleanly.
  await ws.sendMessage("/effort low", agent.id);
  await vi.waitFor(() => expect(h.session.optionsPending).toBe(false));
  await ws.sendMessage("/model antigravity-acp/claude-opus-5-5-high", agent.id);
  const effortReply = ws.getMessages().at(-1)!.content;
  expect(effortReply).toContain("set to **high**");
  expect(effortReply).not.toContain("not in the model list");
  expect(effortReply).not.toContain("moves from Claude Opus 5.5 to");
  expect(h.session.getState().config).toMatchObject({
    model: "antigravity-acp/claude-opus-5-5",
    effort: "high",
  });
  await vi.waitFor(() => expect(h.session.optionsPending).toBe(false));

  // Re-issuing when already on canonical Opus at high reports already running.
  await ws.sendMessage("/model antigravity-acp/claude-opus-5-5-high", agent.id);
  expect(ws.getMessages().at(-1)!.content).toBe("**Pi** already runs on **Claude Opus 5.5**.");
});
