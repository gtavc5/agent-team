import { createHash } from "node:crypto";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { buildSessionProjection, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type * as SC from "../../../shared/session-context";
import { readLifecycle, type LifecycleRecord } from "../session/lifecycle";
import { yaatLayout } from "../storage/layout";
import { CONTROL_CHAR, MAX_PARAM_LENGTH } from "./context-request";
import {
  addCompactionTiming,
  ContextTiming,
  summarizeTokens,
  asRecord,
  buildPreview,
  capCategoriesToPrompt,
  capRawBody,
  projectItemBody,
  countLines,
  createByteBudget,
  detectPreviewKind,
  emptySummary,
  emptyTimeline,
  emptyTiming,
  finiteNumber,
  formatToolLabel,
  inferContextWindow,
  isAbsentOrRejectedPathError,
  isAcpAssistantMessage,
  isRecord,
  nonEmptyString,
  nonNegativeNumber,
  parseTimestampMs,
  PI_CATEGORY_NAMES,
  resolveDisplayChannel,
  safeJsonStringify,
  safeNonNegativeInt,
  scanCompleteLines,
  shortToolTag,
  sliceTimelineSteps,
  stripOlderToolPreviews,
  summarizeOneLine,
  summarizeToolArgs,
  unionIntervalMs,
  type ByteBudget,
  type JsonRecord,
  type TimeInterval,
} from "./context-shared";
import { piSessionHeaderId } from "./workspace-bindings";

export interface PiContextReadOptions {
  baseDir: string;
  workspaceId: string;
  sessionId: string | null;
  sessionFile: string | null;
  model: string | null;
  contextWindow: number | null;
  beforeStep?: number;
  limit: number;
  step?: number;
  browserOnly?: boolean;
  maxSessionBytes?: number;
  byteBudget?: ByteBudget;
  preloaded?: PiTranscriptLoadResult;
}

export type PiContextResult = Omit<
  SC.SessionContextResponse,
  | "workspaceId"
  | "workspaceName"
  | "agents"
  | "selectedAgentId"
  | "sourceKind"
  | "clearCount"
  | "selectedEpochId"
  | "epochs"
  | "retiredSessionsLimit"
> & { sessionKey: string | null; logicalSessionKey: string | null };

type SessionEntryMap = Map<string, SessionEntry>;
type SkippedParentMap = Map<string, string | null>;

export interface LoadedPiTranscript {
  ok: true;
  entries: SessionEntry[];
  entriesById: SessionEntryMap;
  skippedParentById: SkippedParentMap;
  headerId: string;
  partial: boolean;
  lastEntryId: string | null;
}

export type PiTranscriptFailureReason =
  "missing" | "mismatch" | "oversized" | "oversized-line" | "acp-mirror";

export interface PiTranscriptLoadFailure {
  ok: false;
  reason: PiTranscriptFailureReason;
  partial: boolean;
  headerId: string | null;
  headerParseFailed: boolean;
  unverifiedSource: boolean;
}

export type PiTranscriptLoadResult = LoadedPiTranscript | PiTranscriptLoadFailure;

const ESTIMATED_IMAGE_CHARS = 4800;
const CATEGORY_ORDER: SC.ContextCategoryId[] = ["system", "schema", "user", "assistant", "tool"];
const EMPTY_STEP_TIMING = { durationMs: null, ttftMs: null, decodeMs: null, toolMs: null };
const TURN_BOUNDARY_ROLES = new Set([
  "user",
  "system",
  "custom",
  "branchSummary",
  "compactionSummary",
]);
const TURN_BOUNDARY_ENTRY_TYPES = new Set([
  "compaction",
  "branch_summary",
  "custom_message",
  "context_edit",
  "model_change",
]);

type TrackedMessageCategory = "user" | "assistant" | "tool";

function getOrInsert<K, V>(map: Map<K, V>, key: K, createValue: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const created = createValue();
  map.set(key, created);
  return created;
}

function isTextBlock(block: JsonRecord): block is JsonRecord & { text: string } {
  return block.type === "text" && typeof block.text === "string";
}

function isValidUserContentBlock(block: JsonRecord): boolean {
  return (
    isTextBlock(block) ||
    (block.type === "image" &&
      nonEmptyString(block.data) !== null &&
      nonEmptyString(block.mimeType) !== null)
  );
}

function isValidAssistantContentBlock(block: JsonRecord): boolean {
  return (
    isTextBlock(block) ||
    (block.type === "thinking" && typeof block.thinking === "string") ||
    (block.type === "toolCall" &&
      nonEmptyString(block.name) !== null &&
      nonEmptyString(block.id) !== null &&
      isRecord(block.arguments))
  );
}

function hasValidContentBlocks(
  content: unknown,
  predicate: (block: JsonRecord) => boolean,
): boolean {
  return (
    typeof content === "string" ||
    (Array.isArray(content) && content.every((item) => isRecord(item) && predicate(item)))
  );
}

function contentBlocksOf(content: unknown): JsonRecord[] {
  return Array.isArray(content) ? content.map(asRecord) : [];
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isValidSystemMessage(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "system") return false;
  if (
    finiteNumber(message.timestamp) === null ||
    !hasValidContentBlocks(message.content, isTextBlock)
  ) {
    return false;
  }
  const sectionsValid =
    message.sections === undefined ||
    (isRecord(message.sections) &&
      Object.values(message.sections).every(
        (value) => value === null || typeof value === "string",
      ));
  const isToolListValid = (tools: unknown) =>
    tools === undefined ||
    (Array.isArray(tools) &&
      tools.every((tool) => isRecord(tool) && typeof tool.name === "string"));
  return (
    sectionsValid && isToolListValid(message.toolsAdded) && isToolListValid(message.toolsRemoved)
  );
}

function isValidSessionMessage(message: unknown): boolean {
  if (!isRecord(message) || !nonEmptyString(message.role)) return false;
  if (message.role === "system") return isValidSystemMessage(message);
  if (message.role === "assistant") {
    return (
      Array.isArray(message.content) &&
      message.content.every((block) => isRecord(block) && isValidAssistantContentBlock(block))
    );
  }
  if (message.role === "user" || message.role === "custom") {
    return hasValidContentBlocks(message.content, isValidUserContentBlock);
  }
  if (message.role === "toolResult") {
    return (
      nonEmptyString(message.toolCallId) !== null &&
      nonEmptyString(message.toolName) !== null &&
      hasValidContentBlocks(message.content, isValidUserContentBlock)
    );
  }
  return (
    (message.role === "bashExecution" &&
      isOptionalString(message.command) &&
      isOptionalString(message.output)) ||
    ((message.role === "branchSummary" || message.role === "compactionSummary") &&
      isOptionalString(message.summary))
  );
}

/** Matches pi-coding-agent `estimateTokens` for session messages (CJS bundle cannot import it). */
export function estimateMessageTokens(message: JsonRecord): number {
  if (message.role === "bashExecution") {
    if (message.excludeFromContext) return 0;
    const commandLength = (nonEmptyString(message.command) ?? "").length;
    const outputLength = (nonEmptyString(message.output) ?? "").length;
    return Math.ceil((commandLength + outputLength) / 4);
  }
  if (message.role === "branchSummary" || message.role === "compactionSummary") {
    return Math.ceil((typeof message.summary === "string" ? message.summary.length : 0) / 4);
  }
  if (message.role === "assistant") {
    let charCount = 0;
    for (const block of contentBlocksOf(message.content)) {
      if (isTextBlock(block)) charCount += block.text.length;
      else if (block.type === "thinking" && typeof block.thinking === "string") {
        charCount += block.thinking.length;
      } else if (block.type === "toolCall") {
        const nameLength = typeof block.name === "string" ? block.name.length : 0;
        charCount += nameLength + safeJsonStringify(block.arguments).length;
      }
    }
    return Math.ceil(charCount / 4);
  }
  if (
    message.role === "system" ||
    message.role === "user" ||
    message.role === "custom" ||
    message.role === "toolResult"
  ) {
    let charCount = 0;
    if (typeof message.content === "string") {
      charCount = message.content.length;
    } else {
      for (const block of contentBlocksOf(message.content)) {
        charCount += isTextBlock(block)
          ? block.text.length
          : block.type === "image"
            ? ESTIMATED_IMAGE_CHARS
            : 0;
      }
    }
    if (message.role === "system") {
      if (isRecord(message.sections)) {
        for (const sectionValue of Object.values(message.sections)) {
          if (typeof sectionValue === "string") charCount += sectionValue.length;
        }
      }
      if (message.toolsAdded) charCount += safeJsonStringify(message.toolsAdded).length;
    }
    return Math.ceil(charCount / 4);
  }
  return 0;
}

function formatSessionMessage(message: JsonRecord, mode: "preview" | "body" | "summary"): string {
  const role = message.role;
  if (role === "assistant") {
    const pieces: string[] = [];
    for (const block of contentBlocksOf(message.content)) {
      if (isTextBlock(block) && block.text) {
        pieces.push(block.text);
      } else if (
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        block.thinking
      ) {
        pieces.push(`[Thinking]\n${block.thinking}`);
      } else if (block.type === "toolCall") {
        const toolName = typeof block.name === "string" ? block.name : "tool";
        const serializedArgs = safeJsonStringify(block.arguments ?? {});
        pieces.push(
          serializedArgs
            ? `[Tool call: ${toolName}] ${serializedArgs}`
            : `[Tool call: ${toolName}]`,
        );
      }
    }
    return pieces.join("\n\n");
  }
  if (role === "bashExecution") {
    const command = nonEmptyString(message.command) ?? "";
    const output = nonEmptyString(message.output) ?? "";
    let formatted = `Ran \`${command}\`\n${output ? `\`\`\`\n${output}\n\`\`\`` : "(no output)"}`;
    if (message.cancelled) {
      formatted += "\n\n(command cancelled)";
    } else if (typeof message.exitCode === "number" && message.exitCode !== 0) {
      formatted += `\n\nCommand exited with code ${message.exitCode}`;
    }
    if (message.truncated) {
      const fullOutputPath = nonEmptyString(message.fullOutputPath);
      const fullOutputError = nonEmptyString(message.fullOutputError);
      if (fullOutputPath) {
        formatted += `\n\n[Output truncated. Full output: ${fullOutputPath}]`;
      } else if (fullOutputError) {
        formatted += `\n\n[Output truncated. Could not save the full output: ${fullOutputError}]`;
      } else {
        formatted += "\n\n[Output truncated]";
      }
    }
    return formatted;
  }
  if (role === "branchSummary" || role === "compactionSummary") {
    return typeof message.summary === "string" ? message.summary : "";
  }
  if (typeof message.content === "string") return message.content;
  const parts: string[] = [];
  const fixedImageLabel =
    mode === "summary"
      ? "[image]"
      : mode === "preview"
        ? "[Image attachment (~1,200 tok est)]"
        : null;
  for (const block of contentBlocksOf(message.content)) {
    if (isTextBlock(block)) {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(
        fixedImageLabel ?? `[Image: ${nonEmptyString(block.mimeType) ?? "image"} (~1,200 tok est)]`,
      );
    }
  }
  return parts.join("\n");
}

type SystemOrigin = { value: string; step: number };
type NamedEntries = ReadonlyArray<readonly [string, string]>;

/** System state: base text plus per-section/tool origins; sectionChars/toolChars are O(1) running totals. */
function createSystemStateTracker(trackBaseText = false) {
  const state = {
    baseChars: 0,
    baseText: "",
    baseStep: null as number | null,
    recorded: false,
    sectionChars: 0,
    toolChars: 0,
    sections: new Map<string, SystemOrigin>(),
    tools: new Map<string, SystemOrigin>(),
  };

  const clear = () => {
    state.baseChars = 0;
    state.baseText = "";
    state.baseStep = null;
    state.sectionChars = 0;
    state.toolChars = 0;
    state.sections.clear();
    state.tools.clear();
  };

  const adjustCharTotal = (targetMap: Map<string, SystemOrigin>, delta: number) => {
    if (targetMap === state.sections) state.sectionChars += delta;
    else state.toolChars += delta;
  };

  const setOrigin = (
    targetMap: Map<string, SystemOrigin>,
    key: string,
    value: string | null | undefined,
    step: number,
  ) => {
    if (value === undefined) return;
    const previous = targetMap.get(key);
    if (value === null) {
      if (previous) {
        targetMap.delete(key);
        adjustCharTotal(targetMap, -previous.value.length);
      }
    } else if (previous?.value !== value) {
      targetMap.set(key, { value, step });
      adjustCharTotal(targetMap, value.length - (previous?.value.length ?? 0));
    }
  };

  const rebuildOrigins = (
    targetMap: Map<string, SystemOrigin>,
    entries: NamedEntries,
    step: number,
  ) => {
    const previousMap = new Map(targetMap);
    targetMap.clear();
    let totalChars = 0;
    for (const [key, value] of entries) {
      const existing = previousMap.get(key);
      targetMap.set(key, existing?.value === value ? existing : { value, step });
      totalChars += value.length;
    }
    if (targetMap === state.sections) state.sectionChars = totalChars;
    else state.toolChars = totalChars;
  };

  const apply = (message: JsonRecord, step: number) => {
    state.recorded = true;
    const text = formatSessionMessage({ role: "user", content: message.content }, "body");
    if (text) {
      if (state.baseStep === null) state.baseStep = step;
      if (trackBaseText) state.baseText = state.baseText ? `${state.baseText}\n\n${text}` : text;
      state.baseChars += (state.baseChars > 0 ? 2 : 0) + text.length;
    }
    if (isRecord(message.sections)) {
      for (const [key, rawValue] of Object.entries(message.sections)) {
        const nextValue =
          typeof rawValue === "string" ? rawValue : rawValue === null ? null : undefined;
        setOrigin(state.sections, key, nextValue, step);
      }
    }
    const applyToolDelta = (list: unknown, remove: boolean) => {
      if (!Array.isArray(list)) return;
      for (const tool of list) {
        const name = typeof tool === "string" ? tool || null : nonEmptyString(asRecord(tool).name);
        if (name) setOrigin(state.tools, name, remove ? null : safeJsonStringify(tool), step);
      }
    };
    applyToolDelta(message.toolsRemoved, true);
    applyToolDelta(message.toolsAdded, false);
  };

  const replace = (message: JsonRecord, step: number) => {
    state.recorded = true;
    const text = formatSessionMessage({ role: "user", content: message.content }, "body");
    if (!text) {
      clear();
    } else {
      if (!(text === state.baseText && state.baseStep !== null)) {
        state.baseText = text;
        state.baseStep = step;
      }
      state.baseChars = text.length;
    }
    const sectionEntries: NamedEntries = isRecord(message.sections)
      ? Object.entries(message.sections).flatMap(([key, value]) =>
          typeof value === "string" ? [[key, value] as const] : [],
        )
      : [];
    rebuildOrigins(state.sections, sectionEntries, step);
    const toolEntries: NamedEntries = Array.isArray(message.toolsAdded)
      ? message.toolsAdded.flatMap((tool) => {
          const name = nonEmptyString(asRecord(tool).name);
          return name ? [[name, safeJsonStringify(tool)] as const] : [];
        })
      : [];
    rebuildOrigins(state.tools, toolEntries, step);
  };

  return Object.assign(state, { apply, replace, clear });
}

interface ToolCallTiming {
  toolCallId: string;
  durationMs: number | null;
}

interface SystemStateSnapshot {
  baseStep: number | null;
  sections: Map<string, SystemOrigin>;
  tools: Map<string, SystemOrigin>;
}

interface StepAuxiliaryData {
  message: JsonRecord;
  toolCalls: ToolCallTiming[];
}

/** Replay system state once, up to the target assistant entry, for the single selected browser step. */
function replaySystemState(
  activePath: SessionEntry[],
  stepByEntryId: Map<string, number>,
  targetStep: number,
  targetEntryId: string | undefined,
): SystemStateSnapshot {
  const system = createSystemStateTracker(true);
  for (const entry of activePath) {
    if (entry.id === targetEntryId) break;
    const step = stepByEntryId.get(entry.id) ?? targetStep;
    if (entry.type === "message") {
      const message = asRecord(entry.message);
      if (message.role === "system") system.apply(message, step);
    } else if (entry.type === "compaction") {
      if (entry.systemMessage) system.replace(asRecord(entry.systemMessage), step);
      else system.clear();
    }
  }
  return { baseStep: system.baseStep, sections: system.sections, tools: system.tools };
}

interface TrackedHistoryEntry {
  category: TrackedMessageCategory;
  pathIndex: number;
  message: JsonRecord;
}

function walkActivePath(activePath: SessionEntry[]) {
  const stepByEntryId = new Map<string, number>();
  const matchedToolResultStep = new Map<string, number>();
  const steps: SC.SessionContextStep[] = [];
  const stepAux: StepAuxiliaryData[] = [];
  const pathIndexById = new Map(activePath.map((entry, index) => [entry.id, index] as const));
  const entryHistory = new Map<string, TrackedHistoryEntry>();
  const categoryTrees: Record<TrackedMessageCategory, number[]> = {
    user: Array.from({ length: activePath.length + 1 }, () => 0),
    assistant: Array.from({ length: activePath.length + 1 }, () => 0),
    tool: Array.from({ length: activePath.length + 1 }, () => 0),
  };

  const fenwickAdd = (category: TrackedMessageCategory, pathIndex: number, delta: number) => {
    const tree = categoryTrees[category];
    for (let i = pathIndex + 1; i < tree.length; i += i & -i) tree[i] += delta;
  };
  const fenwickPrefix = (category: TrackedMessageCategory, pathIndex: number) => {
    const tree = categoryTrees[category];
    let sum = 0;
    for (let i = pathIndex + 1; i > 0; i -= i & -i) sum += tree[i];
    return sum;
  };
  const fenwickSuffix = (category: TrackedMessageCategory, fromIndex: number) =>
    fromIndex >= activePath.length
      ? 0
      : fenwickPrefix(category, activePath.length - 1) - fenwickPrefix(category, fromIndex - 1);

  const recordCategoryEntry = (
    entryId: string,
    category: TrackedMessageCategory,
    message: JsonRecord,
    pathIndex: number,
  ) => {
    entryHistory.set(entryId, { category, pathIndex, message });
    fenwickAdd(category, pathIndex, estimateMessageTokens(message));
  };

  const system = createSystemStateTracker(true);
  let currentStep = 0;
  let currentTurn = 1;
  let hasUserInCurrentStep = false;
  let latestUserSummary = "";
  let compactionCutoffIndex = 0;
  let compactionSummaryTokens = 0;
  let contextEditPending = false;
  let modelChangePending = false;
  let atStepBoundary = false;
  let pendingCompactionTokensBefore: number | null | undefined;
  let currentModel: string | null = null;
  let currentProvider: string | null = null;
  let lastProvider: string | null = null;
  const summary = {
    compactionCount: 0,
    contextEditCount: 0,
    modelSwitchCount: 0,
    hasRecordedSystem: false,
  };
  const toolCallSlots = new Map<string, { indices: number[]; head: number }>();

  for (let index = 0; index < activePath.length; index++) {
    const entry = activePath[index];
    const message = entry.type === "message" ? asRecord(entry.message) : null;
    const isAssistant = message?.role === "assistant";
    const isBoundary = message
      ? TURN_BOUNDARY_ROLES.has(message.role as string) ||
        (message.role === "bashExecution" && !message.excludeFromContext)
      : TURN_BOUNDARY_ENTRY_TYPES.has(entry.type);

    if (isAssistant) {
      currentStep++;
      atStepBoundary = false;
    } else if (isBoundary) {
      atStepBoundary = true;
    }

    const stepForEntry = isAssistant
      ? currentStep
      : atStepBoundary || currentStep === 0
        ? currentStep + 1
        : currentStep;
    stepByEntryId.set(entry.id, stepForEntry);
    if (isAssistant || isBoundary) toolCallSlots.clear();

    if (message) {
      if (message.role === "system") {
        system.apply(message, stepForEntry);
      } else if (message.role === "user") {
        if (currentStep > 0 && !hasUserInCurrentStep) currentTurn++;
        hasUserInCurrentStep = currentStep > 0;
        latestUserSummary = summarizeOneLine(formatSessionMessage(message, "summary"));
        recordCategoryEntry(entry.id, "user", message, index);
      } else if (message.role === "assistant") {
        const usage = asRecord(message.usage);
        const inputTokens = safeNonNegativeInt(usage.input);
        const cacheReadTokens = safeNonNegativeInt(usage.cacheRead);
        const cacheWriteTokens = safeNonNegativeInt(usage.cacheWrite);
        const outputTokens = safeNonNegativeInt(usage.output);
        const hasAllTokenCounts =
          inputTokens !== null &&
          cacheReadTokens !== null &&
          cacheWriteTokens !== null &&
          outputTokens !== null;
        const promptTokens =
          hasAllTokenCounts &&
          (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens > 0 ||
            typeof message.responseId === "string")
            ? inputTokens + cacheReadTokens + cacheWriteTokens
            : null;
        const model = nonEmptyString(message.model) ?? currentModel;
        const provider = nonEmptyString(message.provider) ?? currentProvider;
        const previousStep = steps.at(-1);
        const switchedModel =
          currentStep > 1 &&
          (modelChangePending ||
            (previousStep?.model != null && model !== null && model !== previousStep.model));
        if (switchedModel) summary.modelSwitchCount++;

        let eventNote: string | undefined;
        if (pendingCompactionTokensBefore != null && promptTokens !== null) {
          eventNote = `Compacted · reclaimed ${Math.max(0, pendingCompactionTokensBefore - promptTokens)} tokens`;
        } else if (pendingCompactionTokensBefore != null) {
          eventNote = `Compacted · ${pendingCompactionTokensBefore} tokens before`;
        }

        const blocks = contentBlocksOf(message.content);
        const toolCallBlocks = blocks.filter((block) => block.type === "toolCall");
        const firstToolCall = toolCallBlocks[0];
        const toolName = firstToolCall ? nonEmptyString(firstToolCall.name) : null;
        const firstToolSummary = firstToolCall ? summarizeToolArgs(firstToolCall.arguments) : null;
        let toolSummary = "";
        if (firstToolCall) {
          const extraSuffix = toolCallBlocks.length > 1 ? ` +${toolCallBlocks.length - 1}` : "";
          const label = firstToolSummary
            ? `${toolName ?? "tool"} ${firstToolSummary}${extraSuffix}`
            : `${toolName ?? "tool"}${extraSuffix}`;
          toolSummary = summarizeOneLine(label);
        }

        const toolCalls: ToolCallTiming[] = toolCallBlocks.flatMap((block) => {
          const toolCallId = nonEmptyString(block.id);
          return toolCallId !== null ? [{ toolCallId, durationMs: null }] : [];
        });
        const replyText = blocks
          .flatMap((block) => (isTextBlock(block) ? [block.text] : []))
          .join("\n");
        const schemaTokens =
          system.tools.size === 0
            ? 0
            : Math.ceil((system.toolChars + 2 + Math.max(0, system.tools.size - 1)) / 4);
        const { categories, unestimatedTokens } = capCategoriesToPrompt(
          [
            { id: "system", tokens: Math.ceil((system.baseChars + system.sectionChars) / 4) },
            { id: "schema", tokens: schemaTokens },
            {
              id: "user",
              tokens: fenwickSuffix("user", compactionCutoffIndex) + compactionSummaryTokens,
            },
            { id: "assistant", tokens: fenwickSuffix("assistant", compactionCutoffIndex) },
            { id: "tool", tokens: fenwickSuffix("tool", compactionCutoffIndex) },
          ],
          promptTokens,
        );

        steps.push({
          step: currentStep,
          turn: currentTurn,
          entryId: entry.id,
          timestamp:
            finiteNumber(message.timestamp) ??
            parseTimestampMs(message.timestamp) ??
            parseTimestampMs(entry.timestamp),
          model,
          promptTokens,
          inputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          deltaTokens:
            promptTokens !== null && previousStep?.promptTokens != null
              ? promptTokens - previousStep.promptTokens
              : null,
          ...EMPTY_STEP_TIMING,
          event:
            pendingCompactionTokensBefore !== undefined
              ? "compact"
              : contextEditPending
                ? "edit"
                : switchedModel
                  ? "model"
                  : null,
          ...(eventNote !== undefined ? { eventNote } : {}),
          categories,
          unestimatedTokens,
          userSummary: latestUserSummary,
          toolName,
          toolSummary,
          replySummary: summarizeOneLine(replyText),
        });
        stepAux.push({ message, toolCalls });
        toolCalls.forEach((call, callSlotIndex) => {
          getOrInsert(toolCallSlots, call.toolCallId, () => ({
            indices: [],
            head: 0,
          })).indices.push(callSlotIndex);
        });

        recordCategoryEntry(entry.id, "assistant", message, index);
        pendingCompactionTokensBefore = undefined;
        contextEditPending = false;
        modelChangePending = false;
        hasUserInCurrentStep = false;
        lastProvider = provider;
      } else if (message.role === "toolResult") {
        recordCategoryEntry(entry.id, "tool", message, index);
        const slot = toolCallSlots.get(nonEmptyString(message.toolCallId) ?? "");
        if (slot && slot.head < slot.indices.length) {
          const callSlotIndex = slot.indices[slot.head++];
          const measuredDuration = nonNegativeNumber(finiteNumber(message.durationMs));
          matchedToolResultStep.set(entry.id, stepAux.length - 1);
          if (measuredDuration !== null) {
            stepAux[stepAux.length - 1].toolCalls[callSlotIndex].durationMs = measuredDuration;
          }
        }
      } else if (isBoundary) {
        recordCategoryEntry(entry.id, "user", message, index);
      }
    } else if (entry.type === "compaction") {
      summary.compactionCount++;
      pendingCompactionTokensBefore = nonNegativeNumber(finiteNumber(entry.tokensBefore));
      compactionSummaryTokens = estimateMessageTokens({ ...entry, role: "compactionSummary" });
      if (entry.systemMessage) system.replace(asRecord(entry.systemMessage), stepForEntry);
      else system.clear();
      const firstKeptIndex =
        typeof entry.firstKeptEntryId === "string"
          ? (pathIndexById.get(entry.firstKeptEntryId) ?? -1)
          : -1;
      compactionCutoffIndex =
        firstKeptIndex >= 0 && firstKeptIndex <= index ? firstKeptIndex : index + 1;
    } else if (entry.type === "branch_summary") {
      recordCategoryEntry(entry.id, "user", { ...entry, role: "branchSummary" }, index);
    } else if (entry.type === "custom_message") {
      recordCategoryEntry(entry.id, "user", { ...entry, role: "custom" }, index);
    } else if (entry.type === "context_edit") {
      summary.contextEditCount++;
      contextEditPending = true;
      const target = entryHistory.get(entry.targetId);
      const replacement = entry.replacement;
      if (target && replacement === null) {
        fenwickAdd(target.category, target.pathIndex, -estimateMessageTokens(target.message));
        target.message = { ...target.message, content: "" };
      } else if (target && replacement && "content" in replacement) {
        let nextContent: unknown = replacement.content;
        if (
          (target.message.role === "assistant" || target.message.role === "toolResult") &&
          typeof nextContent === "string"
        ) {
          nextContent = [{ type: "text", text: nextContent }];
        }
        const tokenDelta =
          estimateMessageTokens({ ...target.message, content: nextContent }) -
          estimateMessageTokens(target.message);
        fenwickAdd(target.category, target.pathIndex, tokenDelta);
        target.message = { ...target.message, content: nextContent };
      }
    } else if (entry.type === "model_change") {
      modelChangePending = true;
      currentModel = nonEmptyString(entry.modelId) ?? currentModel;
      currentProvider = nonEmptyString(entry.provider) ?? currentProvider;
    }
  }

  summary.hasRecordedSystem = system.recorded;

  return {
    stepByEntryId,
    matchedToolResultStep,
    steps,
    stepAux,
    summary: summarizeTokens(steps, summary),
    lastProvider,
  };
}

type ToolDurationResolver = (
  stepIndex: number,
  toolCallId: string,
  fallbackDurationMs: number | null,
) => number | null;

interface ModelLifecycleGroup {
  turnId: string | null;
  markers: Map<string, number>;
  messageKey: string | null;
}

interface ToolLifecycleSpan {
  startAt: number | null;
  endAt: number | null;
  startCount: number;
  endCount: number;
}

const compositeKey = (...parts: unknown[]): string => JSON.stringify(parts);
const incrementCount = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);
const piMessageDigest = (message: JsonRecord) =>
  createHash("sha256").update(safeJsonStringify(message)).digest("hex");
const STEP_TIMING_MARKERS = new Set(["stepStart", "firstDelta", "stepEnd"]);
const createToolLifecycleSpan = (): ToolLifecycleSpan => ({
  startAt: null,
  endAt: null,
  startCount: 0,
  endCount: 0,
});

function resolvePiModelStepGroups(
  allEntries: SessionEntry[],
  stepAux: ReadonlyArray<{ message: JsonRecord }>,
  joinedGroupsByKey: ReadonlyMap<string, ModelLifecycleGroup | null>,
  sessionIdFilter: string,
): Array<ModelLifecycleGroup | null> {
  const inferenceCompositeKey = (message: JsonRecord) =>
    compositeKey(
      "pi",
      sessionIdFilter,
      nonEmptyString(message.provider),
      nonEmptyString(message.responseId),
    );
  const identityCounts = new Map<string, number>();
  // Count identities across ALL entries so an abandoned sibling cannot appear unique.
  for (const entry of allEntries) {
    const message = entry.type === "message" ? asRecord(entry.message) : null;
    if (message?.role !== "assistant") continue;
    const responseId = nonEmptyString(message.responseId);
    if (responseId) {
      incrementCount(identityCounts, `r:${responseId}`);
      incrementCount(identityCounts, `c:${inferenceCompositeKey(message)}`);
    }
  }

  let hasMessageKeyJoins = false;
  for (const [key, group] of joinedGroupsByKey) {
    if (group !== null && key.startsWith("m:")) {
      hasMessageKeyJoins = true;
      break;
    }
  }

  const stepGroups: Array<ModelLifecycleGroup | null> = Array.from(
    { length: stepAux.length },
    () => null,
  );
  const unmatchedStepIndices: number[] = [];
  stepAux.forEach((aux, stepIndex) => {
    const responseId = nonEmptyString(aux.message.responseId);
    const compositeId = responseId ? inferenceCompositeKey(aux.message) : null;
    let matchedGroup: ModelLifecycleGroup | null = null;
    if (compositeId && identityCounts.get(`c:${compositeId}`) === 1) {
      matchedGroup = joinedGroupsByKey.get(compositeId) ?? null;
    }
    if (!matchedGroup && responseId && identityCounts.get(`r:${responseId}`) === 1) {
      matchedGroup = joinedGroupsByKey.get(responseId) ?? null;
    }
    if (matchedGroup) {
      stepGroups[stepIndex] = matchedGroup;
    } else if (hasMessageKeyJoins) {
      unmatchedStepIndices.push(stepIndex);
    }
  });

  if (unmatchedStepIndices.length > 0) {
    const digestCache = new WeakMap<JsonRecord, string>();
    const cachedDigest = (message: JsonRecord): string => {
      let digest = digestCache.get(message);
      if (digest === undefined) {
        digest = piMessageDigest(message);
        digestCache.set(message, digest);
      }
      return digest;
    };
    const digestCounts = new Map<string, number>();
    for (const entry of allEntries) {
      const message = entry.type === "message" ? asRecord(entry.message) : null;
      if (message?.role !== "assistant") continue;
      incrementCount(digestCounts, cachedDigest(message));
    }
    for (const stepIndex of unmatchedStepIndices) {
      const digest = cachedDigest(stepAux[stepIndex].message);
      if (digestCounts.get(digest) === 1) {
        stepGroups[stepIndex] = joinedGroupsByKey.get(`m:${digest}`) ?? null;
      }
    }
  }

  return stepGroups;
}

function applyLifecycleTiming(
  baseDir: string,
  workspaceId: string,
  sessionIdFilter: string,
  allEntries: SessionEntry[],
  activePath: SessionEntry[],
  steps: SC.SessionContextStep[],
  stepAux: StepAuxiliaryData[],
): { timing: SC.SessionContextTiming; resolveToolDuration: ToolDurationResolver } {
  let lifecycleRecords: LifecycleRecord[] = [];
  try {
    lifecycleRecords = readLifecycle(baseDir, workspaceId);
  } catch {}

  // Tool markers pair only within one (turnId, toolCallId) key; duplicates stay ambiguous.
  const modelGroups = new Map<string, ModelLifecycleGroup>();
  const joinedGroupsByKey = new Map<string, ModelLifecycleGroup | null>();
  const toolSpans = new Map<string, ToolLifecycleSpan>();
  const registerUniqueGroup = (key: string, group: ModelLifecycleGroup) => {
    joinedGroupsByKey.set(
      key,
      joinedGroupsByKey.has(key) && joinedGroupsByKey.get(key) !== group ? null : group,
    );
  };

  for (const record of lifecycleRecords) {
    if (record.source !== "pi" || (sessionIdFilter && record.sessionId !== sessionIdFilter)) {
      continue;
    }
    if (record.kind === "tool") {
      const toolCallId = nonEmptyString(record.toolCallId);
      if (!toolCallId || (record.marker !== "toolStart" && record.marker !== "toolResult")) {
        continue;
      }
      const turnKey = typeof record.turnId === "string" ? record.turnId : "";
      const span = getOrInsert(
        toolSpans,
        compositeKey(turnKey, toolCallId),
        createToolLifecycleSpan,
      );
      const timestamp = finiteNumber(record.at);
      if (record.marker === "toolStart") span.startCount++;
      else span.endCount++;
      if (timestamp !== null && record.marker === "toolStart" && span.startAt === null) {
        span.startAt = timestamp;
      }
      if (timestamp !== null && record.marker !== "toolStart" && span.endAt === null) {
        span.endAt = timestamp;
      }
      continue;
    }
    if (record.kind !== "model") continue;
    const turnId = typeof record.turnId === "string" ? record.turnId : null;
    const group = getOrInsert(modelGroups, compositeKey(record.turnId, record.stepId), () => ({
      turnId,
      markers: new Map(),
      messageKey: null,
    }));
    const timestamp = finiteNumber(record.at);
    if (
      timestamp !== null &&
      STEP_TIMING_MARKERS.has(record.marker) &&
      !group.markers.has(record.marker)
    ) {
      group.markers.set(record.marker, timestamp);
    }
    const inferenceId = nonEmptyString(record.inferenceId);
    if (inferenceId) registerUniqueGroup(inferenceId, group);
    const messageKey = nonEmptyString(record.piMessageKey);
    if (messageKey && !group.messageKey) group.messageKey = messageKey;
    if (messageKey && group.messageKey === messageKey) {
      registerUniqueGroup(`m:${messageKey}`, group);
    }
  }

  const stepGroups = resolvePiModelStepGroups(
    allEntries,
    stepAux,
    joinedGroupsByKey,
    sessionIdFilter,
  );
  const toolCallOccurrences = new Map<string, number>();
  const unmatchedTurnToolCalls = new Set<string>();
  stepAux.forEach((aux, stepIndex) => {
    const turnId = stepGroups[stepIndex]?.turnId ?? null;
    for (const call of aux.toolCalls) {
      if (turnId === null) {
        unmatchedTurnToolCalls.add(compositeKey(steps[stepIndex].turn, call.toolCallId));
      } else {
        incrementCount(toolCallOccurrences, compositeKey(turnId, call.toolCallId));
      }
    }
  });

  const resolveToolTiming = (
    stepIndex: number,
    toolCallId: string,
    fallbackDurationMs: number | null,
  ): { durationMs: number; interval: TimeInterval | null } | null => {
    const fallback =
      fallbackDurationMs !== null ? { durationMs: fallbackDurationMs, interval: null } : null;
    const turnId = stepGroups[stepIndex]?.turnId ?? null;
    if (turnId === null) return fallback;
    const toolKey = compositeKey(turnId, toolCallId);
    const span = toolSpans.get(toolKey);
    const turn = steps[stepIndex]?.turn;
    if (
      toolCallOccurrences.get(toolKey) !== 1 ||
      (turn != null && unmatchedTurnToolCalls.has(compositeKey(turn, toolCallId)))
    ) {
      return fallback;
    }
    return span?.startCount === 1 &&
      span.endCount === 1 &&
      span.startAt !== null &&
      span.endAt !== null &&
      span.endAt >= span.startAt
      ? { durationMs: span.endAt - span.startAt, interval: [span.startAt, span.endAt] }
      : fallback;
  };
  const resolveToolDuration: ToolDurationResolver = (stepIndex, toolCallId, fallbackDurationMs) =>
    resolveToolTiming(stepIndex, toolCallId, fallbackDurationMs)?.durationMs ?? null;

  const totals = new ContextTiming();
  stepAux.forEach((aux, stepIndex) => {
    const step = steps[stepIndex];
    const markers = stepGroups[stepIndex]?.markers;
    const stepStart = markers?.get("stepStart") ?? null;
    const firstDelta = markers?.get("firstDelta") ?? null;
    const stepEnd = markers?.get("stepEnd") ?? null;
    const nativeModelMs = nonNegativeNumber(finiteNumber(aux.message.durationMs));
    const lifecycleTtftMs =
      stepStart !== null && firstDelta !== null && firstDelta >= stepStart
        ? firstDelta - stepStart
        : null;
    const lifecycleDecodeMs =
      firstDelta !== null && stepEnd !== null && stepEnd >= firstDelta
        ? stepEnd - firstDelta
        : null;
    // Pi emits message_start after server prefill begins streaming, while JSONL durationMs
    // uses pi-ai's monotonic clock from stream creation. Recover real TTFT as durationMs - decodeMs.
    let threePart: { ttftMs: number; decodeMs: number } | null = null;
    if (lifecycleDecodeMs !== null && nativeModelMs !== null) {
      const decodeMs = Math.min(lifecycleDecodeMs, nativeModelMs);
      threePart = { ttftMs: nativeModelMs - decodeMs, decodeMs };
    } else if (lifecycleTtftMs !== null && lifecycleDecodeMs !== null) {
      threePart = { ttftMs: lifecycleTtftMs, decodeMs: lifecycleDecodeMs };
    }
    const fallbackModelMs = threePart ? null : nativeModelMs;
    const stepToolIntervals: TimeInterval[] = [];
    let stepFallbackToolMs = 0;
    let measuredToolRuns = 0;
    for (const call of aux.toolCalls) {
      const resolved = resolveToolTiming(stepIndex, call.toolCallId, call.durationMs);
      if (!resolved) continue;
      measuredToolRuns++;
      totals.addTool(resolved.interval, resolved.durationMs);
      if (resolved.interval) {
        stepToolIntervals.push(resolved.interval);
      } else {
        stepFallbackToolMs += resolved.durationMs;
      }
    }
    const stepToolMs =
      measuredToolRuns > 0 ? unionIntervalMs(stepToolIntervals) + stepFallbackToolMs : null;
    const modelDurationMs = threePart ? threePart.ttftMs + threePart.decodeMs : fallbackModelMs;

    step.ttftMs = threePart ? threePart.ttftMs : null;
    step.decodeMs = threePart ? threePart.decodeMs : null;
    step.toolMs = stepToolMs;
    step.durationMs =
      modelDurationMs === null && stepToolMs === null
        ? null
        : (modelDurationMs ?? 0) + (stepToolMs ?? 0);

    totals.addModel(step.outputTokens, threePart?.decodeMs ?? fallbackModelMs, threePart?.ttftMs);
  });

  const withCompactions = (timing: SC.SessionContextTiming) =>
    addCompactionTiming(
      timing,
      activePath.filter((entry) => entry.type === "compaction"),
      lifecycleRecords,
      sessionIdFilter,
    );

  return { timing: withCompactions(totals.summary()), resolveToolDuration };
}

function boundedItemId(prefix: "sys:section:" | "schema:" | "entry:", rawKey: string): string {
  const plain = `${prefix}${rawKey}`;
  const isSafePlain =
    plain.length <= MAX_PARAM_LENGTH &&
    !CONTROL_CHAR.test(plain) &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(rawKey) &&
    !rawKey.startsWith("h:");
  if (isSafePlain) return plain;
  // Hash raw UTF-16 code units so distinct unpaired surrogates do not collapse to U+FFFD.
  return `${prefix}h:${createHash("sha256").update(Buffer.from(rawKey, "utf16le")).digest("hex")}`;
}

type BuiltContextItem = SC.SessionContextBrowserItem & { content: string; truncated: boolean };
type ContextItemDraft = Omit<
  BuiltContextItem,
  "content" | "truncated" | "lineCount" | "preview" | "hasMoreBody"
> & {
  body: string;
  previewSource: string;
};

/** Single shared builder for sys:/schema:/entry: items used by the browser and the item reader. */
function buildContextItems(
  active: { path: SessionEntry[]; pathById: SessionEntryMap },
  walk: {
    stepByEntryId: Map<string, number>;
    matchedToolResultStep: Map<string, number>;
    steps: SC.SessionContextStep[];
  },
  targetStep: number,
  resolveToolDuration?: ToolDurationResolver,
  requestedId?: string,
): { items: BuiltContextItem[]; hasSystemMessage: boolean } | null {
  const { path, pathById } = active;
  const { stepByEntryId, matchedToolResultStep, steps } = walk;
  const reversedPath = [...path].reverse();
  const boundaryEntryId =
    reversedPath.find((entry) => stepByEntryId.get(entry.id) === targetStep)?.id ??
    reversedPath[0]?.id ??
    null;
  if (!boundaryEntryId) return null;

  let projection: ReturnType<typeof buildSessionProjection>;
  let systemMessage: ReturnType<typeof getCurrentSystemMessage>;
  try {
    projection = buildSessionProjection(path, boundaryEntryId, pathById);
    systemMessage = getCurrentSystemMessage(projection.messages);
  } catch {
    return null;
  }

  const items: BuiltContextItem[] = [];
  const toolCallSummaries = new Map<string, string>();
  const pushItem = (draft: ContextItemDraft) => {
    if (requestedId && draft.id !== requestedId) return;
    const { body, previewSource, language, ...rest } = draft;
    const cappedBody = capRawBody(body);
    const preview = buildPreview(previewSource);
    items.push({
      ...rest,
      ...(language ? { language } : {}),
      lineCount: countLines(cappedBody.content),
      preview: preview.preview,
      hasMoreBody: preview.hasMoreBody || cappedBody.truncated,
      content: cappedBody.content,
      truncated: cappedBody.truncated,
    });
  };

  if (systemMessage && !requestedId?.startsWith("entry:")) {
    const systemState = replaySystemState(
      path,
      stepByEntryId,
      targetStep,
      steps[targetStep - 1]?.entryId,
    );
    const systemTimestamp = finiteNumber(systemMessage.timestamp);
    const pushSystemDraft = (
      id: string,
      category: SC.ContextCategoryId,
      step: number,
      tag: string,
      label: string,
      timestamp: number | null,
      estimatedTokens: number,
      body: string,
      previewKind: SC.ContextPreviewKind,
      language?: string,
    ) => {
      pushItem({
        id,
        category,
        step,
        tag,
        label,
        timestamp,
        estimatedTokens,
        ok: true,
        durationMs: null,
        body,
        previewSource: capRawBody(body).content,
        previewKind,
        language,
      });
    };

    const basePrompt = formatSessionMessage(
      { role: "user", content: systemMessage.content },
      "body",
    );
    if (basePrompt.length > 0) {
      const detected = detectPreviewKind(basePrompt);
      pushSystemDraft(
        "sys:base",
        "system",
        systemState.baseStep ?? targetStep,
        "section",
        "Base system prompt",
        systemTimestamp,
        Math.ceil(basePrompt.length / 4),
        basePrompt,
        detected.previewKind,
        detected.language,
      );
    }

    for (const [sectionName, sectionText] of Object.entries(systemMessage.sections ?? {})) {
      if (typeof sectionText !== "string") continue;
      if (requestedId && requestedId !== boundedItemId("sys:section:", sectionName)) continue;
      const detected = detectPreviewKind(sectionText);
      pushSystemDraft(
        boundedItemId("sys:section:", sectionName),
        "system",
        systemState.sections.get(sectionName)?.step ?? targetStep,
        "section",
        sectionName,
        systemTimestamp,
        Math.ceil(sectionText.length / 4),
        sectionText,
        detected.previewKind,
        detected.language,
      );
    }

    for (const tool of systemMessage.toolsAdded ?? []) {
      const toolName = nonEmptyString(asRecord(tool).name);
      if (!toolName) continue;
      if (requestedId && requestedId !== boundedItemId("schema:", toolName)) continue;
      const prettyBody = safeJsonStringify(tool, 2);
      const trackedOrigin = systemState.tools.get(toolName);
      pushSystemDraft(
        boundedItemId("schema:", toolName),
        "schema",
        trackedOrigin?.step ?? targetStep,
        "schema",
        toolName,
        null,
        Math.ceil((trackedOrigin?.value.length ?? prettyBody.length) / 4),
        prettyBody,
        "code",
        "json",
      );
    }
  }

  for (const projectedEntry of projection.entries) {
    const rawMessages = projectedEntry.messages.map(asRecord);
    for (const message of rawMessages) {
      if (message.role !== "assistant") continue;
      for (const block of contentBlocksOf(message.content)) {
        if (block.type !== "toolCall") continue;
        const callId = nonEmptyString(block.id);
        const argSummary = summarizeToolArgs(block.arguments, 80);
        if (callId && argSummary) toolCallSummaries.set(callId, argSummary);
      }
    }
    const id = boundedItemId("entry:", projectedEntry.sourceEntry.id);
    if (requestedId && id !== requestedId) continue;
    const visibleMessages = rawMessages.filter(
      (message) => !(message.role === "bashExecution" && message.excludeFromContext),
    );
    const entryMessages = visibleMessages.some((message) => message.role !== "system")
      ? visibleMessages.filter((message) => message.role !== "system")
      : visibleMessages;
    if (entryMessages.length === 0) continue;

    const primaryMessage = entryMessages[0];
    const primaryBlocks = contentBlocksOf(primaryMessage.content);
    let category: SC.ContextCategoryId = "user";
    if (primaryMessage.role === "assistant") category = "assistant";
    else if (primaryMessage.role === "toolResult") category = "tool";
    else if (projectedEntry.sourceEntry.type === "message" && primaryMessage.role === "system") {
      category = "system";
    }
    if (category === "system") continue;

    const step = stepByEntryId.get(projectedEntry.sourceEntry.id) ?? targetStep;
    const primaryPreview = formatSessionMessage(primaryMessage, "preview");
    let tag = "user";
    let label = summarizeOneLine(primaryPreview, 80) || "Message";
    if (
      projectedEntry.sourceEntry.type === "compaction" ||
      primaryMessage.role === "compactionSummary"
    ) {
      tag = "compact";
      label = "Compaction summary";
    } else if (
      projectedEntry.sourceEntry.type === "branch_summary" ||
      primaryMessage.role === "branchSummary"
    ) {
      tag = "branch";
      label = "Branch summary";
    } else if (primaryMessage.role === "assistant") {
      const toolCallBlock = primaryBlocks.find((block) => block.type === "toolCall");
      const thinkingBlock = primaryBlocks.find((block) => block.type === "thinking");
      if (toolCallBlock) {
        const toolName = nonEmptyString(toolCallBlock.name) ?? "tool";
        tag = shortToolTag(toolName);
        label = formatToolLabel(tag, toolName, toolCallBlock.arguments, toolName, 80);
      } else if (primaryBlocks.some((block) => isTextBlock(block) && block.text.trim())) {
        tag = "reply";
        label = summarizeOneLine(primaryPreview, 80) || "Assistant reply";
      } else if (thinkingBlock) {
        tag = "thinking";
        label =
          summarizeOneLine(
            typeof thinkingBlock.thinking === "string" ? thinkingBlock.thinking : "",
            80,
          ) || "Thinking";
      } else {
        tag = "reply";
        label = "Assistant reply";
      }
    } else if (primaryMessage.role === "toolResult") {
      const toolName = nonEmptyString(primaryMessage.toolName);
      const toolCallId = nonEmptyString(primaryMessage.toolCallId);
      tag = shortToolTag(toolName ?? "tool");
      label =
        (toolCallId ? toolCallSummaries.get(toolCallId) : undefined) ||
        summarizeOneLine(primaryPreview, 80) ||
        toolName ||
        "Tool result";
    } else if (primaryMessage.role === "bashExecution") {
      tag = "bash";
      label = summarizeOneLine(nonEmptyString(primaryMessage.command) ?? "", 80) || "Bash command";
    } else if (primaryMessage.role === "custom") {
      tag = "custom";
      label = summarizeOneLine(primaryPreview, 80) || "Custom message";
    } else if (primaryMessage.role === "user") {
      tag = "user";
      label = summarizeOneLine(primaryPreview, 80) || "User prompt";
    }

    let durationMs: number | null = null;
    if (category === "assistant") {
      durationMs = steps[step - 1]?.durationMs ?? null;
    } else if (primaryMessage.role === "toolResult") {
      const toolCallId = nonEmptyString(primaryMessage.toolCallId);
      const fallbackDuration = nonNegativeNumber(finiteNumber(primaryMessage.durationMs));
      const matchedStepIndex = matchedToolResultStep.get(projectedEntry.sourceEntry.id);
      durationMs =
        toolCallId && matchedStepIndex !== undefined && resolveToolDuration
          ? resolveToolDuration(matchedStepIndex, toolCallId, fallbackDuration)
          : fallbackDuration;
    }

    const previewText = entryMessages
      .map((message) => formatSessionMessage(message, "preview"))
      .join("\n\n");
    const hasImage = entryMessages.some((message) =>
      contentBlocksOf(message.content).some((block) => block.type === "image"),
    );
    const bodyText = hasImage
      ? entryMessages.map((message) => formatSessionMessage(message, "body")).join("\n\n")
      : previewText;
    const detected = detectPreviewKind(bodyText);
    pushItem({
      id,
      category,
      step,
      tag,
      label,
      timestamp:
        finiteNumber(primaryMessage.timestamp) ??
        parseTimestampMs(primaryMessage.timestamp) ??
        parseTimestampMs(projectedEntry.sourceEntry.timestamp),
      estimatedTokens: entryMessages.reduce(
        (sum, message) => sum + estimateMessageTokens(message),
        0,
      ),
      ok: !primaryMessage.isError,
      durationMs,
      body: bodyText,
      previewSource: previewText,
      previewKind: detected.previewKind,
      language: detected.language,
    });
  }

  return { items, hasSystemMessage: Boolean(systemMessage) };
}

export function loadPiTranscript(
  baseDir: string,
  sessionFile: string,
  expectedSessionId: string | null,
  budget: ByteBudget,
  options?: { isAcpSessionId?: (headerId: string) => boolean },
): PiTranscriptLoadResult {
  const entries: SessionEntry[] = [];
  const entriesById: SessionEntryMap = new Map();
  const skippedParentById: SkippedParentMap = new Map();
  let headerId: string | null = null;
  let headerParseFailed = false;
  let failureReason: "missing" | "mismatch" | "acp-mirror" | null = null;
  let lastEntryId: string | null = null;
  let partial = false;
  let lineCount = 0;
  const markSkipped = () => {
    partial = true;
  };

  let scan: ReturnType<typeof scanCompleteLines>;
  try {
    scan = scanCompleteLines(
      sessionFile,
      yaatLayout(baseDir).root,
      (line) => {
        const lineIndex = lineCount++;
        let rawEntry: unknown = null;
        let parseFailed = false;
        try {
          rawEntry = JSON.parse(line) as unknown;
        } catch {
          parseFailed = true;
        }
        if (lineIndex === 0) {
          headerParseFailed = parseFailed;
          const parsedHeaderId = piSessionHeaderId(asRecord(rawEntry), false) ?? null;
          if (!parsedHeaderId) {
            failureReason = "missing";
            return expectedSessionId !== null ? false : undefined;
          }
          if (expectedSessionId && parsedHeaderId !== expectedSessionId) {
            headerId = parsedHeaderId;
            failureReason = "mismatch";
            return false;
          }
          headerId = parsedHeaderId;
          if (expectedSessionId === null && options?.isAcpSessionId?.(parsedHeaderId)) {
            failureReason = "acp-mirror";
            return false;
          }
          return;
        }
        if (!isRecord(rawEntry)) {
          if (!failureReason) markSkipped();
          return;
        }
        if (
          rawEntry.type === "message" &&
          isRecord(rawEntry.message) &&
          isAcpAssistantMessage(rawEntry.message)
        ) {
          failureReason = "acp-mirror";
          return false;
        }
        if (failureReason) return;

        const entryId = nonEmptyString(rawEntry.id);
        if (entryId === null) return markSkipped();
        if (entriesById.has(entryId)) {
          lastEntryId = entryId;
          return markSkipped();
        }
        const parentValid =
          rawEntry.parentId === null || nonEmptyString(rawEntry.parentId) !== null;
        if (parentValid) lastEntryId = entryId;
        let entryValid =
          parentValid && nonEmptyString(rawEntry.type) !== null && rawEntry.type !== "session";
        if (entryValid) {
          if (rawEntry.type === "message") {
            entryValid = isValidSessionMessage(rawEntry.message);
          } else if (rawEntry.type === "custom_message") {
            entryValid =
              nonEmptyString(rawEntry.customType) !== null &&
              typeof rawEntry.display === "boolean" &&
              hasValidContentBlocks(rawEntry.content, isValidUserContentBlock);
          } else if (rawEntry.type === "compaction") {
            entryValid =
              typeof rawEntry.summary === "string" &&
              (rawEntry.systemMessage == null || isValidSystemMessage(rawEntry.systemMessage));
          } else if (rawEntry.type === "context_edit") {
            const targetEntry =
              typeof rawEntry.targetId === "string" && rawEntry.targetId.length > 0
                ? entriesById.get(rawEntry.targetId)
                : undefined;
            const targetRole =
              targetEntry?.type === "message" ? asRecord(targetEntry.message).role : null;
            entryValid =
              Boolean(targetEntry) &&
              (targetEntry!.type === "custom_message" ||
                targetRole === "user" ||
                targetRole === "assistant" ||
                targetRole === "toolResult") &&
              (rawEntry.replacement === null ||
                (isRecord(rawEntry.replacement) &&
                  hasValidContentBlocks(
                    rawEntry.replacement.content,
                    targetRole === "assistant"
                      ? isValidAssistantContentBlock
                      : isValidUserContentBlock,
                  )));
          }
        }
        if (
          rawEntry.type === "compaction" &&
          "firstKeptEntryId" in rawEntry &&
          typeof rawEntry.firstKeptEntryId !== "string"
        ) {
          delete rawEntry.firstKeptEntryId;
          partial = true;
        }
        if (!entryValid) {
          const parentId = nonEmptyString(rawEntry.parentId);
          skippedParentById.set(entryId, parentId);
          return markSkipped();
        }
        const validEntry = rawEntry as unknown as SessionEntry;
        entries.push(validEntry);
        entriesById.set(entryId, validEntry);
        skippedParentById.delete(entryId);
      },
      { budget, stopOnOversizedLine: false },
    );
  } catch (error) {
    const nonBenignError = lineCount > 0 || !isAbsentOrRejectedPathError(error);
    return {
      ok: false,
      reason: "missing",
      partial: nonBenignError,
      headerId,
      headerParseFailed,
      unverifiedSource: nonBenignError,
    };
  }

  partial ||= scan.partial;
  const scanUnverified = scan.budgetExceeded || scan.oversized || scan.incomplete;
  if (failureReason === "acp-mirror") {
    return {
      ok: false,
      reason: "acp-mirror",
      partial: false,
      headerId,
      headerParseFailed,
      unverifiedSource: false,
    };
  }
  if (failureReason === "mismatch") {
    return {
      ok: false,
      reason: "mismatch",
      partial,
      headerId,
      headerParseFailed,
      unverifiedSource: false,
    };
  }
  if (scan.budgetExceeded) {
    return {
      ok: false,
      reason: "oversized",
      partial: true,
      headerId,
      headerParseFailed,
      unverifiedSource: true,
    };
  }
  if (scan.oversized) {
    return {
      ok: false,
      reason: "oversized-line",
      partial: true,
      headerId,
      headerParseFailed,
      unverifiedSource: true,
    };
  }
  if (scan.incomplete) {
    return {
      ok: false,
      reason: "missing",
      partial: true,
      headerId,
      headerParseFailed,
      unverifiedSource: true,
    };
  }
  if (failureReason || !headerId) {
    const unverified = scanUnverified || (expectedSessionId === null && headerParseFailed);
    return {
      ok: false,
      reason: failureReason ?? "missing",
      partial,
      headerId,
      headerParseFailed,
      unverifiedSource: unverified,
    };
  }
  return {
    ok: true,
    entries,
    entriesById,
    skippedParentById,
    headerId,
    partial,
    lastEntryId,
  };
}

function loadAndWalkPiTranscript(options: {
  baseDir: string;
  sessionFile: string;
  sessionId: string | null;
  maxSessionBytes?: number;
  byteBudget?: ByteBudget;
  preloaded?: PiTranscriptLoadResult;
}) {
  const loaded =
    options.preloaded ??
    loadPiTranscript(
      options.baseDir,
      options.sessionFile,
      options.sessionId,
      options.byteBudget ?? createByteBudget(options.maxSessionBytes),
    );
  if (!loaded.ok) return { ok: false as const, loaded };

  const { entries, entriesById, skippedParentById, lastEntryId } = loaded;
  const reversedBranch: SessionEntry[] = [];
  const visitedIds = new Set<string>();
  let cyclic = false;
  let missingParent = false;

  // Bridge over skipped invalid entries, guarded against cycles.
  const resolveValidAncestor = (startId: string | null): string | null => {
    const localVisited = new Set<string>();
    let currentId = startId;
    while (currentId !== null && !entriesById.has(currentId) && skippedParentById.has(currentId)) {
      if (localVisited.has(currentId) || visitedIds.has(currentId)) {
        cyclic = true;
        return null;
      }
      localVisited.add(currentId);
      currentId = skippedParentById.get(currentId) ?? null;
    }
    return currentId;
  };

  const leafId = resolveValidAncestor(lastEntryId ?? entries.at(-1)?.id ?? null);
  let activePath: SessionEntry[] = [];
  let activePathById: SessionEntryMap = new Map();
  if (leafId !== null && entriesById.has(leafId)) {
    let currentEntry: SessionEntry | undefined = entriesById.get(leafId);
    while (currentEntry) {
      if (visitedIds.has(currentEntry.id)) {
        cyclic = true;
        break;
      }
      visitedIds.add(currentEntry.id);
      reversedBranch.push(currentEntry);
      const parentId = resolveValidAncestor(nonEmptyString(currentEntry.parentId));
      if (parentId !== null && !entriesById.has(parentId)) missingParent = true;
      currentEntry = parentId ? entriesById.get(parentId) : undefined;
    }
    reversedBranch.reverse();
    activePath = reversedBranch.map((entry, index) => ({
      ...entry,
      parentId: index === 0 ? null : reversedBranch[index - 1].id,
    })) as SessionEntry[];
    activePathById = new Map(activePath.map((entry) => [entry.id, entry] as const));
  } else {
    missingParent = leafId !== null || cyclic;
  }

  const active = { path: activePath, pathById: activePathById, cyclic, missingParent };
  return { ok: true as const, loaded, active, walk: walkActivePath(activePath) };
}

function unavailablePiContextResult(
  options: PiContextReadOptions,
  statusReason: string,
  partial: boolean,
): PiContextResult {
  const model = nonEmptyString(options.model);
  return {
    status: "unavailable",
    statusReason,
    sessionKey: options.sessionId ?? null,
    logicalSessionKey: options.sessionId ?? null,
    partial,
    model,
    channel: null,
    contextWindow: inferContextWindow(model, options.contextWindow),
    summary: emptySummary(),
    timing: emptyTiming(),
    timeline: emptyTimeline(),
    browser: null,
  };
}

const FAILURE_STATUS_REASONS: Partial<Record<PiTranscriptFailureReason, string>> = {
  mismatch: "Session transcript header does not match active session.",
  oversized: "Session transcript exceeds inspection size budget.",
  "oversized-line": "Session transcript contains an oversized line and cannot be verified.",
  "acp-mirror": "Session transcript belongs to an ACP session.",
};

export function readPiContext(options: PiContextReadOptions): PiContextResult {
  if (!options.sessionFile) {
    return unavailablePiContextResult(options, "No active session transcript yet.", false);
  }
  const evaluated = loadAndWalkPiTranscript({ ...options, sessionFile: options.sessionFile });
  if (!evaluated.ok) {
    const reason =
      FAILURE_STATUS_REASONS[evaluated.loaded.reason] ??
      "Session transcript file is missing or unreadable.";
    return unavailablePiContextResult(options, reason, evaluated.loaded.partial);
  }

  const { loaded, active, walk } = evaluated;
  const { steps, stepAux } = walk;
  const totalSteps = steps.length;
  const effectiveSessionId = options.sessionId ?? loaded.headerId;
  const partial = loaded.partial || active.cyclic || active.missingParent;
  const { timing, resolveToolDuration } = applyLifecycleTiming(
    options.baseDir,
    options.workspaceId,
    effectiveSessionId,
    loaded.entries,
    active.path,
    steps,
    stepAux,
  );
  const limit =
    Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : 60;
  const timeline = options.browserOnly
    ? { ...emptyTimeline(), totalSteps }
    : sliceTimelineSteps(steps, options.beforeStep, limit);

  let browser: SC.SessionContextBrowser | null = null;
  if (options.browserOnly || options.beforeStep === undefined || options.step !== undefined) {
    const targetStep = options.step ?? totalSteps;
    if (Number.isInteger(targetStep) && targetStep >= 1 && targetStep <= totalSteps) {
      const built = buildContextItems(active, walk, targetStep, resolveToolDuration);
      if (built) {
        const categoryGroups = new Map<SC.ContextCategoryId, SC.SessionContextCategoryGroup>();
        for (const categoryId of CATEGORY_ORDER) {
          categoryGroups.set(categoryId, {
            id: categoryId,
            name: PI_CATEGORY_NAMES[categoryId],
            estimatedTokens: 0,
            recorded: false,
            items: [],
          });
        }
        const groupFor = (id: SC.ContextCategoryId) =>
          categoryGroups.get(id) as SC.SessionContextCategoryGroup;
        if (built.hasSystemMessage) {
          groupFor("system").recorded = true;
          groupFor("schema").recorded = true;
        }
        for (const item of built.items) {
          const { content: _content, truncated: _truncated, ...browserItem } = item;
          groupFor(item.category).items.push(browserItem);
        }
        const orderedCategories = CATEGORY_ORDER.map(groupFor);
        for (const group of orderedCategories) {
          group.estimatedTokens = group.items.reduce((sum, item) => sum + item.estimatedTokens, 0);
          if (group.id !== "system" && group.id !== "schema") {
            group.recorded = group.items.length > 0;
          }
          if (group.id === "tool") {
            group.items = stripOlderToolPreviews(group.items);
          }
        }
        const estimatedTotalTokens = orderedCategories.reduce(
          (sum, group) => sum + group.estimatedTokens,
          0,
        );
        const measuredPromptTokens = steps[targetStep - 1]?.promptTokens ?? null;
        browser = {
          step: targetStep,
          isLive: targetStep === totalSteps,
          measuredPromptTokens,
          estimatedTotalTokens,
          unestimatedTokens:
            measuredPromptTokens !== null
              ? Math.max(0, measuredPromptTokens - estimatedTotalTokens)
              : 0,
          categories: orderedCategories,
        };
      }
    } else if (options.step !== undefined) {
      throw new RangeError("Step out of range");
    }
  }

  const lastStep = steps.at(-1);
  const configuredModel = nonEmptyString(options.model);
  const model = configuredModel ?? lastStep?.model ?? null;
  const channel = resolveDisplayChannel(
    configuredModel,
    lastStep?.model ?? null,
    walk.lastProvider,
  );
  return {
    status: "ok",
    sessionKey: effectiveSessionId,
    logicalSessionKey: effectiveSessionId,
    partial,
    model,
    channel,
    contextWindow: inferContextWindow(model, options.contextWindow),
    summary: walk.summary,
    timing,
    timeline,
    browser,
  };
}

export function readPiContextItem(options: {
  baseDir: string;
  sessionFile: string | null;
  sessionId: string | null;
  itemId: string;
  step?: number;
  maxSessionBytes?: number;
  byteBudget?: ByteBudget;
  preloaded?: PiTranscriptLoadResult;
}): SC.SessionContextItemBody | null {
  if (!options.sessionFile || !options.itemId) return null;
  const evaluated = loadAndWalkPiTranscript({ ...options, sessionFile: options.sessionFile });
  if (!evaluated.ok) return null;

  const { loaded, active, walk } = evaluated;
  const totalSteps = walk.steps.length;
  if (
    options.step !== undefined &&
    (!Number.isInteger(options.step) || options.step < 1 || options.step > totalSteps)
  ) {
    throw new RangeError("Step out of range");
  }
  const targetStep = options.step ?? totalSteps;
  if (!Number.isInteger(targetStep) || targetStep < 1 || targetStep > totalSteps) return null;

  const matched = buildContextItems(active, walk, targetStep, undefined, options.itemId)?.items[0];
  if (!matched) return null;
  return projectItemBody(
    {
      itemId: matched.id,
      title: matched.label,
      step: matched.step,
      category: matched.category,
      estimatedTokens: matched.estimatedTokens,
      source: "pi-session",
      sessionKey: options.sessionId ?? loaded.headerId,
    },
    matched.content,
    matched.truncated,
    matched,
    matched.preview,
  );
}
