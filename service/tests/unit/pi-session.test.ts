// @module-tag mixed-tier
import { emptyUsage } from "./fakes";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startCcpaProxy } from "../../src/acp-proxy/proxy";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { PiSession } from "../../src/session/pi";

import { formatReportMarker } from "../../src/session/types";
import { piFrames } from "../snap/pi-wire";
import { piHarness, type PiHarnessOverrides } from "./helpers/pi-session-harness";
import { writeSession } from "./helpers/pi-wire-harness";
import { workspaceCallbacks } from "./helpers/workspace-fixture";

import {
  piSessionTestFiles,
  stubLocalRegistry,
  capturedUserEnd,
  type PiTestRequest as Frame,
} from "./helpers/pi-test-scenarios";

type SessionHarness = ReturnType<typeof harness>;
const files = piSessionTestFiles("pi-session-test-");
const harness = (options?: PiHarnessOverrides) => piHarness(files, options);

function requests(wire: Frame[], type: string) {
  return wire.filter((frame) => frame.type === type);
}

function promptTexts(wire: Frame[] = []) {
  return requests(wire, "prompt").map((frame) => frame.message);
}

function workspaceWithPi(h: SessionHarness, callbacks: Partial<WorkspaceCallbacks>) {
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

describe("PiSession dispatch and stream state", () => {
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
    const compact = await vi.waitFor(() => {
      const frame = client.wire.find((item) => item.type === "compact");
      expect(frame).toBeDefined();
      return frame!;
    });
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

  it("uses the public ACP proxy for catalog probes and a private route for a session", async () => {
    const proxy = await startCcpaProxy({ baseDir: files.tempDir() });
    const registerSession = vi.spyOn(proxy, "registerSession");
    const adapter = new PiProviderAdapter(proxy);
    try {
      const catalog: NodeJS.ProcessEnv = {};
      adapter.bind(catalog, undefined, true);
      expect(catalog.AGY_ACP_CCPA_BASE_URL).toBe(proxy.url);
      expect(registerSession).not.toHaveBeenCalled();
      const env: NodeJS.ProcessEnv = {};
      adapter.bind(env, undefined, false, { piSessionId: "session" });
      expect(env.AGY_ACP_CCPA_BASE_URL).toBe(proxy.url);
      expect(env.YAAT_CCPA_ROUTE_URL).toMatch(`${proxy.url}/_yaat/`);
    } finally {
      adapter.dispose();
      await proxy.close();
    }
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

it("refuses a saved session with empty cwd before spawning", async () => {
  const h = harness({
    state: (config) => ({
      config,
      sessionId: "saved",
      sessionFile: path.join(config.cwd, "saved.jsonl"),
      usage: emptyUsage,
    }),
  });
  h.session.setPiConfig({ cwd: process.cwd() });
  writeSession(h.state!.sessionFile!, "saved", "");
  await expect(h.session.ensureStarted()).rejects.toThrow(/header/);
  expect(h.factory).not.toHaveBeenCalled();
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
