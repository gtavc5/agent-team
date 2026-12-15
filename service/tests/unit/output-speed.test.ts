import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  formatTokensPerSecond,
  isOutputSpeed,
  TurnOutputSpeed,
  type OutputSpeed,
} from "../../../shared/output-speed";
import { isServerWsMessage } from "../../../shared/ws-protocol";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage } from "../../src/session/codex-rpc";
import type { StreamEvent } from "../../src/session/types";
import { summarizeMessages } from "../../src/workspace/summary";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { appServerConnection } from "../snap/app-server-connection";
import { piFrame } from "../snap/pi-wire";
import { FakeHost } from "./fakes";
import { codexFields, withId } from "./fixtures/codex-wire";
import { piHarness } from "./helpers/pi-session-harness";
import { piSessionTestFiles } from "./helpers/pi-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

const piFiles = piSessionTestFiles("output-speed-pi-");

afterEach(() => {
  CodexSession.hooks = null;
  vi.useRealTimers();
});

describe("OutputSpeed formatting, validation, and accumulation", () => {
  it("formats tokens/sec matching dsh rounding and clamping rules", () => {
    expect(formatTokensPerSecond(42.6)).toBe("43");
    expect(formatTokensPerSecond(10)).toBe("10");
    expect(formatTokensPerSecond(9.96)).toBe("10");
    expect(formatTokensPerSecond(9.44)).toBe("9.4");
    expect(formatTokensPerSecond(9.0)).toBe("9");
    expect(formatTokensPerSecond(0.04)).toBe("0");
    expect(formatTokensPerSecond(-5)).toBe("0");
    expect(formatTokensPerSecond(Number.NaN)).toBe("0");
  });

  it("validates OutputSpeed payloads and protocol frames", () => {
    const valid: OutputSpeed = {
      tps: 50,
      outputTokens: 100,
      decodeMs: 2000,
      basis: "decode",
      ttftMs: 250,
    };
    expect(isOutputSpeed(valid)).toBe(true);
    expect(isOutputSpeed({ ...valid, ttftMs: 0 })).toBe(true);
    expect(isOutputSpeed({ ...valid, tps: 0 })).toBe(false);
    expect(isOutputSpeed({ ...valid, basis: "guess" })).toBe(false);
    expect(
      isServerWsMessage({
        type: "message_done",
        workspaceId: "w",
        messageId: "m",
        status: "done",
        content: "ok",
        outputSpeed: valid,
      }),
    ).toBe(true);
    expect(
      isServerWsMessage({
        type: "message_done",
        workspaceId: "w",
        messageId: "m",
        status: "done",
        content: "ok",
        outputSpeed: { tps: -1 },
      }),
    ).toBe(false);
  });

  it("accumulates multi-step decode stats, excludes pauses, falls back to model basis, and ignores zero tokens", () => {
    const acc = new TurnOutputSpeed();
    expect(
      acc.recordStep({ outputTokens: 0, stepStartAt: 0, firstDeltaAt: 100, stepEndAt: 500 }),
    ).toBeNull();
    expect(acc.recordStep({ outputTokens: undefined, stepStartAt: 0, stepEndAt: 500 })).toBeNull();
    expect(acc.snapshot()).toBeNull();

    const s1 = acc.recordStep({
      outputTokens: 60,
      stepStartAt: 1000,
      firstDeltaAt: 1200,
      stepEndAt: 4200,
      pausedAfterFirstDeltaMs: 2000,
    });
    expect(s1).toEqual({
      tps: 60,
      outputTokens: 60,
      decodeMs: 1000,
      basis: "decode",
      ttftMs: 200,
    });

    // Step 2: burst with stepEndAt === firstDeltaAt falls back to model basis.
    const s2 = acc.recordStep({
      outputTokens: 40,
      stepStartAt: 5000,
      firstDeltaAt: 6000,
      stepEndAt: 6000,
    });
    expect(s2).toEqual({
      tps: 50,
      outputTokens: 100,
      decodeMs: 2000,
      basis: "model",
      ttftMs: 600,
    });
  });
});

describe("PiSession output speed", () => {
  it("accumulates real output tokens across multi-step tool turns, excludes tool wait, and resets on retry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10_000);
    const h = piHarness(piFiles);
    const events: StreamEvent[] = [];
    h.session.on("event", (e: StreamEvent) => events.push(e));
    onTestFinished(() => h.session.dispose());

    const sending = h.session.send("run a tool");
    await vi.waitFor(() => expect(h.clients[0]?.wire.some((w) => w.type === "prompt")).toBe(true));
    const emit = h.clients[0].event;

    vi.setSystemTime(10_000);
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    // Step 1: start at 10_000, firstDelta at 10_300 (ttft=300), end at 11_300 (decode=1000ms, 50 tok -> 50 tok/s)
    emit(piFrame("message_start", { role: "assistant" }));
    vi.setSystemTime(10_300);
    emit(piFrame("message_update", { update: "toolcall_delta" }));
    vi.setSystemTime(11_300);
    const end1 = piFrame("message_end", { role: "assistant" });
    end1.message = {
      ...end1.message,
      stopReason: "toolUse",
      content: [],
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 },
    };
    emit(end1);

    // Tool runs for 5 seconds — must be excluded from decodeMs.
    emit({
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "pwd" },
    });
    vi.setSystemTime(16_300);
    emit({
      type: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "/tmp" }] },
    });

    // Transient retry between steps — must not leak stale step timestamps.
    emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: "rate limit",
    });
    vi.setSystemTime(18_300);
    emit({ type: "auto_retry_end", success: true });

    // Step 2: start at 18_300, firstDelta at 18_800 (ttft=500), end at 19_800 (decode=1000ms, 100 tok)
    emit(piFrame("message_start", { role: "assistant" }));
    vi.setSystemTime(18_800);
    const delta2 = piFrame("message_update", { update: "text_delta" });
    Object.assign(delta2.assistantMessageEvent!, {
      type: "text_delta",
      contentIndex: 0,
      delta: "Done.",
    });
    emit(delta2);
    vi.setSystemTime(19_800);
    const end2 = piFrame("message_end", { role: "assistant" });
    end2.message = {
      ...end2.message,
      stopReason: "stop",
      content: [{ type: "text", text: "Done." }],
      usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300 },
    };
    emit(end2);
    emit({ type: "agent_settled", aborted: false });
    await sending;

    const liveSpeeds = events.filter((e) => e.kind === "output_speed").map((e) => e.outputSpeed);
    expect(liveSpeeds).toEqual([
      { tps: 50, outputTokens: 50, decodeMs: 1000, basis: "decode", ttftMs: 300 },
      { tps: 75, outputTokens: 150, decodeMs: 2000, basis: "decode", ttftMs: 400 },
    ]);
    const terminal = events.find((e) => e.kind === "result");
    expect(terminal?.outputSpeed).toEqual({
      tps: 75,
      outputTokens: 150,
      decodeMs: 2000,
      basis: "decode",
      ttftMs: 400,
    });
  });
});

describe("CodexSession output speed", () => {
  it("tracks decode speed across steps, excludes tool wait, deduplicates tokenUsage frames, and clears on resetContext", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(20_000);
    let deliver!: (m: RpcMessage) => void;
    let turnCount = 0;
    CodexSession.hooks = {
      transport: () => {
        const peer = appServerConnection((m) => {
          if (!m.method || m.id == null) return;
          if (m.method === "initialize") deliver({ id: m.id, result: codexFields("initialize") });
          else if (m.method === "thread/start")
            deliver({ id: m.id, result: withId("thread/start", "thread", "thr_speed") });
          else if (m.method === "turn/start")
            deliver({ id: m.id, result: withId("turn/start", "turn", `turn_${++turnCount}`) });
        });
        deliver = peer.deliver;
        return peer.transport;
      },
    };

    const session = new CodexSession({ cwd: testDirectory("codex-speed-"), backend: "codex" });
    const events: StreamEvent[] = [];
    session.on("event", (e: StreamEvent) => events.push(e));
    onTestFinished(() => session.dispose());

    const sendPromise = session.send("do work");
    await vi.waitFor(() => expect(turnCount).toBe(1));
    const notify = (method: string, params: Record<string, unknown>) =>
      deliver({
        method,
        params: { ...codexFields(method), threadId: "thr_speed", turnId: "turn_1", ...params },
      });

    vi.setSystemTime(20_000);
    notify("turn/started", { turn: { id: "turn_1", status: "inProgress", error: null } });
    notify("item/started", { item: { type: "userMessage", id: "u1", content: [] } });
    notify("item/completed", { item: { type: "userMessage", id: "u1", content: [] } });

    // Step 1: TTFT 200ms, decode 400ms before tool, tool runs 3000ms, tokenUsage arrives 100ms after tool -> decode = 500ms
    vi.setSystemTime(20_200);
    notify("item/started", { item: { type: "agentMessage", id: "m1", text: "" } });
    notify("item/agentMessage/delta", { itemId: "m1", delta: "Checking..." });
    vi.setSystemTime(20_600);
    notify("item/completed", { item: { type: "agentMessage", id: "m1", text: "Checking..." } });
    notify("item/started", { item: { type: "commandExecution", id: "cmd1", command: "ls" } });
    vi.setSystemTime(23_600);
    notify("item/completed", {
      item: { type: "commandExecution", id: "cmd1", command: "ls", status: "completed" },
    });
    vi.setSystemTime(23_700);
    const usage1 = {
      modelContextWindow: 200_000,
      last: {
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 50,
        reasoningOutputTokens: 0,
        totalTokens: 1050,
      },
      total: {
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 50,
        reasoningOutputTokens: 0,
        totalTokens: 1050,
      },
    };
    notify("thread/tokenUsage/updated", { tokenUsage: usage1 });
    // Duplicate tokenUsage frame for the same checkpoint must be ignored.
    vi.setSystemTime(24_000);
    notify("thread/tokenUsage/updated", { tokenUsage: usage1 });

    // Step 2: starts at 23_700, firstDelta at 24_100 (ttft=400), tokenUsage at 24_600 (decode=500ms, 70 tok)
    vi.setSystemTime(24_100);
    notify("item/started", { item: { type: "agentMessage", id: "m2", text: "" } });
    notify("item/agentMessage/delta", { itemId: "m2", delta: "Done." });
    vi.setSystemTime(24_600);
    notify("item/completed", { item: { type: "agentMessage", id: "m2", text: "Done." } });
    notify("thread/tokenUsage/updated", {
      tokenUsage: {
        modelContextWindow: 200_000,
        last: {
          inputTokens: 1100,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 70,
          reasoningOutputTokens: 0,
          totalTokens: 1170,
        },
        total: {
          inputTokens: 2100,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 120,
          reasoningOutputTokens: 0,
          totalTokens: 2220,
        },
      },
    });
    notify("turn/completed", { turn: { id: "turn_1", status: "completed", error: null } });
    await sendPromise;

    const liveSpeeds = events.filter((e) => e.kind === "output_speed").map((e) => e.outputSpeed);
    expect(liveSpeeds).toEqual([
      { tps: 100, outputTokens: 50, decodeMs: 500, basis: "decode", ttftMs: 200 },
      { tps: 120, outputTokens: 120, decodeMs: 1000, basis: "decode", ttftMs: 300 },
    ]);
    const terminal = events.find((e) => e.kind === "result");
    expect(terminal?.outputSpeed).toEqual({
      tps: 120,
      outputTokens: 120,
      decodeMs: 1000,
      basis: "decode",
      ttftMs: 300,
    });

    session.resetContext();
    expect(session.sessionId).toBeNull();
  });
});

describe("Workspace output speed propagation, reopen hydration, and /clear reset", () => {
  it("propagates live and terminal outputSpeed, preserves it in summaries/reopen, and clears on /clear", async () => {
    const dir = testDirectory("ws-speed-");
    const host = new FakeHost();
    const agentUpdates: Array<OutputSpeed | undefined> = [];
    const donePatches: Array<OutputSpeed | undefined> = [];
    const streamKinds: string[] = [];
    const cb: WorkspaceCallbacks = {
      ...workspaceCallbacks,
      onAgentUpdated: (_wsId, agent) => agentUpdates.push(agent.outputSpeed),
      onStreamEvent: (_wsId, _msg, event) => streamKinds.push(event.kind),
      onMessageDone: (_wsId, _msgId, _status, _content, _events, patch) => {
        if (patch && "outputSpeed" in patch) donePatches.push(patch.outputSpeed);
      },
    };
    const ws = new Workspace("ws-1", "Speed", "proj", host.id, dir, workspaceRegistry(host), cb);
    const agent = ws.addAgent("Coder", "mock/model", "C", "#888", { backend: "pi" });
    const session = host.lastSession!;
    onTestFinished(() => ws.dispose());

    const step1: OutputSpeed = {
      tps: 45,
      outputTokens: 90,
      decodeMs: 2000,
      basis: "decode",
      ttftMs: 300,
    };
    const finalSpeed: OutputSpeed = {
      tps: 60,
      outputTokens: 180,
      decodeMs: 3000,
      basis: "decode",
      ttftMs: 350,
    };

    await ws.sendMessage("hello");
    // Pending speed arriving before first visible output attaches to the opened agent reply.
    session.emit("event", { kind: "output_speed", content: "", outputSpeed: step1 });
    expect(ws.getInfo().agents[0].outputSpeed).toEqual(step1);

    session.emit("event", { kind: "text_delta", content: "Hi!" });
    session.emit("event", { kind: "output_speed", content: "", outputSpeed: finalSpeed });
    session.emit("event", {
      kind: "result",
      content: "Hi!",
      context: { tokens: 500, window: 200_000, estimated: true },
      outputSpeed: finalSpeed,
    });
    session.isRunning = false;

    const reply = ws.getMessages().find((m) => m.kind === "agent")!;
    expect(reply.outputSpeed).toEqual(finalSpeed);
    expect(reply.events?.some((e) => e.kind === "output_speed")).toBe(false);
    expect(streamKinds).toContain("output_speed");
    expect(donePatches.at(-1)).toEqual(finalSpeed);
    expect(summarizeMessages([reply])[0].outputSpeed).toEqual(finalSpeed);

    // Reopen hydrates agent runtime outputSpeed from persisted messages.
    const reopened = Workspace.fromState(
      structuredClone(ws.getState()),
      workspaceRegistry(new FakeHost()),
    );
    onTestFinished(() => reopened.dispose());
    expect(reopened.getInfo().agents[0].outputSpeed).toEqual(finalSpeed);

    // /clear clears live runtime speed and prevents pre-clear speed from resurfacing on reopen.
    expect(ws.clearContext(agent.id)).toBe(true);
    expect(ws.getInfo().agents[0].outputSpeed).toBeUndefined();
    expect(agentUpdates.at(-1)).toBeUndefined();

    const reopenedAfterClear = Workspace.fromState(
      structuredClone(ws.getState()),
      workspaceRegistry(new FakeHost()),
    );
    onTestFinished(() => reopenedAfterClear.dispose());
    expect(reopenedAfterClear.getInfo().agents[0].outputSpeed).toBeUndefined();
  });

  it("reconciles live agent outputSpeed when a pending turn settles without opening a reply", () => {
    const dir = testDirectory("ws-speed-empty-");
    const host = new FakeHost();
    const ws = new Workspace(
      "ws-empty",
      "Empty",
      "proj",
      host.id,
      dir,
      workspaceRegistry(host),
      workspaceCallbacks,
    );
    ws.addAgent("Coder", "mock/model", "C", "#888", { backend: "pi" });
    const session = host.lastSession!;
    onTestFinished(() => ws.dispose());

    const phantom: OutputSpeed = {
      tps: 55,
      outputTokens: 55,
      decodeMs: 1000,
      basis: "decode",
      ttftMs: 100,
    };
    // Simulate a running turn before any reply bubble opens (e.g. Pi turn settling without visible output).
    session.isRunning = true;
    session.emit("event", { kind: "output_speed", content: "", outputSpeed: phantom });
    expect(ws.getMessages().filter((m) => m.kind === "agent")).toHaveLength(0);
    expect(ws.getInfo().agents[0].outputSpeed).toEqual(phantom);

    session.emit("event", { kind: "result", content: "", outputSpeed: phantom });
    session.isRunning = false;

    const reopened = Workspace.fromState(
      structuredClone(ws.getState()),
      workspaceRegistry(new FakeHost()),
    );
    onTestFinished(() => reopened.dispose());
    expect(ws.getMessages().filter((m) => m.kind === "agent")).toHaveLength(0);
    expect(ws.getInfo().agents[0].outputSpeed).toBeUndefined();
    expect(reopened.getInfo().agents[0].outputSpeed).toBeUndefined();
  });
});
