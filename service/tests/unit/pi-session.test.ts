// @module-tag mixed-tier
import { deferred } from "./helpers/async";
import { migrateInstance, migrationTest } from "./helpers/migrate-instance";
import { performance } from "node:perf_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ACP_PREPARE_STEP } from "../../src/session/acp/auth";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { PiSession } from "../../src/session/pi";
import type { SessionConfig, SessionState, StreamEvent } from "../../src/session/types";

import { piFrame, piReply } from "../snap/pi-wire";
import { piHarness, writeSession, type PiHarnessOverrides } from "./helpers/pi-session-harness";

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
const { tempDir: temp, cleanup } = files;
const harness = (options?: PiHarnessOverrides) => piHarness(files, options);

function requests(wire: Frame[], type: string) {
  return wire.filter((frame) => frame.type === type);
}

function promptTexts(wire: Frame[] = []) {
  return requests(wire, "prompt").map((frame) => frame.message);
}

function saved(cfg: SessionConfig): SessionState {
  const session = new PiSession(cfg);
  cleanup.push(() => session.dispose());
  return { ...session.getState(), sessionId: "saved" };
}

function confirmed(cfg: SessionConfig): SessionState {
  const file = path.join(cfg.cwd, "saved.jsonl");
  writeSession(file, "saved", cfg.cwd, [
    sessionMessage("one", null, { role: "user", content: "first" }),
  ]);
  return { ...saved(cfg), sessionFile: file };
}

function assistantStart() {
  return piFrame("message_start", { role: "assistant" });
}

function assistantEnd(
  content: Array<Record<string, unknown>>,
  stopReason = "stop",
  fields?: { errorMessage?: string; provider?: string; model?: string; yaatLimitReset?: number },
) {
  const frame = piFrame("message_end", { role: "assistant" });
  return { ...frame, message: { ...frame.message, content, stopReason, ...fields } };
}

const silentWorkspaceCallbacks = {
  onNewMessage: () => {},
  onStreamEvent: () => {},
  onMessageDone: () => {},
} satisfies WorkspaceCallbacks;

function workspaceFor(h: SessionHarness, callbacks: Partial<WorkspaceCallbacks> = {}) {
  const registry = stubLocalRegistry("Local", {
    createSession: () => h.session,
    restoreSession: (_id, state) => PiSession.fromState(state),
  });
  const ws = new Workspace("ws", "test", "project", "local", h.dir, registry, {
    ...silentWorkspaceCallbacks,
    ...callbacks,
  });
  return { ws, registry };
}

function workspaceWithPi(h: SessionHarness, callbacks?: Partial<WorkspaceCallbacks>) {
  const { ws, registry } = workspaceFor(h, callbacks);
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
    ).toEqual({ error, recycle: true });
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

migrationTest("resumes the exact migrated Pi leaf without sending a new prompt", async () => {
  const h = harness({
    state(cfg) {
      const state = confirmed(cfg);
      const base = path.join(cfg.cwd, "instance");
      const repo = path.join(cfg.cwd, "checkout");
      fs.mkdirSync(repo);
      const old = path.join(base, "pi-sessions", "ws", "native.jsonl");
      fs.mkdirSync(path.dirname(old), { recursive: true });
      fs.renameSync(state.sessionFile!, old);
      state.sessionFile = old;
      const workspace = { agents: [{ session: state }] };
      const cache = path.join(base, ".agent-team/cache/workspaces");
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(path.join(cache, "ws.json"), JSON.stringify(workspace));
      migrateInstance(base, repo);
      const restored = JSON.parse(
        fs.readFileSync(path.join(base, "cache/workspaces/ws.json"), "utf8"),
      ) as typeof workspace;
      return restored.agents[0].session;
    },
  });
  await h.session.ensureStarted();
  expect(h.factory.mock.calls[0][0].args).toContain(
    path.join(fs.realpathSync(h.dir), "instance/logs/pi-sessions/ws/native.jsonl"),
  );
  expect(promptTexts(h.clients[0].wire)).toEqual([]);
});

describe("Pi deployment retirement", { tags: ["fast"] }, () => {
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
});

describe("Pi boundary steering", () => {
  async function setup(override?: PiHarnessOverrides) {
    const h = harness(override);
    const claim = vi.fn(() => true);
    const finish = vi.fn();
    h.session.setBoundarySteerSource(() => ({
      envelope: { text: "follow", inputId: "B" },
      claim,
      finish,
    }));
    await h.session.send("first");
    const client = h.clients[0];
    const boundary = (open = () => true) =>
      h.register.mock.calls[0][0].onOp!({ kind: "steer", open });
    readRecordedPrompt(client.event);
    const write = () =>
      vi.waitFor(() => {
        const frame = client.wire.find((item) => item.type === "steer");
        expect(frame).toBeDefined();
        return frame!;
      });
    return { ...h, client, boundary, write, claim, finish };
  }

  it("never writes after the boundary expires during the durable claim", async () => {
    const h = await setup();
    let open = true;
    h.claim.mockImplementation(() => {
      open = false;
      return true;
    });
    await h.boundary(() => open);
    expect(h.finish.mock.calls).toEqual([["rejected"]]);
    expect(requests(h.client.wire, "steer")).toHaveLength(0);
  });

  it("releases the steer cycle during compaction and replaces it after a retry", async () => {
    const h = await setup();
    const changed = vi.fn();
    h.session.on("steer_turn_changed", changed);
    const before = h.session.steerTurnId;
    expect(before).toEqual(expect.any(String));
    h.client.event(piFrame("agent_end"));
    expect(h.session.steerTurnId).toBeNull();
    h.client.event(piFrame("compaction_start"));
    await h.boundary();
    expect(h.claim).not.toHaveBeenCalled();
    h.client.event(piFrame("compaction_end"));
    expect(h.session.steerTurnId).toBeNull();
    h.client.event(piFrame("agent_start"));
    const retry = h.session.steerTurnId;
    expect(retry).toEqual(expect.any(String));
    expect(retry).not.toBe(before);
    h.client.event(piFrame("agent_end"));
    h.client.event(piFrame("agent_settled"));
    expect(changed.mock.calls).toEqual([[null], [retry], [null]]);
  });

  it("withholds the steer cycle during an in-run compaction", async () => {
    const h = await setup();
    const changed = vi.fn();
    h.session.on("steer_turn_changed", changed);
    const cycle = h.session.steerTurnId;
    expect(cycle).toEqual(expect.any(String));
    h.client.event(piFrame("compaction_start"));
    expect(h.session.steerTurnId).toBeNull();
    await h.boundary();
    expect(h.claim).not.toHaveBeenCalled();
    h.client.event(piFrame("compaction_end"));
    expect(h.session.steerTurnId).toBe(cycle);
    expect(changed.mock.calls).toEqual([[null], [cycle]]);
  });

  it("never exposes a steer cycle while an active Pi provider is ACP", async () => {
    const model = { provider: "antigravity-acp", id: "test" };
    const h = await setup({
      startupModel: model,
      models: [model],
      options: { env: { AGY_ACP_BIN: process.execPath } },
    });
    expect(h.session.isRunning).toBe(true);
    expect(h.session.steerTurnId).toBeNull();
    await h.boundary();
    expect(h.claim).not.toHaveBeenCalled();
    expect(requests(h.client.wire, "steer")).toHaveLength(0);
  });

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

  it("keeps a denial definitive when it arrives just before settlement", async () => {
    const h = await setup();
    const handoff = h.boundary();
    const frame = await h.write();
    h.client.respond(frame, undefined, false);
    h.client.event(piFrame("agent_settled"));
    await handoff;
    expect(h.finish.mock.calls).toEqual([["rejected"]]);
  });

  it("reports a written steer as unknown when Pi exits before confirming it", async () => {
    const h = await setup();
    const handoff = h.boundary();
    await h.write();
    h.client.disconnect();
    await handoff;
    expect(h.session.steerTurnId).toBeNull();
    expect(h.finish.mock.calls).toEqual([["outcome_unknown"]]);
  });

  it("does not infer unread from settlement after Pi admitted the native steer", async () => {
    const h = await setup();
    const handoff = h.boundary();
    const frame = await h.write();
    h.client.event({ ...piReply("steer"), id: frame.id });
    await handoff;
    h.client.event(piFrame("agent_settled"));
    expect(h.finish.mock.calls).toEqual([["outcome_unknown"]]);
  });

  it("treats a malformed reply after write as unknown, never a rejection", async () => {
    const h = await setup();
    const handoff = h.boundary();
    const frame = await h.write();
    // Drop the acknowledgement payload after the real write. Without proof of
    // rejection this input must not be sent a second time.
    const broken = piReply("steer");
    delete broken.data;
    delete broken.success;
    h.client.event({ ...broken, id: frame.id });
    await handoff;
    expect(h.finish.mock.calls).toEqual([["outcome_unknown"]]);
  });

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

describe("PiSession ACP readiness", () => {
  const acp = { provider: "antigravity-acp", id: "sample" };
  const rejected = {
    disposition: "rejected",
    error: `Antigravity ACP runtime is not ready. ${ACP_PREPARE_STEP}`,
  };

  function stubRuntime(runtime = path.join(temp(), "agy")) {
    fs.writeFileSync(runtime, "not run", { mode: 0o700 });
    return runtime;
  }

  it.each([undefined, "sample"])(
    "rejects an ACP turn on model %s before writing and retries in the same Pi after setup",
    async (model) => {
      const home = temp();
      const h = harness({
        config: { model },
        options: { env: { HOME: home, USERPROFILE: home, PATH: "", AGY_ACP_BIN: "" } },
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

      const dir = path.join(home, ".local", "opt", "agy-acp", "current");
      fs.mkdirSync(dir, { recursive: true });
      stubRuntime(path.join(dir, "agy_acp_server.par"));
      expect(await h.session.send("hello", { onBeforeWrite })).toEqual({ disposition: "started" });
      expect(onBeforeWrite).toHaveBeenCalledOnce();
      expect(h.factory).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["RPC error -32000: Authentication required", "antigravity-acp", true],
    ["RPC error -32000: Rate limit exceeded", "antigravity-acp", false],
    ["RPC error -32000: Authentication required", "mock", false],
  ])("makes %s actionable only for ACP (model %s)", async (errorMessage, provider, acp) => {
    const model = { provider, id: "test" };
    const options = { env: { AGY_ACP_BIN: stubRuntime() } };
    const { session, emit, done } = harness({ startupModel: model, models: [model], options });
    await session.send("hello");
    readRecordedPrompt(emit);
    emit(assistantEnd([], "error", { errorMessage }));
    emit(piFrame("agent_settled"));
    expect(done.mock.lastCall?.[0]).toMatchObject({
      kind: "error",
      content: acp
        ? (expect.stringContaining("/login antigravity-acp in standalone host Pi") as unknown)
        : errorMessage,
    });
  });

  it("redirects setup and policy changes for both ACP aliases even with a ready runtime", async () => {
    const h = harness({
      options: { env: { AGY_ACP_BIN: stubRuntime() } },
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
  it("applies reloaded offline mode and package exclusions at the next launch", async () => {
    const dataDir = temp();
    const packages = ["keep", "drop"].map((name) => path.join(dataDir, name));
    for (const directory of packages) fs.mkdirSync(directory);
    const h = harness({
      config: { piAgentDir: undefined, dataDir, piPackages: packages, piOffline: false },
    });
    h.session.setPiConfig({ piPackages: packages, piExcludePackages: ["drop"], piOffline: true });
    await h.session.ensureStarted();
    const settings = fs.readFileSync(path.join(dataDir, "state/pi-home/settings.json"), "utf8");
    expect(JSON.parse(settings)).toMatchObject({ packages: [fs.realpathSync.native(packages[0])] });
    expect(h.factory.mock.calls[0][0].env?.PI_OFFLINE).toBe("1");
  });

  it("sends manual compaction as its own RPC and updates workspace context without prompting", async () => {
    const h = harness({ state: confirmed });
    const { ws, agent, registry } = workspaceWithPi(h);
    const sending = ws.sendMessage("/compact Keep\ndecisions", agent.id);
    const frame = await vi.waitFor(() => {
      const last = h.clients[0]?.wire.at(-1);
      expect(last?.type).toBe("compact");
      return last!;
    });
    const c = h.clients[0];
    expect(frame.customInstructions).toBe("Keep\ndecisions");
    const result = {
      summary: "S",
      firstKeptEntryId: "kept",
      tokensBefore: 1234,
      estimatedTokensAfter: 17,
    };
    c.event({ type: "compaction_start", reason: "manual" });
    c.event({ type: "compaction_end", reason: "manual", result });
    c.respond(frame, result);
    await sending;
    expect(promptTexts(c.wire)).toEqual([]);
    expect(h.session.isRunning).toBe(false);
    const expected = { tokens: 17, window: 100, estimated: true };
    expect(workspaceContext(ws)).toEqual(expected);
    expect(workspaceContext(Workspace.fromState(ws.getState(), registry))).toEqual(expected);
  });

  it("settles a recorded failed compact without creating a prompt or a running turn", async () => {
    const h = harness();
    const events: StreamEvent[] = [];
    h.session.on("event", (event: StreamEvent) => events.push(event));
    await h.session.ensureStarted();
    const client = h.clients[0];
    const pending = h.session.send("/compact");
    const request = await vi.waitFor(() => {
      const frame = client.wire.at(-1)!;
      expect(frame.type).toBe("compact");
      return frame;
    });
    const tape = fs.readFileSync(path.join(__dirname, "fixtures/pi-compact-empty.jsonl"), "utf8");
    for (const line of tape.trim().split("\n")) {
      const frame = JSON.parse(line) as Frame;
      client.event(frame.id ? { ...frame, id: request.id } : frame);
    }
    await expect(pending).resolves.toEqual({ disposition: "handled" });
    expect(events.find((event) => event.kind === "error")?.content).toContain("Nothing to compact");
    expect(promptTexts(client.wire)).toEqual([]);
    expect(h.session.isRunning).toBe(false);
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

  it("discovers levels from each model's metadata, not the catalog session level list", async () => {
    const thinkingLevelMap = { off: null, xhigh: "extra", max: "max" };
    const models = [
      { provider: "mock", id: "plain", reasoning: false },
      { provider: "mock", id: "extended", reasoning: true, thinkingLevelMap },
    ];
    const h = harness({ models });
    await h.session.ensureStarted();
    expect(h.session.getAvailableModels().map((m) => m.effortLevels)).toEqual([
      ["off"],
      ["minimal", "low", "medium", "high", "xhigh", "max"],
    ]);
  });

  it("restores a persistently claimed steer as unknown and drains only the next FIFO input", async () => {
    const h = harness();
    const { ws } = workspaceFor(h, { onSaveNow: () => saveWorkspace(h.dir, ws.getState()) });
    cleanup.push(() => closeHistory(h.dir));
    const agent = ws.addAgent("Pi", "mock/test", "", "", { backend: "pi" });
    saveIndex(h.dir, [ws.id]);
    await ws.sendMessage("first", agent.id);
    const client = h.clients[0];
    client.event({ type: "agent_start" });
    client.event({ type: "message_end", message: { role: "user" } });
    ws.deliver(
      "lead follow",
      { role: "lead", name: "Lead", workspaceId: "lead" },
      "[From the lead] follow",
    );
    await ws.sendMessage("next", agent.id);
    const boundary = h.register.mock.calls[0][0].onOp!({ kind: "steer", open: () => true });
    const frame = await vi.waitFor(() => {
      const steer = client.wire.find((item) => item.type === "steer");
      expect(steer?.message).toContain("[From the lead] follow");
      return steer!;
    });
    client.respond(frame, { disposition: "queued" });
    await boundary;
    const persisted = loadAll(h.dir)[0];
    expect(persisted.messages?.find((msg) => msg.content === "lead follow")?.status).toBe(
      "dispatching",
    );
    const fresh = harness();
    const registry = stubLocalRegistry("Local", {
      createSession: () => fresh.session,
      restoreSession: () => fresh.session,
    });
    const restored = Workspace.fromState(persisted, registry);
    restored.settlePlainDispatchingOnRestore();
    restored.dequeueNext(agent.id);
    await vi.waitFor(() => expect(promptTexts(fresh.clients[0]?.wire)).toEqual(["next"]));
    expect(restored.getMessages().find((msg) => msg.content === "lead follow")?.status).toBe(
      "outcome_unknown",
    );
    client.event({ type: "agent_settled" });
    await ws.dispose();
    await restored.dispose();
  });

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
    let observe!: import("../../src/acp-proxy/limit-evidence").ObserveRequest;
    const registerSession = vi.fn((callback: typeof observe) => {
      observe = callback;
      return { url: "private", dispose: vi.fn() };
    });
    const adapter = new PiProviderAdapter({ url: "public", registerSession });
    const env: NodeJS.ProcessEnv = {};
    adapter.bind(env, ".", undefined, undefined, true);
    expect(env.AGY_ACP_CCPA_BASE_URL).toBe("public");
    expect(registerSession).not.toHaveBeenCalled();
    adapter.bind({}, ".");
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
    observe("fetchAvailableModels")!(failure);
    expect(adapter.explain(error)).toMatch(/502.*closed before response headers/);
    const paused = {
      ...failure,
      status: 503,
      errorClass: "circuit_breaker",
      retryAfterMs: 1201,
    } as const;
    using clock = vi.spyOn(performance, "now").mockReturnValue(0);
    observe("fetchAvailableModels")!(paused);
    expect(adapter.explain(error)).toMatch(/503.*no upstream connection was attempted.*2s/i);
    observe("streamGenerateContent")!({ ...failure, operation: "streamGenerateContent" });
    expect(adapter.explain("streamGenerateContent failed")).toMatch(/502/);
    expect(adapter.explain(error + ": authentication required")).toMatch(
      /^Antigravity ACP authentication failed/,
    );
    expect(adapter.explain(error + ": 429")).toBe(error + ": 429");
    expect(adapter.explain("retrieveUserQuotaSummary failed")).toBe(
      "retrieveUserQuotaSummary failed",
    );
    const timeout =
      "Antigravity ACP session/prompt timed out: no progress for 600000ms: authentication required; fetchAvailableModels failed\nquota";
    const rpc = "Pi is already processing a turn";
    expect(adapter.explain(rpc)).toBe(rpc);
    observe("streamGenerateContent")!({
      ...paused,
      operation: "streamGenerateContent",
      retryAfterMs: 180000,
    });
    clock.mockReturnValue(600000);
    const explanation = adapter.explain(timeout);
    expect(explanation).toMatch(/^YAAT.*503.*No upstream connection was attempted/);
    expect(explanation.endsWith(timeout)).toBe(true);
    expect(explanation).not.toContain("Retry after");
    observe("streamGenerateContent")!({ kind: "response", model: "m", limited: false });
    expect(adapter.explain(timeout)).toBe(timeout);
    const retry = observe("fetchAvailableModels")!;
    expect(adapter.explain(error)).toMatch(/503/);
    retry({ kind: "quota", exhausted: new Map() });
    expect(adapter.explain(error)).toBe(error);
    const stale = observe("fetchAvailableModels")!;
    stale(paused);
    adapter.begin("antigravity-acp", "m");
    stale(paused);
    expect(adapter.explain(error)).toBe(error);
  });

  it("binds ACP transport evidence to the admitted request's turn and final provider failure", async () => {
    const model = { provider: "antigravity-acp", id: "test" };
    let observe!: import("../../src/acp-proxy/limit-evidence").ObserveRequest;
    let monitor: import("../../src/acp-proxy/monitor-usage").MonitorObserver | undefined;
    const recordUsage = vi.fn();
    const url = "http://127.0.0.1:12345";
    const h = harness({
      startupModel: model,
      models: [{ ...model, thinkingLevelMap: { high: "test-high" } }],
      options: {
        env: { AGY_ACP_CCPA_BASE_URL: undefined, AGY_ACP_BIN: process.execPath },
        recordUsage,
        provider: new PiProviderAdapter({
          url,
          registerSession: (callback, usage) => {
            observe = callback;
            monitor = usage;
            return { url, dispose: () => {} };
          },
        }),
      },
    });
    const resetsAt = Math.floor(Date.now() / 1000) + 900;
    const limits: unknown[] = [];
    h.session.on("event", (_e, _context, limit) => {
      if (limit) limits.push(limit);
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
    expect(monitor?.activeModel()).toBe(model.id);
    monitor?.record({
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
      observe("fetchAvailableModels")!({
        kind: "proxy_error",
        operation: "fetchAvailableModels",
        status: 502,
        model: "unknown",
        attempts: 2,
        errorClass: "pre_header_eof",
      });
    const previous = observe("streamGenerateContent")!;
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
      for (const reply of replies) observe("streamGenerateContent")!(reply);
      end(error);
    }
    expect(limits).toEqual([]);
    await begin();
    observe("streamGenerateContent")!({ ...response, model: "test-high" });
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
    readRecordedPrompt(h.clients[0].event);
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
    expect(await followup).toEqual({ disposition: "started" });
    expect(h.clients[0].end).toHaveBeenCalledOnce();
    expect(h.clients).toHaveLength(2);
    expect(h.session.sessionId).toBe(sessionId);
  });

  it.each(["final", "retry-success", "unknown-delivery", "bare"])(
    "only promotes turn-final native evidence (%s)",
    async (scenario) => {
      const h = harness();
      const resetsAt = Math.floor(Date.now() / 1000) + 90;
      const limits: unknown[] = [];
      h.session.on("event", (_e, _context, limit) => {
        if (limit) limits.push(limit);
      });
      await h.session.send("work");
      const { emit: event } = h;
      event(piFrame("agent_start"));
      if (scenario !== "unknown-delivery") event(piFrame("message_end", { role: "user" }));
      event(assistantStart());
      event(
        assistantEnd([{ type: "text", text: "429 refusal" }], "error", {
          errorMessage: "429 refusal",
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
    for (let i = 0; i < 25; i++) {
      emit({
        type: "extension_ui_request",
        id: "ui",
        method: "setStatus",
        statusKey: `s${i}`,
        statusText: "x".repeat(255) + "🐈",
      });
      emit({
        type: "extension_ui_request",
        id: "ui",
        method: "setWidget",
        widgetKey: `w${i}`,
        widgetLines: Array<string>(20).fill("x".repeat(300)),
      });
    }
    const [saved] = ws.getExtensionUi();
    expect(saved.statuses).toHaveLength(16);
    expect(saved.statuses[0]).toEqual({ key: "s9", text: "x".repeat(255) });
    expect(saved.widgets).toHaveLength(8);
    expect(saved.widgets[0]).toMatchObject({
      key: "w17",
      lines: Array<string>(12).fill("x".repeat(256)),
    });
    emit({
      type: "extension_ui_request",
      id: "ui",
      method: "setStatus",
      statusKey: "s24",
      statusText: null,
    });
    expect(ws.getExtensionUi()).toEqual([saved]);
    session.resetContext();
    emit({
      type: "extension_ui_request",
      id: "ui",
      method: "setStatus",
      statusKey: "late",
      statusText: "obsolete",
    });
    expect(ws.getExtensionUi()).toEqual([
      { workspaceId: ws.id, agentId: agent.id, processGeneration: 1, statuses: [], widgets: [] },
    ]);
  });
});

describe("native Pi session recovery", () => {
  it.each(["wrong owner", "malformed row"])(
    "refuses a saved session with %s before spawning",
    async (invalid) => {
      const h = harness({ state: confirmed });
      const file = h.state!.sessionFile!;
      if (invalid === "wrong owner") writeSession(file, "wrong", h.dir, []);
      else fs.appendFileSync(file, "{broken}\n");
      await expect(h.session.ensureStarted()).rejects.toThrow(
        invalid === "wrong owner" ? /header/ : SyntaxError,
      );
      expect(h.factory).not.toHaveBeenCalled();
    },
  );
});
describe("PiSession interrupt recovery", () => {
  it(
    "retires an unconfirmed interrupt generation and drops its late settled, exit and stats",
    { tags: ["fast"] },
    async () => {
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
    },
  );
});
