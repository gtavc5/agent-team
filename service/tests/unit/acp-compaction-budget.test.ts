import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import type {
  AssistantMessage,
  Message,
  SystemMessage,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  convertToLlm,
  type ExtensionAPI,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerCompaction } from "../../src/acp-provider/compaction";
import type { AntigravityRuntime } from "../../src/acp-provider/runtime";
import {
  MAX_PROMPT_BYTES,
  buildPromptParts,
  utf8Bytes,
} from "../../src/acp-provider/stream/context";
import { instructionsFor } from "../../src/acp-provider/stream/instructions";

type CompactHandler = (
  event: SessionBeforeCompactEvent,
  ctx: {
    cwd: string;
    model: { provider: string; api: string; id: string };
    sessionManager: { getSessionId(): string };
    getSystemPrompt(): string;
  },
) => Promise<{ compaction?: { summary: string; firstKeptEntryId: string }; cancel?: boolean }>;

function flattenedBytes(blocks: ContentBlock[]): number {
  return blocks.reduce((total, block) => {
    if (block.type === "text") return total + utf8Bytes(block.text);
    if (block.type === "resource" && "text" in block.resource) {
      return total + utf8Bytes(block.resource.text);
    }
    return total;
  }, 0);
}

// Anonymized numeric shape: 8 base sections (32,188 B joined) + 3 extension sections (12,444 B).
function makeIncidentSystem() {
  const sizes: Array<[string, number]> = [
    ["preamble", 126],
    ["tools", 351],
    ["rules", 589],
    ["docs", 1239],
    ["project_context", 22941],
    ["skills", 6789],
    ["model", 105],
    ["cwd", 34],
    ["agent_team_panel", 9765],
    ["provider_panel", 1187],
    ["subagent_delegation", 1492],
  ];
  const sections = Object.fromEntries(
    sizes.map(([name, size]) => [name, `${name}:` + "a".repeat(size - name.length - 1)]),
  );
  const fullMessage: SystemMessage = { role: "system", content: "", sections, timestamp: 1 };
  const baseMessage: SystemMessage = {
    role: "system",
    content: "",
    sections: Object.fromEntries(sizes.slice(0, 8).map(([name]) => [name, sections[name]])),
    timestamp: 1,
  };
  return {
    fullMessage,
    fullPrompt: instructionsFor([fullMessage]).prompt,
    strippedLivePrompt: instructionsFor([baseMessage]).prompt,
  };
}

function makePaths(count: number, totalBytes: number, prefix: string): string[] {
  const raw: string[] = [];
  const dirCount = Math.max(1, Math.ceil(count / 12));
  for (let i = 0; i < count; i++) {
    const dir = `${prefix}/pkg-${String(i % dirCount).padStart(3, "0")}`;
    raw.push(`${dir}/file-${String(i).padStart(3, "0")}.ts`);
  }
  const current = utf8Bytes(raw.join("\n"));
  if (current < totalBytes) {
    const extra = Math.floor((totalBytes - current) / count);
    let rem = totalBytes - current - extra * count;
    return raw.map((p) => {
      const pad = extra + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
      return p.replace(".ts", `${"x".repeat(pad)}.ts`);
    });
  }
  return raw;
}

function makeAssistant(text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "antigravity-acp",
    provider: "antigravity-acp",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
    ...extra,
  };
}

function makeToolResult(id: string, toolName: string, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 3,
  };
}

function makeUser(text: string): UserMessage {
  return { role: "user", content: text, timestamp: 1 };
}

function makeEntry(id: string, parentId: string | null, message: Message): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message,
  };
}

function mountCompaction(summaryBody: string) {
  let handler: CompactHandler | undefined;
  const pi = {
    on: (name: string, fn: CompactHandler) => {
      if (name === "session_before_compact") handler = fn;
    },
    getActiveTools: () => ["read"],
    getAllTools: () => [{ name: "read" }],
    events: { emit: () => {} },
  } as unknown as ExtensionAPI;
  const usage = {
    input: 10,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const confirmCheckpoint = vi.fn();
  const runtime = {
    getActiveAcpSessionId: () => "acp-prev",
    continuationIdentity: () => "cred-1",
    summarizeWarmSession: vi.fn(() => Promise.resolve({ summary: summaryBody, usage })),
    summarizeFreshSession: vi.fn(() => Promise.resolve({ summary: summaryBody, usage })),
    confirmCheckpoint,
    notify: vi.fn(),
    invalidateSession: vi.fn(() => Promise.resolve()),
  } as unknown as AntigravityRuntime;
  registerCompaction(pi, runtime);
  if (!handler) throw new Error("registerCompaction did not register session_before_compact");
  return {
    confirmCheckpoint,
    run: (event: SessionBeforeCompactEvent, liveSystemPrompt: string) =>
      handler!(event, {
        cwd: "/tmp/synthetic",
        model: { provider: "antigravity-acp", api: "antigravity-acp", id: "test-model" },
        sessionManager: { getSessionId: () => "pi-session" },
        getSystemPrompt: () => liveSystemPrompt,
      }),
  };
}

function makeEvent(
  branchEntries: SessionEntry[],
  firstKeptEntryId: string,
  read: string[],
  modified: string[],
): SessionBeforeCompactEvent {
  return {
    type: "session_before_compact",
    reason: "manual",
    willRetry: false,
    branchEntries,
    preparation: {
      firstKeptEntryId,
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 423_732,
      previousSummary: undefined,
      fileOps: { read: new Set(read), written: new Set(modified), edited: new Set<string>() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    },
    signal: new AbortController().signal,
  } as unknown as SessionBeforeCompactEvent;
}

describe("ACP compaction budget tape regressions", () => {
  it("fits the recorded follow-up after manual compaction", async () => {
    const { fullMessage, fullPrompt, strippedLivePrompt } = makeIncidentSystem();
    const readFiles = makePaths(320, 20_572, "src/read");
    const modifiedFiles = makePaths(41, 2_520, "src/mod");
    const entries: SessionEntry[] = [];
    let parentId: string | null = null;
    const push = (id: string, msg: Message) => {
      entries.push(makeEntry(id, parentId, msg));
      parentId = id;
    };

    push("e-sys", fullMessage);
    push("e-u0", makeUser("initial"));
    push("e-a0", makeAssistant("prior"));
    // Exact retained byte profile: 4 large replies + interleaved short user/tool entries.
    push("e-r1", makeAssistant("a".repeat(27_235)));
    push("e-r2", makeUser("u".repeat(547)));
    push(
      "e-r3",
      makeAssistant("", {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-1", name: "write_issues", arguments: {} }],
      }),
    );
    push("e-r4", makeToolResult("tc-1", "write_issues", "t".repeat(16)));
    push("e-r5", makeAssistant("b".repeat(22_479)));
    push("e-r6", makeUser("v".repeat(138)));
    push("e-r7", makeAssistant("c".repeat(26_515)));
    push("e-r8", makeUser("w".repeat(572)));
    push("e-r9", makeAssistant("d".repeat(27_933)));

    const { run } = mountCompaction("s".repeat(10_119));
    const result = await run(
      makeEvent(entries, "e-r1", readFiles, modifiedFiles),
      strippedLivePrompt,
    );
    expect(result.compaction).toBeDefined();

    const projection = buildSessionProjection(entries);
    const keptIdx = projection.entries.findIndex(
      (entry) => entry.sourceEntry.id === result.compaction!.firstKeptEntryId,
    );
    expect(keptIdx).toBeGreaterThanOrEqual(0);
    const replayMessages = convertToLlm([
      {
        role: "compactionSummary",
        summary: result.compaction!.summary,
        tokensBefore: 0,
        timestamp: 0,
      },
      ...projection.entries
        .slice(keptIdx)
        .flatMap((entry) => entry.messages)
        .filter((msg) => msg.role !== "system"),
      makeUser("f".repeat(752)),
    ]);
    const parts = buildPromptParts({ systemPrompt: fullPrompt, messages: replayMessages }, true);
    expect(flattenedBytes(parts.prompt)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  });

  it("recovers dropped extension sections when choosing the compaction cut", async () => {
    const { fullMessage, fullPrompt, strippedLivePrompt } = makeIncidentSystem();
    const emptyWrapper = convertToLlm([
      { role: "compactionSummary", summary: "s".repeat(16_384), tokensBefore: 0, timestamp: 0 },
      makeUser("x".repeat(16_384)),
    ]);
    const strippedBase = buildPromptParts(
      { systemPrompt: strippedLivePrompt, messages: emptyWrapper },
      true,
    );
    // Size the proposed entry inside the 12,450 B extension-section gap so strippedLivePrompt keeps it
    // while fullPrompt must advance past it to fit a 16 KB follow-up.
    const replyBytes = MAX_PROMPT_BYTES - flattenedBytes(strippedBase.prompt) - 4_000;
    const entries: SessionEntry[] = [
      makeEntry("e-sys", null, fullMessage),
      makeEntry("e-u0", "e-sys", makeUser("initial")),
      makeEntry("e-a0", "e-u0", makeAssistant("prior")),
      makeEntry("e-r1", "e-a0", makeAssistant("r".repeat(replyBytes))),
      makeEntry("e-r2", "e-r1", makeUser("keep me")),
    ];

    const { run } = mountCompaction("s".repeat(16_000));
    const result = await run(makeEvent(entries, "e-r1", [], []), strippedLivePrompt);
    expect(result.compaction).toBeDefined();
    expect(result.compaction!.firstKeptEntryId).toBe("e-r2");

    const projection = buildSessionProjection(entries);
    const keptIdx = projection.entries.findIndex(
      (entry) => entry.sourceEntry.id === result.compaction!.firstKeptEntryId,
    );
    const replayMessages = convertToLlm([
      {
        role: "compactionSummary",
        summary: result.compaction!.summary,
        tokensBefore: 0,
        timestamp: 0,
      },
      ...projection.entries
        .slice(keptIdx)
        .flatMap((entry) => entry.messages)
        .filter((msg) => msg.role !== "system"),
      makeUser("f".repeat(16_000)),
    ]);
    const parts = buildPromptParts({ systemPrompt: fullPrompt, messages: replayMessages }, true);
    expect(flattenedBytes(parts.prompt)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  });

  it("cancels manual compaction when the summary leaves less than 4 KB for the next prompt", async () => {
    const entries: SessionEntry[] = [
      makeEntry("e-u1", null, makeUser("u".repeat(120_000))),
      makeEntry("e-a1", "e-u1", makeAssistant("a".repeat(20_000))),
    ];
    const baseParts = buildPromptParts(
      {
        systemPrompt: "sys",
        messages: convertToLlm([
          { role: "compactionSummary", summary: "", tokensBefore: 0, timestamp: 0 },
          makeAssistant("a".repeat(20_000)),
        ]),
      },
      true,
    );
    const remaining = MAX_PROMPT_BYTES - flattenedBytes(baseParts.prompt);
    const tightSummary = "S".repeat(Math.max(0, remaining - 512));

    const { run, confirmCheckpoint } = mountCompaction(tightSummary);
    const result = await run(makeEvent(entries, "e-a1", [], []), "sys");
    expect(result).toEqual({ cancel: true });
    expect(confirmCheckpoint).not.toHaveBeenCalled();
  });
});
