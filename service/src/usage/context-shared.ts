import fs from "node:fs";
import type * as SC from "../../../shared/session-context";
import { recentToolStepSet } from "../../../shared/session-context";
import { bundledProvider } from "../session/acp/capabilities";
import { MODEL_OPTIONS } from "../config/presets";
import type { LifecycleRecord } from "../session/lifecycle";
import {
  InvalidRegularFile,
  readRegularFromPinnedDir,
  readRegularUnderRoot,
  type PinnedDir,
} from "../storage/regular";

export { assertNoSymlinkPath } from "../storage/regular";

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

export function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function safeNonNegativeInt(value: unknown): number | null {
  return isSafeNonNegativeInt(value) ? value : null;
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function nonNegativeNumber(value: number | null): number | null {
  return value !== null && value >= 0 ? value : null;
}

export function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function nonEmptyTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

export function safeJsonStringify(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? "";
  } catch {
    return "";
  }
}

const ABSENT_OR_LINK_ERRNO_CODES = new Set(["ENOENT", "ELOOP", "ENOTDIR", "EISDIR"]);

export function isAbsentOrRejectedPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code ?? "";
  return error instanceof InvalidRegularFile || ABSENT_OR_LINK_ERRNO_CODES.has(code);
}

export function isAcpAssistantMessage(msg: JsonRecord): boolean {
  return (
    msg.role === "assistant" &&
    ([msg.provider, msg.api].includes(bundledProvider.id) ||
      (typeof msg.model === "string" && msg.model.startsWith(`${bundledProvider.id}/`)))
  );
}

export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_SESSION_BYTES = 128 * 1024 * 1024;
export const MAX_RAW_BODY_BYTES = 512 * 1024;
export const MAX_PREVIEW_CHARS = 1200;
export const MAX_PREVIEW_LINES = 20;
export const IMAGE_TOKEN_ESTIMATE = 1200;

export function emptySummary(): SC.SessionContextSummary {
  return {
    totalSteps: 0,
    totalTurns: 0,
    cumulativeInput: 0,
    cumulativeCacheRead: 0,
    cumulativeCacheWrite: 0,
    cumulativeOutput: 0,
    cumulativeTotal: 0,
    cacheHitRate: null,
    livePromptTokens: null,
    peakPromptTokens: null,
    compactionCount: 0,
    contextEditCount: 0,
    modelSwitchCount: 0,
    hasRecordedSystem: false,
  };
}

export type TimeInterval = readonly [start: number, end: number];

/** Wall-clock duration of the union of closed intervals, counting overlapping spans once. */
export function unionIntervalMs(intervals: Iterable<TimeInterval>): number {
  const sorted = [...intervals].sort(([a], [b]) => a - b);
  let total = 0;
  let until = -Infinity;
  for (const [start, end] of sorted) {
    if (end <= start) continue;
    total += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return total;
}

export function emptyTiming(): SC.SessionContextTiming {
  return {
    available: false,
    mode: "none",
    totalActiveMs: 0,
    ttftMs: null,
    ttftCalls: 0,
    decodeMs: null,
    decodeCalls: 0,
    toolMs: 0,
    toolRuns: 0,
    compactionMs: null,
    compactionRuns: 0,
    tps: null,
    tpsBasis: null,
  };
}

export function addCompactionTiming(
  timing: SC.SessionContextTiming,
  entries: readonly { id: string; details?: unknown }[],
  records: readonly LifecycleRecord[],
  sessionId: string,
): SC.SessionContextTiming {
  const durationByEntryId = new Map<string, number | null>();
  for (const record of records) {
    const entryId = record.piCompactionEntryId;
    if (
      record.source !== "pi" ||
      record.sessionId !== sessionId ||
      record.kind !== "compaction" ||
      record.marker !== "compaction" ||
      !entryId ||
      !isSafeNonNegativeInt(record.durationMs)
    ) {
      continue;
    }
    durationByEntryId.set(entryId, durationByEntryId.has(entryId) ? null : record.durationMs);
  }
  let compactionMs = 0;
  let compactionRuns = 0;
  for (const entry of entries) {
    const detailDuration = isRecord(entry.details) ? entry.details.durationMs : undefined;
    const duration = isSafeNonNegativeInt(detailDuration)
      ? detailDuration
      : durationByEntryId.get(entry.id);
    if (duration == null) continue;
    compactionMs += duration;
    compactionRuns++;
  }
  if (compactionRuns === 0) return timing;
  const wasNone = timing.mode === "none";
  return {
    ...timing,
    available: true,
    mode: wasNone ? "2-part" : timing.mode,
    basis: wasNone ? "partial" : timing.basis,
    totalActiveMs: timing.totalActiveMs + compactionMs,
    compactionMs,
    compactionRuns,
  };
}

export type ByteBudget = { remaining: number; consumed: number; exceeded: boolean };

export function createByteBudget(maxBytes = MAX_SESSION_BYTES): ByteBudget {
  return { remaining: Math.max(0, maxBytes), consumed: 0, exceeded: false };
}

type ScanFlag = "oversized" | "budgetExceeded" | "incomplete" | "partial";
export type ScanLinesResult = Record<ScanFlag, boolean>;
export type ScanLinesOptions = {
  budget?: ByteBudget;
  stopOnOversizedLine?: boolean;
  maxTotalBytes?: number;
};
type LineHandler = (line: string) => boolean | void;

function scanDescriptorLines(
  fd: number,
  initialSize: number,
  handler: LineHandler,
  options?: ScanLinesOptions,
): ScanLinesResult {
  const budget = options?.budget ?? createByteBudget(options?.maxTotalBytes ?? MAX_SESSION_BYTES);
  const finish = (
    oversized: boolean,
    budgetExceeded: boolean,
    incomplete: boolean,
    partial: boolean,
  ): ScanLinesResult => ({ oversized, budgetExceeded, incomplete, partial });
  if (budget.exceeded) return finish(false, true, false, true);

  let targetSize = initialSize;
  if (targetSize <= 0) {
    const grownSize = Number(fs.fstatSync(fd).size);
    if (grownSize <= 0) return finish(false, false, false, false);
    targetSize = grownSize;
  }

  const stopOnOversizedLine = options?.stopOnOversizedLine ?? true;
  let buffer = Buffer.allocUnsafe(Math.max(1, Math.min(65536, targetSize, budget.remaining)));
  let pendingChunks: Buffer[] = [];
  let lineBytes = 0;
  let hasOversizedLine = false;
  let hasPartialData = false;

  for (let offset = 0, bytesRead = 0; ; offset += bytesRead) {
    if (offset >= targetSize) {
      const currentSize = Number(fs.fstatSync(fd).size);
      if (currentSize <= targetSize) break;
      targetSize = currentSize;
      const desiredBufferSize = Math.min(65536, targetSize - offset, budget.remaining);
      if (desiredBufferSize > buffer.length) {
        buffer = Buffer.allocUnsafe(desiredBufferSize);
      }
    }
    if (budget.remaining <= 0) {
      budget.remaining = 0;
      budget.exceeded = true;
      return finish(hasOversizedLine, true, false, true);
    }
    const bytesToRead = Math.min(buffer.length, targetSize - offset, budget.remaining);
    bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, offset);
    if (!bytesRead) return finish(hasOversizedLine, false, true, true);
    budget.remaining -= bytesRead;
    budget.consumed += bytesRead;

    for (
      let pos = 0, newlineIndex = 0;
      pos < bytesRead;
      pos = newlineIndex + 1, pendingChunks = [], lineBytes = 0
    ) {
      newlineIndex = buffer.subarray(0, bytesRead).indexOf(10, pos);
      const sliceEnd = newlineIndex === -1 ? bytesRead : newlineIndex;
      lineBytes += sliceEnd - pos;
      if (lineBytes > MAX_LINE_BYTES) {
        hasOversizedLine = true;
        if (stopOnOversizedLine) return finish(true, false, false, false);
        pendingChunks = [];
      } else {
        pendingChunks.push(Buffer.from(buffer.subarray(pos, sliceEnd)));
      }
      if (newlineIndex === -1) break;
      if (lineBytes > MAX_LINE_BYTES) {
        hasPartialData = true;
        continue;
      }
      const lineText = Buffer.concat(pendingChunks, lineBytes).toString("utf8").replace(/\r$/, "");
      if (lineText.trim().length > 0 && handler(lineText) === false) {
        return finish(hasOversizedLine, false, false, hasPartialData);
      }
    }
  }

  hasOversizedLine ||= lineBytes > MAX_LINE_BYTES;
  hasPartialData ||=
    lineBytes > MAX_LINE_BYTES ||
    (lineBytes > 0 && Buffer.concat(pendingChunks, lineBytes).toString("utf8").trim().length > 0);
  return finish(hasOversizedLine, false, false, hasPartialData);
}

export function scanCompleteLines(
  file: string,
  root: string,
  handler: LineHandler,
  options?: ScanLinesOptions,
): ScanLinesResult {
  return readRegularUnderRoot(root, file, (fd, size) =>
    scanDescriptorLines(fd, size, handler, options),
  );
}

export function scanCompleteLinesFromPinnedDir(
  pinned: PinnedDir,
  relativeParts: readonly string[],
  handler: LineHandler,
  options?: ScanLinesOptions,
): ScanLinesResult {
  return readRegularFromPinnedDir(pinned, relativeParts, (fd, size) =>
    scanDescriptorLines(fd, size, handler, options),
  );
}

export function capCategoriesToPrompt(
  rawSlices: readonly SC.SessionContextCategorySlice[],
  promptTokens: number | null,
): { categories: SC.SessionContextCategorySlice[]; unestimatedTokens: number } {
  const nonZeroSlices = rawSlices.filter((slice) => slice.tokens > 0);
  if (promptTokens === null || promptTokens <= 0) {
    return { categories: [], unestimatedTokens: 0 };
  }
  const estimatedTotal = nonZeroSlices.reduce((sum, slice) => sum + slice.tokens, 0);
  if (estimatedTotal <= 0) {
    return { categories: [], unestimatedTokens: promptTokens };
  }
  const categories = nonZeroSlices.map((slice) => ({
    id: slice.id,
    tokens:
      estimatedTotal > promptTokens
        ? Math.floor((slice.tokens / estimatedTotal) * promptTokens)
        : Math.round(slice.tokens),
  }));
  const remainder = promptTokens - categories.reduce((sum, slice) => sum + slice.tokens, 0);
  if (estimatedTotal > promptTokens && remainder > 0 && categories.length > 0) {
    const largestIndex = categories.reduce(
      (best, slice, index) => (slice.tokens > categories[best].tokens ? index : best),
      0,
    );
    categories[largestIndex].tokens += remainder;
  }
  return {
    categories:
      estimatedTotal > promptTokens ? categories.filter((slice) => slice.tokens > 0) : categories,
    unestimatedTokens: estimatedTotal > promptTokens ? 0 : promptTokens - estimatedTotal,
  };
}

export function inferContextWindow(model: string | null, liveWindow: number | null): number | null {
  if (liveWindow && Number.isSafeInteger(liveWindow) && liveWindow > 0) return liveWindow;
  if (!model) return null;
  const bareModel = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const preset = MODEL_OPTIONS.find((option) => option.id === model || option.id === bareModel);
  if (preset?.contextWindow) return preset.contextWindow;
  const lower = bareModel.toLowerCase();
  if (/\[1m\]$/.test(lower) || lower.startsWith("gemini-")) return 1_000_000;
  if (lower.startsWith("gpt-5") || lower.startsWith("gpt-6")) return 400_000;
  if (lower.includes("codex")) return 400_000;
  if (lower.startsWith("claude-")) return 200_000;
  return lower.startsWith("kimi-") ? 256_000 : null;
}

export function summarizeOneLine(text: string, maxChars = 140): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

const TOOL_SUMMARY_KEYS =
  "command Command cmd path Path file_path filepath file query url pattern prompt description summary toolSummary input text".split(
    " ",
  );

export function resolveDisplayChannel(
  configuredModel: string | null,
  observedModel: string | null,
  observedChannel: string | null,
  fallbackChannel: string | null = null,
): string | null {
  if (!configuredModel) return observedChannel ?? fallbackChannel;
  const prefix = configuredModel.includes("/")
    ? configuredModel.slice(0, configuredModel.indexOf("/"))
    : null;
  if (observedModel && configuredModel !== observedModel) {
    return prefix ?? fallbackChannel;
  }
  if (!observedModel && prefix && observedChannel && prefix !== observedChannel) {
    return prefix;
  }
  return observedChannel ?? fallbackChannel;
}

export function summarizeToolArgs(args: unknown, maxChars = 140): string | null {
  let target = args;
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) target = parsed;
      } catch {
        // Fall through to plain one-line summary for malformed or truncated JSON strings.
      }
    }
    if (typeof target === "string") return summarizeOneLine(target, maxChars);
  }
  if (!isRecord(target)) return null;
  for (const value of [...TOOL_SUMMARY_KEYS.map((key) => target[key]), ...Object.values(target)]) {
    let text: string | null = null;
    if (typeof value === "string") text = value;
    else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") {
      text = String(value);
    } else if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
      text = value.join(" ");
    }
    if (text !== null && text.trim().length > 0) return summarizeOneLine(text, maxChars);
  }
  return null;
}

/** Preserve the full tool name when `shortToolTag` aliases or truncates it so search still finds it. */
export function formatToolLabel(
  tag: string,
  name: string,
  args: unknown,
  fallback = name,
  maxChars = 140,
): string {
  const argSummary = summarizeToolArgs(args, maxChars);
  if (tag === name) return argSummary || fallback;
  return argSummary ? summarizeOneLine(`${name} ${argSummary}`, maxChars) : name;
}

export function countLines(text: string): number {
  return text ? text.split("\n").length : 0;
}

export function buildPreview(text: string): { preview: string; hasMoreBody: boolean } {
  const lines = text.split("\n");
  const joined = lines.slice(0, MAX_PREVIEW_LINES).join("\n");
  let preview = joined;
  if (preview.length > MAX_PREVIEW_CHARS) preview = `${preview.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
  return { preview, hasMoreBody: lines.length > MAX_PREVIEW_LINES || preview !== joined };
}

/** Strip `preview` from tool items outside the default recent-step slice; full text loads via /context/item. */
export function stripOlderToolPreviews(
  items: readonly SC.SessionContextBrowserItem[],
): SC.SessionContextBrowserItem[] {
  const keepSteps = recentToolStepSet(items);
  return items.map((item) => {
    if (keepSteps.has(item.step) || item.preview === undefined) return item;
    const { preview: _preview, ...metaOnly } = item;
    return metaOnly;
  });
}

const TRUNCATION_NOTICE = "\n\n[Truncated at 512 KiB for browser safety]";

export function capRawBody(text: string): { content: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_RAW_BODY_BYTES) {
    return { content: text, truncated: false };
  }
  const byteBudget = MAX_RAW_BODY_BYTES - Buffer.byteLength(TRUNCATION_NOTICE, "utf8");
  let usedBytes = 0;
  let endOffset = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (usedBytes + charBytes > byteBudget) break;
    usedBytes += charBytes;
    endOffset += char.length;
  }
  return { content: `${text.slice(0, endOffset)}${TRUNCATION_NOTICE}`, truncated: true };
}

function pairMap(spec: string): Map<string, string> {
  return new Map(spec.split(" ").map((pair) => pair.split(":") as [string, string]));
}

const LANGUAGE_BY_EXTENSION = pairMap(
  "ts:ts tsx:tsx js:js jsx:jsx mjs:js cjs:js css:css html:html json:json jsonl:json md:markdown py:python sh:bash sql:sql toml:toml yaml:yaml yml:yaml",
);

export function detectPreviewKind(
  text: string,
  hint?: string,
): { previewKind: SC.ContextPreviewKind; language?: string } {
  if (/^diff --git /m.test(text)) return { previewKind: "diff", language: "diff" };
  if (/^--- /m.test(text) && /^\+\+\+ /m.test(text) && /^@@ /m.test(text)) {
    return { previewKind: "diff", language: "diff" };
  }
  const extension = hint?.match(/\.([a-zA-Z0-9]+)(?:\b|$)/)?.[1]?.toLowerCase();
  const language = extension ? LANGUAGE_BY_EXTENSION.get(extension) : undefined;
  if (language) return { previewKind: "code", language };
  const trimmed = text.trimStart();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ? { previewKind: "code", language: "json" }
    : { previewKind: "text" };
}

const SHORT_TOOL_TAGS = pairMap(
  "bash:bash run_command:bash read:read read_file:read view_file:read edit:edit edit_file:edit write:write write_file:write code_action:edit search_web:web grep:grep find:find ls:ls read_board:board write_objective:board write_item:board search_history:search project_status:status manage_session:session start_session:spawn subagent:spawn panel_tool:panel context_edit:prune",
);

export function shortToolTag(name: string): string {
  const cleaned = name.replace(/^mcp_pi-bridge_/, "").replace(/^pi_/, "");
  return SHORT_TOOL_TAGS.get(cleaned.toLowerCase()) ?? cleaned.replace(/_file$/, "").slice(0, 14);
}

export function sliceTimelineSteps<T extends { step: number }>(
  allSteps: readonly T[],
  beforeStep: number | undefined,
  limit: number,
): Omit<SC.SessionContextTimeline, "steps"> & { steps: T[] } {
  const eligible =
    beforeStep !== undefined ? allSteps.filter((step) => step.step < beforeStep) : allSteps;
  const steps = eligible.slice(Math.max(0, eligible.length - limit));
  const loadedRange = steps.length
    ? { firstStep: steps[0].step, lastStep: steps[steps.length - 1].step }
    : null;
  return {
    steps,
    totalSteps: allSteps.length,
    loadedRange,
    hasOlder: steps.length < eligible.length,
    olderCount: eligible.length - steps.length,
    nextBeforeStep: steps.length < eligible.length && loadedRange ? loadedRange.firstStep : null,
  };
}

export function emptyTimeline(): SC.SessionContextTimeline {
  return sliceTimelineSteps([], undefined, 0);
}

export const PI_CATEGORY_NAMES: Record<SC.ContextCategoryId, string> = {
  system: "System & Rules",
  schema: "Tool Schemas",
  user: "User & Injected",
  assistant: "Assistant",
  tool: "Tool Results",
};

export const ACP_CATEGORY_NAMES: Record<SC.ContextCategoryId, string> = {
  ...PI_CATEGORY_NAMES,
  system: "Provider Host & Schemas",
  user: "User & Checkpoints",
  assistant: "Assistant & Thinking",
};

export function summarizeTokens(
  steps: readonly SC.SessionContextStep[],
  counts: Pick<SC.SessionContextSummary, "compactionCount" | "modelSwitchCount"> &
    Partial<Pick<SC.SessionContextSummary, "contextEditCount" | "hasRecordedSystem">>,
) {
  const summary = { ...emptySummary(), ...counts, totalSteps: steps.length };
  for (const step of steps) {
    summary.totalTurns = Math.max(summary.totalTurns, step.turn ?? 0);
    summary.cumulativeInput += step.inputTokens ?? 0;
    summary.cumulativeCacheRead += step.cacheReadTokens ?? 0;
    summary.cumulativeCacheWrite += step.cacheWriteTokens ?? 0;
    summary.cumulativeOutput += step.outputTokens ?? 0;
    if (step.promptTokens !== null) {
      summary.livePromptTokens = step.promptTokens;
      summary.peakPromptTokens = Math.max(summary.peakPromptTokens ?? 0, step.promptTokens);
    }
  }
  const prompt =
    summary.cumulativeInput + summary.cumulativeCacheRead + summary.cumulativeCacheWrite;
  summary.cumulativeTotal = prompt + summary.cumulativeOutput;
  summary.cacheHitRate = prompt > 0 ? summary.cumulativeCacheRead / prompt : null;
  return summary;
}

// Prefer measured decode times for TPS. Whole-model durations still contribute
// to active time on mixed transcripts, but never dilute the decode denominator.
export class ContextTiming {
  private readonly intervals: TimeInterval[] = [];
  private toolRuns = 0;
  private extraToolMs = 0;
  private ttftMs = 0;
  private readonly decode = { calls: 0, ms: 0, tokens: 0, measuredMs: 0 };
  private readonly model = { calls: 0, ms: 0, tokens: 0, measuredMs: 0 };

  addModel(output: number | null, duration: number | null, ttft: number | null = null) {
    if (duration === null) return;
    const sample = ttft === null ? this.model : this.decode;
    this.ttftMs += ttft ?? 0;
    sample.calls++;
    sample.ms += duration;
    if (output !== null && output >= 0 && duration > 0) {
      sample.tokens += output;
      sample.measuredMs += duration;
    }
  }
  addTool(interval: TimeInterval | null | undefined, duration: number) {
    this.toolRuns++;
    if (interval) this.intervals.push(interval);
    else this.extraToolMs += duration;
  }
  summary(): SC.SessionContextTiming {
    const three = this.decode.calls > 0;
    const sample = three ? this.decode : this.model;
    if (!sample.calls && !this.toolRuns) return emptyTiming();
    const toolMs = unionIntervalMs(this.intervals) + this.extraToolMs;
    const tps = sample.measuredMs > 0 ? sample.tokens / (sample.measuredMs / 1000) : null;
    return {
      ...emptyTiming(),
      available: true,
      mode: three ? "3-part" : "2-part",
      basis: sample.calls ? "active" : "partial",
      totalActiveMs: this.ttftMs + this.decode.ms + this.model.ms + toolMs,
      ttftMs: three ? this.ttftMs : null,
      ttftCalls: this.decode.calls,
      decodeMs: sample.calls ? sample.ms : null,
      decodeCalls: sample.calls,
      toolMs,
      toolRuns: this.toolRuns,
      tps,
      tpsBasis: tps === null ? null : three ? "output / decode" : "output / model",
    };
  }
}

export function projectItemBody(
  item: Pick<
    SC.SessionContextItemBody,
    "itemId" | "title" | "step" | "category" | "estimatedTokens" | "sessionKey" | "source"
  >,
  body: string,
  truncated = false,
  kind = detectPreviewKind(body),
  preview?: string,
): SC.SessionContextItemBody {
  const capped = capRawBody(body);
  return {
    ...item,
    content: capped.content,
    truncated: truncated || capped.truncated,
    lineCount: countLines(capped.content),
    previewKind: kind.previewKind,
    ...(kind.language ? { language: kind.language } : {}),
    ...(preview !== undefined ? { preview } : {}),
  };
}
