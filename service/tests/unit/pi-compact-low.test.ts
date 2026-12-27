import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piCompactLow from "../../src/session/pi-compact-low";

type TestModel = Model<Api>;

type BeforeCompactHandler = (
  event: SessionBeforeCompactEvent,
  ctx: {
    model?: TestModel;
    modelRegistry: { streamSimple: ReturnType<typeof vi.fn> };
    ui: { notify: ReturnType<typeof vi.fn> };
  },
) => Promise<unknown>;

function makeModel(overrides: Partial<TestModel> = {}): TestModel {
  return {
    id: "gpt-5",
    name: "GPT-5",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://example.invalid",
    reasoning: true,
    thinkingLevels: ["off", "low", "high"],
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
    ...overrides,
  } as TestModel;
}

function makeUserMessage(text: string): Message {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1_700_000_000_000,
  };
}

function makeSummaryMessage(model: TestModel, text = "checkpoint summary"): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp: 1_700_000_001_000,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function makeOkStream(model: TestModel, text = "checkpoint summary") {
  const message = makeSummaryMessage(model, text);
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: message });
  stream.push({ type: "done", reason: "stop", message });
  stream.end();
  return stream;
}

function makeHarness(activeTools: string[]) {
  let handler: BeforeCompactHandler | undefined;
  const pi = {
    on: vi.fn((eventName: string, fn: BeforeCompactHandler) => {
      if (eventName === "session_before_compact") handler = fn;
    }),
    getSettings: vi.fn(() => ({})),
    getActiveTools: vi.fn(() => activeTools),
    getAllTools: vi.fn(() => activeTools.map((name) => ({ name }))),
  } as unknown as ExtensionAPI;

  piCompactLow(pi);
  if (!handler) throw new Error("piCompactLow did not register session_before_compact");
  return { handler };
}

function makeEvent(overrides: Record<string, unknown> = {}): SessionBeforeCompactEvent {
  const preparationOverrides = (overrides.preparation as Record<string, unknown> | undefined) ?? {};
  return {
    type: "session_before_compact",
    reason: "manual",
    willRetry: false,
    branchEntries: [],
    signal: new AbortController().signal,
    ...overrides,
    preparation: {
      firstKeptEntryId: "entry-kept",
      messagesToSummarize: [makeUserMessage("Summarize earlier work.")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 10_000,
      previousSummary: undefined,
      fileOps: {
        read: new Set<string>(),
        written: new Set<string>(),
        edited: new Set<string>(),
      },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      ...preparationOverrides,
    },
  } as unknown as SessionBeforeCompactEvent;
}

describe("piCompactLow Option B integration", () => {
  it("counts effectiveInstructions tokens in the rolling chunk budget", async () => {
    const model = makeModel({ contextWindow: 4_000, maxTokens: 1_000 });
    const notify = vi.fn();
    const { handler } = makeHarness(["read"]);

    // Each message is ~950 replay tokens (two fit comfortably in the ~2,600-token baseline budget).
    const msgA = makeUserMessage("alpha ".repeat(480));
    const msgB = makeUserMessage("beta ".repeat(480));

    const baselineCalls: unknown[] = [];
    const baselineStream = vi.fn((_target: TestModel, context: unknown) => {
      baselineCalls.push(context);
      return makeOkStream(model, "short");
    });
    const baseline = (await handler(
      makeEvent({ preparation: { messagesToSummarize: [msgA, msgB] } }),
      { model, modelRegistry: { streamSimple: baselineStream }, ui: { notify } },
    )) as { compaction?: { summary: string } };
    expect(baseline?.compaction?.summary).toBeDefined();
    expect(baselineCalls).toHaveLength(1);

    // Oversized customInstructions shrinks the rolling chunk budget so the same two messages must split.
    const chunkedCalls: unknown[] = [];
    const chunkedStream = vi.fn((_target: TestModel, context: unknown) => {
      chunkedCalls.push(context);
      return makeOkStream(model, "short");
    });
    const chunked = (await handler(
      makeEvent({
        customInstructions: "guide ".repeat(650),
        preparation: { messagesToSummarize: [msgA, msgB] },
      }),
      { model, modelRegistry: { streamSimple: chunkedStream }, ui: { notify } },
    )) as { compaction?: { summary: string } };
    expect(chunked?.compaction?.summary).toBeDefined();
    expect(chunkedCalls.length).toBeGreaterThanOrEqual(2);
    expect(notify).not.toHaveBeenCalled();

    // If effectiveInstructions leaves less budget than a single message, it cancels instead of overflowing.
    const overflowStream = vi.fn(() => makeOkStream(model, "short"));
    const overflow = await handler(
      makeEvent({
        customInstructions: "limit ".repeat(1_100),
        preparation: { messagesToSummarize: [msgA] },
      }),
      { model, modelRegistry: { streamSimple: overflowStream }, ui: { notify } },
    );
    expect(overflow).toEqual({ cancel: true });
    expect(overflowStream).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("exceeds the summary input budget"),
      "error",
    );
  });
});
