import { describe, expect, it } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  getSystemMessageText,
  type AssistantMessage,
  type SystemMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import { replayNeedsCompaction } from "../../src/session/pi-replay-context";
import { replayTextTokens } from "../../src/session/pi-token-estimate";

type Model = NonNullable<ExtensionContext["model"]>;
type SessionManagerLike = Pick<
  ExtensionContext["sessionManager"],
  "buildSessionProjection" | "getBranch"
>;
type BranchEntry = ReturnType<SessionManagerLike["getBranch"]>[number];
type Projection = ReturnType<SessionManagerLike["buildSessionProjection"]>;

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: "target-model",
    name: "Target Model",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 256,
    ...overrides,
  } as Model;
}

function makeUsage(totalTokens: number): Usage {
  return {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistant(
  overrides: Partial<AssistantMessage> & { provider: string; model: string; api?: string },
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    usage: makeUsage(128),
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
    api: overrides.api ?? "openai-responses",
  };
}

function makeStubSession(
  entries: BranchEntry[],
  projectionMessages: Projection["messages"],
  projectionEntries: Projection["entries"],
): SessionManagerLike {
  return {
    getBranch: () => entries,
    buildSessionProjection: () =>
      ({
        entries: projectionEntries,
        messages: projectionMessages,
        thinkingLevel: "off",
      }) as Projection,
  };
}

function makeRegistry(previousModel?: Model): Pick<ExtensionContext["modelRegistry"], "find"> {
  return {
    find: (provider, id) =>
      previousModel && previousModel.provider === provider && previousModel.id === id
        ? previousModel
        : undefined,
  };
}

function makeStructuredSections(): Record<string, string> {
  // 11 synthetic sections whose rendered text (joined by "\n\n") is exactly 44,638 bytes.
  const sections: Record<string, string> = {};
  const perSection = 4056; // 11 * 4056 + 10 * 2 = 44,636
  for (let i = 0; i < 11; i++) {
    const length = i === 10 ? perSection + 2 : perSection;
    sections[`section-${i}`] = `S${i}:`.padEnd(length, "a");
  }
  return sections;
}

describe("replayNeedsCompaction", () => {
  it("counts structured system message sections across a provider change", () => {
    const sections = makeStructuredSections();
    const systemMessage: SystemMessage = {
      role: "system",
      content: "",
      sections,
      timestamp: 1,
    };
    const rendered = getSystemMessageText(systemMessage);
    const systemTokens = replayTextTokens(rendered);

    const userText = "hello";
    const assistant = makeAssistant({
      provider: "antigravity-acp",
      model: "acp-model",
      usage: makeUsage(4096),
    });
    const sourceEntry = {
      type: "message",
      id: "a1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: assistant,
    } as unknown as BranchEntry;
    const session = makeStubSession(
      [sourceEntry],
      [systemMessage, { role: "user", content: userText, timestamp: 2 }, assistant],
      [{ sourceEntry, messages: [assistant] }],
    );

    // Budget = 0.83 * contextWindow. Pick a window where conversation alone (~27 tokens) is far
    // below budget, while rendered structured system + conversation exceeds budget.
    const model = makeModel({
      contextWindow: Math.floor((systemTokens + 20) / 0.83),
    });
    expect(
      replayNeedsCompaction(model, session, makeRegistry(), `${model.provider}/${model.id}`),
    ).toBe(true);

    // If the window comfortably fits the rendered system + conversation, it returns false.
    const largerModel = makeModel({
      contextWindow: Math.ceil((systemTokens + 500) / 0.83),
    });
    expect(
      replayNeedsCompaction(
        largerModel,
        session,
        makeRegistry(),
        `${largerModel.provider}/${largerModel.id}`,
      ),
    ).toBe(false);
  });

  it("throws after compaction when structured system sections plus retained tail exceed budget", () => {
    const sections = makeStructuredSections();
    const systemMessage: SystemMessage = {
      role: "system",
      content: "",
      sections,
      timestamp: 1,
    };
    const compactionEntry = {
      type: "compaction",
      id: "c1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      summary: "summary",
      firstKeptEntryId: "u1",
      tokensBefore: 100_000,
    } as unknown as BranchEntry;
    const userEntry = {
      type: "message",
      id: "u1",
      parentId: "c1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: "retained tail", timestamp: 2 },
    } as unknown as BranchEntry;
    const session = makeStubSession(
      [compactionEntry, userEntry],
      [systemMessage, { role: "user", content: "retained tail", timestamp: 2 }],
      [
        {
          sourceEntry: userEntry,
          messages: [{ role: "user", content: "retained tail", timestamp: 2 }],
        },
      ],
    );

    const model = makeModel({ contextWindow: 10_000 });
    expect(() =>
      replayNeedsCompaction(model, session, makeRegistry(), `${model.provider}/${model.id}`),
    ).toThrow("The retained Pi context exceeds the replay budget after compaction");
  });
});
