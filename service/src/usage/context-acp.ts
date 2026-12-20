import { join } from "node:path";
import type * as SC from "../../../shared/session-context";
import type { UsageObservation } from "../../../shared/usage";
import { readLifecycle } from "../session/lifecycle";
import { readAcpBindings } from "../storage/acp-registry";
import * as layout from "../storage/layout";
import * as regular from "../storage/regular";
import { decodeAcpStepTiming, type AcpStepTiming } from "./acp";
import * as shared from "./context-shared";
import {
  OBSERVATION_SELECT,
  observationFromRow,
  readOnlyUsageSnapshot,
  type ObservationRow,
} from "./ledger";
import { piSessionHeaderId } from "./workspace-bindings";

export interface AcpContextReadOptions {
  baseDir: string;
  workspaceId: string;
  piSessionId: string | null;
  sessionFile?: string | null;
  acpSessionIds?: readonly string[];
  model: string | null;
  contextWindow: number | null;
  beforeStep?: number;
  limit: number;
  step?: number;
  browserOnly?: boolean;
  maxSessionBytes?: number;
  byteBudget?: shared.ByteBudget;
}

export interface AcpContextResult {
  status: SC.ContextStatus;
  statusReason?: string;
  sourceKind: "acp-transcript" | "acp-usage-fallback";
  sessionKey: string | null;
  logicalSessionKey: string | null;
  partial: boolean;
  model: string | null;
  channel: string | null;
  contextWindow: number | null;
  summary: SC.SessionContextSummary;
  timing: SC.SessionContextTiming;
  timeline: SC.SessionContextTimeline;
  browser: SC.SessionContextBrowser | null;
}

type JsonRecord = shared.JsonRecord;
type TranscriptRow = { step_index: number; type: string; [key: string]: unknown };
type ToolBit = {
  name: string;
  summary: string;
  durationMs: number | null;
  interval: shared.TimeInterval | null;
};
type PiCompaction = {
  id: string;
  details?: JsonRecord;
  timestamp: number | null;
  firstKeptEntryId: string;
  previousAcpSessionId: string | null;
};
type PiEvents = { compactions: PiCompaction[]; contextEditCount: number; partial: boolean };
type Segment = {
  id: string;
  rows: TranscriptRow[];
  compactBefore: boolean;
  stepTimings: Map<number, AcpStepTiming> | null;
};
type ChainOptions = Pick<AcpContextReadOptions, "baseDir" | "sessionFile" | "acpSessionIds">;
type Chain = { segments: Segment[]; pi: PiEvents; sessionKey: string; partial: boolean };

const MAX_ACP_STEP_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_ACP_DB_TIMING_ROWS = 100_000;
const MAX_ACP_DB_STEP_DURATION_MS = 3_600_000;

const NO_RECORDS_REASON = "No ACP transcript or usage records found for this session.";
const HOST_PREVIEW =
  "Anchored host overhead from the Step 1 measured prompt minus the recorded pre-step user estimate. The provider host prompt and tool schemas are not recorded as individual transcript rows.";
const HOST_TITLE = "Provider host prompt & tool schemas";
const ACP_SESSION_UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const SIMPLE_ROLES: Record<string, "user" | "checkpoint" | "system"> = {
  USER_INPUT: "user",
  CHECKPOINT: "checkpoint",
  SYSTEM_MESSAGE: "system",
};
const ROW_TITLES: Record<string, string> = {
  PLANNER_RESPONSE: "Assistant response",
  USER_INPUT: "User input",
  CHECKPOINT: "Checkpoint",
  SYSTEM_MESSAGE: "System message",
};
const TOOL_SUMMARY_KEYS =
  "command Command cmd path Path file_path filepath file query url pattern prompt description summary toolSummary input text".split(
    " ",
  );

const {
  isAbsentOrRejectedPathError,
  isRecord,
  isSafeNonNegativeInt,
  nonEmptyTrimmedString: nonEmpty,
  parseTimestampMs: tsOf,
  stringOrEmpty: textOf,
} = shared;

const estimateTextTokens = (text: string): number =>
  text.length > 0 ? Math.ceil(text.length / 4) : 0;
const estimateFieldTokens = (value: unknown): number => estimateTextTokens(textOf(value));

function estimateAssistantRowTokens(row: TranscriptRow): number {
  // isValidTranscriptRow already verified every planner tool_call is a record.
  const calls = Array.isArray(row.tool_calls) ? (row.tool_calls as JsonRecord[]) : [];
  return (
    estimateFieldTokens(row.thinking) +
    estimateFieldTokens(row.content) +
    (calls.length > 0 ? estimateTextTokens(JSON.stringify(row.tool_calls)) : 0)
  );
}

function stripTimingPrefix(content: string): string {
  let text = content;
  let match: RegExpExecArray | null;
  while ((match = /^(?:Created At|Completed At):[^\n]*(?:\n|$)/.exec(text)) !== null) {
    text = text.slice(match[0].length);
  }
  return text;
}

function toolTimingFromTranscript(
  content: string,
): { durationMs: number; interval: shared.TimeInterval } | null {
  const created = tsOf(content.match(/^Created At:\s*(.+)$/m)?.[1]);
  const completed = tsOf(content.match(/^Completed At:\s*(.+)$/m)?.[1]);
  if (created === null || completed === null) return null;
  const durationMs = completed - created;
  return durationMs >= 0 && durationMs <= 1_800_000
    ? { durationMs, interval: [created, completed] }
    : null;
}

function readSegmentStepTimings(
  baseDir: string,
  segmentId: string,
): Map<number, AcpStepTiming> | null {
  const { root, acpConversationsDir } = layout.yaatLayout(baseDir);
  const dbPath = join(acpConversationsDir, `${segmentId}.db`);
  try {
    return regular.withReadOnlySqliteUnderRoot(root, dbPath, (db) => {
      if (
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'steps'").get()
      ) {
        return null;
      }
      const timings = new Map<number, AcpStepTiming>();
      const rows = db
        .prepare(
          `SELECT idx,
            CASE WHEN typeof(metadata) = 'blob' AND length(metadata) <= ? THEN metadata END AS metadata
          FROM steps ORDER BY idx LIMIT ?`,
        )
        .iterate(MAX_ACP_STEP_METADATA_BYTES, MAX_ACP_DB_TIMING_ROWS);
      for (const row of rows) {
        const idx = Number(row.idx);
        const metadata = row.metadata;
        if (!isSafeNonNegativeInt(idx) || !(metadata instanceof Uint8Array)) continue;
        const decoded = decodeAcpStepTiming(metadata);
        if (decoded) timings.set(idx, decoded);
      }
      return timings.size > 0 ? timings : null;
    });
  } catch {
    return null;
  }
}

function summaryFrom(source: JsonRecord): string | null {
  for (const value of [...TOOL_SUMMARY_KEYS.map((key) => source[key]), ...Object.values(source)]) {
    let text: string | null = null;
    if (typeof value === "string") text = value;
    else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") {
      text = String(value);
    }
    if (text !== null && text.trim().length > 0) return shared.summarizeOneLine(text);
  }
  return null;
}

function toolInfo(
  call: JsonRecord | undefined,
  row: TranscriptRow,
  content: string,
): { name: string; summary: string } {
  const name = (call ? (nonEmpty(call.name) ?? nonEmpty(call.tool)) : null) ?? row.type;
  if (call) {
    const args = call.args ?? call.arguments;
    if (isRecord(args)) {
      const fromArgs = summaryFrom(args);
      if (fromArgs) return { name, summary: fromArgs };
    } else if (typeof args === "string" && args.trim().length > 0) {
      return { name, summary: shared.summarizeOneLine(args) };
    }
    const rest = Object.fromEntries(
      Object.entries(call).filter(([key]) => !["name", "tool", "args", "arguments"].includes(key)),
    );
    const fromCall = summaryFrom(rest);
    if (fromCall) return { name, summary: fromCall };
    if (isRecord(args)) return { name, summary: shared.summarizeOneLine(JSON.stringify(args)) };
  }
  const firstLine = stripTimingPrefix(content)
    .split("\n")
    .find((line) => line.trim().length > 0);
  return { name, summary: firstLine ? shared.summarizeOneLine(firstLine) : "" };
}

function formatRowBody(row: TranscriptRow): string {
  const content = textOf(row.content);
  const error = textOf(row.error);
  const parts: string[] = [];
  const addSection = (label: string | undefined, value: string): void => {
    if (label ? value.trim().length > 0 : value.length > 0) {
      parts.push(label ? `[${label}]\n${value}` : value);
    }
  };
  if (row.type === "PLANNER_RESPONSE") {
    addSection("Thinking", textOf(row.thinking));
    if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
      addSection("Tool calls", JSON.stringify(row.tool_calls, null, 2));
    }
    addSection(undefined, content);
    addSection("Error", error);
  } else {
    addSection("Error", error);
    addSection(undefined, content);
  }
  return parts.join("\n\n") || JSON.stringify(row, null, 2);
}

const optionalStringFieldsOk = (record: JsonRecord, fields: readonly string[]): boolean =>
  fields.every((field) => record[field] === undefined || typeof record[field] === "string");

function isValidToolCall(call: unknown): boolean {
  if (!isRecord(call)) return false;
  const argOk = (value: unknown): boolean =>
    value === undefined || typeof value === "string" || isRecord(value);
  return (
    optionalStringFieldsOk(call, ["name", "tool", "id"]) &&
    argOk(call.args) &&
    argOk(call.arguments)
  );
}

function isValidTranscriptRow(parsed: unknown): boolean {
  if (
    !isRecord(parsed) ||
    !isSafeNonNegativeInt(parsed.step_index) ||
    typeof parsed.type !== "string" ||
    parsed.type.length === 0
  ) {
    return false;
  }
  const row = parsed as TranscriptRow;
  if (
    row.truncated_fields !== undefined &&
    (!Array.isArray(row.truncated_fields) ||
      !row.truncated_fields.every((value) => typeof value === "string"))
  ) {
    return false;
  }
  if (row.type === "PLANNER_RESPONSE") {
    return (
      isSafeNonNegativeInt(row.input_tokens) &&
      (row.cache_read_tokens === undefined || isSafeNonNegativeInt(row.cache_read_tokens)) &&
      (row.output_tokens === undefined || isSafeNonNegativeInt(row.output_tokens)) &&
      optionalStringFieldsOk(row, ["created_at", "content", "thinking", "error", "model"]) &&
      (row.tool_calls === undefined ||
        (Array.isArray(row.tool_calls) && row.tool_calls.every(isValidToolCall)))
    );
  }
  if (SIMPLE_ROLES[row.type]) return optionalStringFieldsOk(row, ["created_at", "content"]);
  return (
    optionalStringFieldsOk(row, ["created_at", "content", "error", "status"]) &&
    (row.exit_code === undefined ||
      (typeof row.exit_code === "number" && Number.isFinite(row.exit_code))) &&
    (row.tool_call === undefined ||
      (isRecord(row.tool_call) && optionalStringFieldsOk(row.tool_call, ["name", "tool"])))
  );
}

const INVALID_ROW = new Error("Invalid ACP transcript row");

/** Scan a transcript once, validating rows and rejecting duplicate step indices. */
function scanTranscript(
  pinned: regular.PinnedDir,
  relParts: readonly string[],
  budget: shared.ByteBudget,
  compactTypesByStep?: Map<number, string>,
): { rows: TranscriptRow[]; partial: boolean } {
  const rows: TranscriptRow[] = [];
  const seen = new Set<number>();
  const fail = (partial: boolean) => ({ rows: [] as TranscriptRow[], partial });
  try {
    const result = shared.scanCompleteLinesFromPinnedDir(
      pinned,
      relParts,
      (line) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line) as unknown;
        } catch {
          throw INVALID_ROW;
        }
        if (!isValidTranscriptRow(parsed)) throw INVALID_ROW;
        const row = parsed as TranscriptRow;
        const expectedType = compactTypesByStep?.get(row.step_index);
        if (seen.has(row.step_index) || (expectedType !== undefined && expectedType !== row.type)) {
          throw INVALID_ROW;
        }
        seen.add(row.step_index);
        rows.push(row);
      },
      { budget },
    );
    if (result.oversized || result.budgetExceeded || result.incomplete) return fail(true);
    return { rows, partial: result.partial };
  } catch (error) {
    return fail(error === INVALID_ROW || rows.length > 0 || !isAbsentOrRejectedPathError(error));
  }
}

/** Pin the private ACP home without following links. Absent/rejected -> null; `fn` errors propagate. */
export function withVerifiedAcpRoot<T>(
  baseDir: string,
  fn: (pinned: regular.PinnedDir) => T,
): T | null {
  let fnEntered = false;
  const tracked = (pinned: regular.PinnedDir): T => {
    fnEntered = true;
    return fn(pinned);
  };
  try {
    const { root, acpGeminiDir } = layout.yaatLayout(baseDir);
    return regular.withPinnedDirUnderRoot(root, acpGeminiDir, tracked);
  } catch (error) {
    if (fnEntered) throw error;
    if (isAbsentOrRejectedPathError(error)) return null;
    throw error;
  }
}

function readPiEvents(
  opts: ChainOptions,
  piSessionId: string,
  budget: shared.ByteBudget,
): PiEvents {
  const result: PiEvents = { compactions: [], contextEditCount: 0, partial: false };
  if (!opts.sessionFile) return result;
  // ACP needs only the active Pi branch's boundaries, not message content or usage.
  const parents = new Map<string, string | null>();
  const compactions = new Map<string, PiCompaction>();
  const edits = new Set<string>();
  let first = true;
  let leaf: string | null = null;
  try {
    const scan = shared.scanCompleteLines(
      opts.sessionFile,
      layout.yaatLayout(opts.baseDir).root,
      (line) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = null;
        }
        if (first) {
          first = false;
          if (piSessionHeaderId(isRecord(parsed) ? parsed : null, false) !== piSessionId) {
            result.partial = true;
            return false;
          }
          return;
        }
        if (
          !isRecord(parsed) ||
          typeof parsed.id !== "string" ||
          !parsed.id ||
          (parsed.parentId !== null && typeof parsed.parentId !== "string") ||
          parents.has(parsed.id)
        ) {
          result.partial = true;
          return;
        }
        const { id, parentId } = parsed;
        parents.set(id, parentId);
        leaf = id;
        if (parsed.type === "context_edit") edits.add(id);
        if (parsed.type === "compaction" && typeof parsed.summary === "string") {
          const details = isRecord(parsed.details) ? parsed.details : undefined;
          const previous = nonEmpty(details?.previousAcpSessionId);
          compactions.set(id, {
            id,
            details,
            timestamp: tsOf(parsed.timestamp),
            firstKeptEntryId: textOf(parsed.firstKeptEntryId),
            previousAcpSessionId: previous && ACP_SESSION_UUID.test(previous) ? previous : null,
          });
        }
      },
      { budget, stopOnOversizedLine: false },
    );
    result.partial ||= scan.partial || scan.incomplete || scan.budgetExceeded;
  } catch (error) {
    result.partial ||= !isAbsentOrRejectedPathError(error);
    return result;
  }
  const seen = new Set<string>();
  for (let id = leaf as string | null; id !== null;) {
    const parent = parents.get(id);
    if (seen.has(id) || parent === undefined) {
      result.partial = true;
      break;
    }
    seen.add(id);
    const compaction = compactions.get(id);
    if (compaction) result.compactions.push(compaction);
    if (edits.has(id)) result.contextEditCount++;
    id = parent;
  }
  result.compactions.reverse();
  return result;
}

const WARM_PROMPT_START =
  "Write only a concise Markdown conversation checkpoint (at most 2,000 words).";

function withoutCheckpointTail(
  rows: TranscriptRow[],
  compactions: readonly PiCompaction[],
): TranscriptRow[] {
  const planner = rows.at(-1)?.type === "PLANNER_RESPONSE";
  const input = rows.at(planner ? -2 : -1);
  if (input?.type !== "USER_INPUT") return rows;
  const content = textOf(input.content)
    .replace(/^\s*<USER_REQUEST>\s*/i, "")
    .trimStart();
  if (!content.startsWith(WARM_PROMPT_START)) return rows;
  const at = tsOf(input.created_at);
  // Cold fallback can follow a failed warm request that already wrote native rows.
  const match = compactions.some(
    (compaction) =>
      (compaction.details?.warmCheckpointTail === true || compaction.details?.mode === "cold") &&
      compaction.firstKeptEntryId &&
      content.includes(`\n\nPi cut: first kept entry ${compaction.firstKeptEntryId}.`) &&
      (at === null || compaction.timestamp === null || at <= compaction.timestamp),
  );
  return match ? rows.slice(0, planner ? -2 : -1) : rows;
}

function resolveChain(opts: ChainOptions, piSessionId: string, budget: shared.ByteBudget) {
  const instance = layout.yaatLayout(opts.baseDir);
  const registry = readAcpBindings(instance.acpSessionRegistry, instance.root);
  const active = registry.status === "ok" ? registry.bindings.get(piSessionId) : undefined;
  const pi = readPiEvents(opts, piSessionId, budget);
  const retired = new Map<string, PiCompaction[]>();
  for (const compaction of pi.compactions) {
    if (!compaction.previousAcpSessionId) continue;
    const boundaries = retired.get(compaction.previousAcpSessionId) ?? [];
    boundaries.push(compaction);
    retired.set(compaction.previousAcpSessionId, boundaries);
  }
  // Align the frozen list at shared IDs so an older unlinked segment does not
  // move past a known Pi boundary. The live registry binding is the final anchor.
  const anchors = new Set(retired.keys());
  if (active) anchors.add(active);
  const before = new Map<string, string[]>();
  let pending: string[] = [];
  for (const id of new Set(opts.acpSessionIds)) {
    if (!ACP_SESSION_UUID.test(id)) continue;
    if (anchors.has(id)) {
      before.set(id, pending);
      pending = [];
    } else {
      pending.push(id);
    }
  }
  if (active && !retired.has(active) && pending.length) {
    before.set(active, [...(before.get(active) ?? []), ...pending]);
    pending = [];
  }
  const ids = [...[...anchors].flatMap((id) => [...(before.get(id) ?? []), id]), ...pending];
  return {
    ids,
    retired,
    pi,
    sessionKey: active ?? ids.at(-1) ?? piSessionId,
    partial: pi.partial || registry.status === "unavailable",
  };
}

function scanChain(
  pinned: regular.PinnedDir,
  resolved: ReturnType<typeof resolveChain>,
  budget: shared.ByteBudget,
  baseDir?: string,
): Chain {
  const segments: Segment[] = [];
  let { partial } = resolved;
  let compactBefore = false;
  for (const id of resolved.ids) {
    const parsed = scanTranscript(pinned, layout.acpTranscriptRelativeParts(id), budget);
    const boundaries = resolved.retired.get(id);
    const rows = boundaries ? withoutCheckpointTail(parsed.rows, boundaries) : parsed.rows;
    partial ||= parsed.partial || (Boolean(boundaries) && rows.length === 0);
    const stepTimings = baseDir && rows.length > 0 ? readSegmentStepTimings(baseDir, id) : null;
    segments.push({ id, rows, compactBefore, stepTimings });
    if (rows.some((row) => row.type === "PLANNER_RESPONSE")) compactBefore = false;
    if (boundaries) compactBefore = true;
    if (budget.exceeded) break;
  }
  return { ...resolved, segments, partial };
}

function* segmentRows(segments: readonly Segment[]) {
  for (const segment of segments) {
    for (const [index, row] of segment.rows.entries()) {
      yield { row, segment, newSegment: index === 0 };
    }
  }
}

function resultBase(
  opts: AcpContextReadOptions,
  model: string | null,
  channel: string | null,
  partial: boolean,
) {
  return {
    sessionKey: opts.piSessionId ?? null,
    logicalSessionKey: opts.piSessionId ?? null,
    partial,
    model,
    channel,
    contextWindow: shared.inferContextWindow(model, opts.contextWindow),
  };
}

function unavailableResult(
  opts: AcpContextReadOptions,
  statusReason: string,
  partial = false,
): AcpContextResult {
  return {
    status: "unavailable",
    statusReason,
    sourceKind: "acp-usage-fallback",
    ...resultBase(opts, opts.model ?? null, null, partial),
    summary: shared.emptySummary(),
    timing: shared.emptyTiming(),
    timeline: shared.emptyTimeline(),
    browser: null,
  };
}

function blankStep(): SC.SessionContextStep {
  return {
    step: 0,
    turn: null,
    entryId: "",
    timestamp: null,
    model: null,
    promptTokens: null,
    inputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    deltaTokens: null,
    durationMs: null,
    ttftMs: null,
    decodeMs: null,
    toolMs: null,
    event: null,
    categories: [],
    unestimatedTokens: 0,
    userSummary: "",
    toolName: null,
    toolSummary: "",
    replySummary: "",
  };
}

function summarizeSteps(
  steps: SC.SessionContextStep[],
  counts: { compactionCount: number; modelSwitchCount: number; contextEditCount?: number },
): SC.SessionContextSummary {
  let cumulativeInput = 0;
  let cumulativeCacheRead = 0;
  let cumulativeCacheWrite = 0;
  let cumulativeOutput = 0;
  let peakPromptTokens: number | null = null;
  let totalTurns = 0;
  for (const step of steps) {
    cumulativeInput += step.inputTokens ?? 0;
    cumulativeCacheRead += step.cacheReadTokens ?? 0;
    cumulativeCacheWrite += step.cacheWriteTokens ?? 0;
    if (step.outputTokens !== null) cumulativeOutput += step.outputTokens;
    peakPromptTokens = Math.max(peakPromptTokens ?? 0, step.promptTokens ?? 0);
    totalTurns = Math.max(totalTurns, step.turn ?? 0);
  }
  const promptTotal = cumulativeInput + cumulativeCacheRead + cumulativeCacheWrite;
  return {
    ...shared.emptySummary(),
    totalSteps: steps.length,
    totalTurns,
    cumulativeInput,
    cumulativeCacheRead,
    cumulativeCacheWrite,
    cumulativeOutput,
    cumulativeTotal: promptTotal + cumulativeOutput,
    cacheHitRate: promptTotal > 0 ? cumulativeCacheRead / promptTotal : null,
    livePromptTokens: steps[steps.length - 1]?.promptTokens ?? null,
    peakPromptTokens,
    compactionCount: counts.compactionCount,
    contextEditCount: counts.contextEditCount ?? 0,
    modelSwitchCount: counts.modelSwitchCount,
  };
}

function fallbackResult(
  opts: AcpContextReadOptions,
  acpSessionId: string | null,
  piSessionId: string,
  partial: boolean,
): AcpContextResult {
  const snapshot = readOnlyUsageSnapshot(opts.baseDir, (db) => {
    const qBySession = `SELECT ${OBSERVATION_SELECT} FROM observations WHERE source = 'acp' AND session = ? AND unit = 'inference' ORDER BY timestamp, rowid`;
    const qImporter = `SELECT ${OBSERVATION_SELECT} FROM observations WHERE source = 'acp' AND unit = 'inference' AND pi_session_id = ? AND session != ? ORDER BY timestamp, rowid`;
    return [
      ...(acpSessionId ? [db.prepare(qBySession).all(acpSessionId) as ObservationRow[]] : []),
      db.prepare(qImporter).all(piSessionId, piSessionId) as ObservationRow[],
      db.prepare(qBySession).all(piSessionId) as ObservationRow[],
    ];
  });
  if (snapshot.status === "missing") return unavailableResult(opts, NO_RECORDS_REASON, partial);
  if (snapshot.status === "failed") return unavailableResult(opts, NO_RECORDS_REASON, true);

  let observations: UsageObservation[] = [];
  for (const rows of snapshot.value) {
    observations = [];
    for (const row of rows) {
      let obs: UsageObservation;
      try {
        obs = observationFromRow(row);
      } catch {
        partial = true;
        continue;
      }
      if ([obs.input, obs.cacheRead, obs.cacheWrite, obs.output].every(isSafeNonNegativeInt)) {
        observations.push(obs);
      } else {
        partial = true;
      }
    }
    if (observations.length > 0) break;
  }
  if (observations.length === 0) return unavailableResult(opts, NO_RECORDS_REASON, partial);
  if (
    opts.step !== undefined &&
    (!Number.isInteger(opts.step) || opts.step < 1 || opts.step > observations.length)
  ) {
    throw new RangeError("Step out of range");
  }

  const steps: SC.SessionContextStep[] = [];
  let lastModel: string | null = null;
  let lastChannel: string | null = null;
  for (const [index, obs] of observations.entries()) {
    const promptTokens = obs.input + obs.cacheRead + obs.cacheWrite;
    const model = nonEmpty(obs.model);
    const channel = nonEmpty(obs.channel);
    if (model) lastModel = model;
    if (channel) lastChannel = channel;
    steps.push({
      ...blankStep(),
      step: index + 1,
      entryId: typeof obs.id === "string" && obs.id.length > 0 ? obs.id : `acp:${index + 1}`,
      timestamp: shared.finiteNumber(obs.timestamp),
      model,
      promptTokens,
      inputTokens: obs.input,
      cacheReadTokens: obs.cacheRead,
      cacheWriteTokens: obs.cacheWrite,
      outputTokens: obs.output,
      deltaTokens: index === 0 ? null : promptTokens - (steps[index - 1].promptTokens ?? 0),
      unestimatedTokens: promptTokens,
    });
  }
  return {
    status: "fallback",
    statusReason: "Native ACP transcript unavailable; showing measured usage ledger totals only.",
    sourceKind: "acp-usage-fallback",
    ...resultBase(opts, opts.model ?? lastModel, lastChannel ?? "antigravity-acp", partial),
    summary: summarizeSteps(steps, { compactionCount: 0, modelSwitchCount: 0 }),
    timing: shared.emptyTiming(),
    timeline: shared.sliceTimelineSteps(steps, opts.beforeStep, opts.limit),
    browser: null,
  };
}

interface ProjectedAcpTranscript {
  steps: SC.SessionContextStep[];
  items: SC.SessionContextBrowserItem[];
  contextStarts: number[];
  plannerIndices: number[];
  hostItems: { step: number; tokens: number }[];
  compactionCount: number;
  modelSwitchCount: number;
  previousModel: string | null;
  timing: SC.SessionContextTiming;
}

function summarizeAcpTiming(totals: {
  hasThreePart: boolean;
  ttftMsSum: number;
  ttftCalls: number;
  decodeMsSum: number;
  decodeCalls: number;
  fallbackModelMsSum: number;
  fallbackModelCalls: number;
  toolIntervals: readonly shared.TimeInterval[];
  timingToolRuns: number;
  tps3Output: number;
  tps3DecodeMs: number;
  tps2Output: number;
  tps2ModelMs: number;
}): SC.SessionContextTiming {
  const {
    hasThreePart,
    ttftMsSum,
    ttftCalls,
    decodeMsSum,
    decodeCalls,
    fallbackModelMsSum,
    fallbackModelCalls,
    toolIntervals,
    timingToolRuns,
    tps3Output,
    tps3DecodeMs,
    tps2Output,
    tps2ModelMs,
  } = totals;
  if (!hasThreePart && fallbackModelCalls <= 0 && timingToolRuns <= 0) return shared.emptyTiming();
  const toolMs = shared.unionIntervalMs(toolIntervals);
  const hasModelTiming = hasThreePart || fallbackModelCalls > 0;
  const tpsTokens = hasThreePart ? tps3Output : tps2Output;
  const tpsDurMs = hasThreePart ? tps3DecodeMs : tps2ModelMs;
  const tps = tpsDurMs > 0 ? tpsTokens / (tpsDurMs / 1000) : null;
  return {
    ...shared.emptyTiming(),
    available: true,
    mode: hasThreePart ? "3-part" : "2-part",
    basis: hasModelTiming ? "active" : "partial",
    totalActiveMs: hasThreePart
      ? ttftMsSum + decodeMsSum + fallbackModelMsSum + toolMs
      : fallbackModelMsSum + toolMs,
    ttftMs: hasThreePart && ttftCalls > 0 ? ttftMsSum : null,
    ttftCalls: hasThreePart ? ttftCalls : 0,
    decodeMs: hasThreePart
      ? decodeCalls > 0
        ? decodeMsSum
        : null
      : fallbackModelCalls > 0
        ? fallbackModelMsSum
        : null,
    decodeCalls: hasThreePart ? decodeCalls : fallbackModelCalls,
    toolMs,
    toolRuns: timingToolRuns,
    tps,
    tpsBasis: tps === null ? null : hasThreePart ? "output / decode" : "output / model",
  };
}

function projectTranscriptChain(chain: Chain): ProjectedAcpTranscript {
  const steps: SC.SessionContextStep[] = [];
  const items: SC.SessionContextBrowserItem[] = [];
  let turn = 1;
  let hasPlannerInTurn = false;
  let currentUserSummary = "";
  let userAcc = 0;
  let assistantAcc = 0;
  let toolAcc = 0;
  let hostOverhead = 0;
  let previousPrompt: number | null = null;
  let previousModel: string | null = null;
  let compactPending = false;
  let leadingCheckpointDuplicatesPi = false;
  let compactionCount = chain.pi.compactions.length;
  let modelSwitchCount = 0;
  let currentCalls: JsonRecord[] = [];
  let acceptingTools = false;
  let postPlannerToolCount = 0;
  let plannerHasDbTiming = false;
  let stepToolIntervals: shared.TimeInterval[] = [];
  let pendingTools: ToolBit[] = [];
  const allToolIntervals: shared.TimeInterval[] = [];
  let timingToolRuns = 0;
  let hasThreePart = false;
  let ttftMsSum = 0;
  let ttftCalls = 0;
  let decodeMsSum = 0;
  let decodeCalls = 0;
  let fallbackModelMsSum = 0;
  let fallbackModelCalls = 0;
  let tps3Output = 0;
  let tps3DecodeMs = 0;
  let tps2Output = 0;
  let tps2ModelMs = 0;
  let plannerItem: SC.SessionContextBrowserItem | null = null;
  let plannerLabelPending = false;

  const contextStarts: number[] = [];
  const plannerIndices: number[] = [];
  const hostItems: { step: number; tokens: number }[] = [];
  let contextStart = 0;
  let segmentHasPlanner = false;
  let segmentHost = { step: 1, tokens: 0 };
  const unlinkedBoundaries = chain.pi.compactions
    .flatMap((compaction) =>
      !compaction.previousAcpSessionId && compaction.timestamp !== null
        ? [compaction.timestamp]
        : [],
    )
    .sort((a, b) => a - b);
  let unlinkedIndex = 0;

  for (const { row, segment, newSegment } of segmentRows(chain.segments)) {
    if (newSegment) {
      if (hasPlannerInTurn) turn++;
      hasPlannerInTurn = false;
      segmentHasPlanner = false;
      userAcc = 0;
      assistantAcc = 0;
      toolAcc = 0;
      hostOverhead = 0;
      acceptingTools = false;
      plannerHasDbTiming = false;
      stepToolIntervals = [];
      currentUserSummary = "";
      pendingTools = [];
      contextStart = items.length;
      compactPending ||= segment.compactBefore;
      leadingCheckpointDuplicatesPi = segment.compactBefore;
    }

    const itemId = `acp:${segment.id}:${row.step_index}`;
    const content = textOf(row.content);
    const timestamp =
      tsOf(row.created_at) ??
      (!SIMPLE_ROLES[row.type] && row.type !== "PLANNER_RESPONSE"
        ? tsOf(content.match(/^Created At:\s*(.+)$/m)?.[1])
        : null);
    const flagTruncated = Array.isArray(row.truncated_fields) && row.truncated_fields.length > 0;
    let category: SC.ContextCategoryId = "tool";
    let step = steps.length + 1;
    let tag = "";
    let label = "";
    let previewText = "";
    let ok = true;
    let itemDurationMs: number | null = null;

    if (SIMPLE_ROLES[row.type]) {
      let cleaned = content
        .replace(/<\/?USER_REQUEST>/gi, "")
        .replace(/Content of urn:\S+/gi, "")
        .trim();
      if (row.type === "USER_INPUT") {
        // agy flattens instruction resources into USER_INPUT. Keep the request
        // as the preview while accounting for every byte of the original row.
        if (
          /^\s*(?:<USER_REQUEST>\s*)?Content of urn:pi:antigravity-acp:instructions\//u.test(
            content,
          )
        ) {
          const heading = "\n\n---\n\n# Current Pi user request";
          const boundary = cleaned.indexOf(heading);
          if (boundary >= 0) cleaned = cleaned.slice(boundary + heading.length).trimStart();
        }
        if (hasPlannerInTurn) turn++;
        hasPlannerInTurn = false;
        currentUserSummary = shared.summarizeOneLine(cleaned);
      }
      if (row.type === "CHECKPOINT") {
        userAcc = estimateTextTokens(content);
        assistantAcc = 0;
        toolAcc = 0;
        contextStart = items.length;
        compactPending = true;
        if (leadingCheckpointDuplicatesPi) leadingCheckpointDuplicatesPi = false;
        else compactionCount++;
      } else {
        userAcc += estimateTextTokens(content);
      }
      acceptingTools = false;
      plannerHasDbTiming = false;
      stepToolIntervals = [];
      previewText = row.type === "USER_INPUT" ? cleaned : content;
      category = "user";
      tag = row.type === "USER_INPUT" ? "user" : row.type === "CHECKPOINT" ? "compact" : "system";
      label = shared.summarizeOneLine(previewText) || ROW_TITLES[row.type] || "";
    } else if (row.type === "PLANNER_RESPONSE") {
      const inputTokens = row.input_tokens as number;
      const cacheReadTokens = isSafeNonNegativeInt(row.cache_read_tokens)
        ? row.cache_read_tokens
        : 0;
      const outputTokens = isSafeNonNegativeInt(row.output_tokens) ? row.output_tokens : null;
      const promptTokens = inputTokens + cacheReadTokens;
      const model = nonEmpty(row.model);
      let eventNote: string | undefined;
      while (timestamp !== null && unlinkedBoundaries[unlinkedIndex] <= timestamp) {
        compactPending = true;
        unlinkedIndex++;
      }
      const isCompact = compactPending;
      if (isCompact && previousPrompt !== null && previousPrompt > promptTokens) {
        eventNote = `Compacted · reclaimed ${previousPrompt - promptTokens} tokens`;
      }
      compactPending = false;
      leadingCheckpointDuplicatesPi = false;
      const isModelSwitch = model !== null && previousModel !== null && model !== previousModel;
      if (isModelSwitch) modelSwitchCount++;
      if (isModelSwitch && !isCompact) {
        eventNote = `Model changed from ${previousModel} to ${model}`;
      }
      if (!segmentHasPlanner) {
        hostOverhead = Math.max(0, promptTokens - userAcc);
        segmentHost = { step, tokens: hostOverhead };
        segmentHasPlanner = true;
      }
      contextStarts.push(contextStart);
      plannerIndices.push(items.length);
      hostItems.push(segmentHost);
      const capped = shared.capCategoriesToPrompt(
        [
          { id: "system", tokens: hostOverhead },
          { id: "user", tokens: userAcc },
          { id: "assistant", tokens: assistantAcc },
          { id: "tool", tokens: toolAcc },
        ],
        promptTokens,
      );
      const thinking = textOf(row.thinking);
      const calls = Array.isArray(row.tool_calls) ? (row.tool_calls as JsonRecord[]) : [];
      const contentSummary = shared.summarizeOneLine(content);
      const thinkingSummary = shared.summarizeOneLine(thinking);

      // Prefer native DB CortexStepMetadata (created_at -> viewable_at -> finished_generating_at).
      // This covers all planner steps including final text replies with zero overlap against tool started_at..completed_at.
      let stepTtftMs: number | null = null;
      let stepDecodeMs: number | null = null;
      let stepFallbackModelMs: number | null = null;
      plannerHasDbTiming = false;
      const dbTiming = segment.stepTimings?.get(row.step_index) ?? null;
      if (
        dbTiming?.createdAt != null &&
        dbTiming.finishedGeneratingAt != null &&
        dbTiming.finishedGeneratingAt >= dbTiming.createdAt
      ) {
        const modelTotalMs = dbTiming.finishedGeneratingAt - dbTiming.createdAt;
        if (modelTotalMs <= MAX_ACP_DB_STEP_DURATION_MS) {
          if (
            dbTiming.viewableAt != null &&
            dbTiming.viewableAt >= dbTiming.createdAt &&
            dbTiming.finishedGeneratingAt >= dbTiming.viewableAt
          ) {
            stepTtftMs = dbTiming.viewableAt - dbTiming.createdAt;
            stepDecodeMs = dbTiming.finishedGeneratingAt - dbTiming.viewableAt;
            hasThreePart = true;
            ttftMsSum += stepTtftMs;
            ttftCalls++;
            decodeMsSum += stepDecodeMs;
            decodeCalls++;
            if (outputTokens !== null && stepDecodeMs > 0) {
              tps3Output += outputTokens;
              tps3DecodeMs += stepDecodeMs;
            }
          } else {
            stepFallbackModelMs = modelTotalMs;
            fallbackModelMsSum += modelTotalMs;
            fallbackModelCalls++;
            if (outputTokens !== null && modelTotalMs > 0) {
              tps2Output += outputTokens;
              tps2ModelMs += modelTotalMs;
            }
          }
          plannerHasDbTiming = true;
          itemDurationMs = modelTotalMs;
        }
      }

      stepToolIntervals = pendingTools.flatMap((tool) => (tool.interval ? [tool.interval] : []));
      const pendingToolMs =
        stepToolIntervals.length > 0 ? shared.unionIntervalMs(stepToolIntervals) : null;
      const stepModelMs =
        stepTtftMs !== null && stepDecodeMs !== null
          ? stepTtftMs + stepDecodeMs
          : stepFallbackModelMs;
      const pendingFirstSummary = pendingTools[0]?.summary ?? "";
      steps.push({
        ...blankStep(),
        step: steps.length + 1,
        turn,
        entryId: itemId,
        timestamp,
        model,
        promptTokens,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
        outputTokens,
        deltaTokens:
          steps.length === 0 || previousPrompt === null ? null : promptTokens - previousPrompt,
        event: isCompact ? "compact" : isModelSwitch ? "model" : null,
        ...(eventNote ? { eventNote } : {}),
        categories: capped.categories,
        unestimatedTokens: capped.unestimatedTokens,
        userSummary: currentUserSummary,
        toolName: pendingTools[0]?.name ?? null,
        toolSummary: pendingTools
          .map((tool) => tool.summary)
          .filter((summary) => summary.length > 0)
          .join("; "),
        ttftMs: stepTtftMs,
        decodeMs: stepDecodeMs ?? stepFallbackModelMs,
        toolMs: pendingToolMs,
        durationMs:
          stepModelMs === null && pendingToolMs === null
            ? null
            : (stepModelMs ?? 0) + (pendingToolMs ?? 0),
        replySummary: contentSummary || thinkingSummary,
      });
      label = contentSummary || thinkingSummary || pendingFirstSummary || "Assistant reply";
      plannerLabelPending =
        !contentSummary && !thinkingSummary && !pendingFirstSummary && pendingTools.length === 0;
      pendingTools = [];
      if (model !== null) previousModel = model;
      previousPrompt = promptTokens;
      hasPlannerInTurn = true;
      assistantAcc += estimateAssistantRowTokens(row);
      currentCalls = calls;
      acceptingTools = true;
      postPlannerToolCount = 0;
      previewText = content.trim().length > 0 ? content : thinking;
      category = "assistant";
      tag =
        thinking.trim().length > 0 && content.trim().length === 0 && calls.length > 0
          ? "thinking"
          : "reply";
    } else {
      // When native DB metadata is available for this segment, use only DB started_at (field 32)
      // -> completed_at (field 8) so unstarted/empty-metadata rows are never billed from streaming
      // transcript Created At. In transcript-only fallback, still skip INVALID unexecuted rows.
      let toolInterval: shared.TimeInterval | null = null;
      let durationMs: number | null = null;
      if (segment.stepTimings !== null) {
        const dbTiming = segment.stepTimings.get(row.step_index);
        if (
          dbTiming !== undefined &&
          dbTiming.startedAt !== null &&
          dbTiming.completedAt !== null &&
          dbTiming.completedAt >= dbTiming.startedAt &&
          dbTiming.completedAt - dbTiming.startedAt <= MAX_ACP_DB_STEP_DURATION_MS
        ) {
          toolInterval = [dbTiming.startedAt, dbTiming.completedAt];
          durationMs = dbTiming.completedAt - dbTiming.startedAt;
        }
      } else if (row.status !== "INVALID") {
        const parsedTiming = toolTimingFromTranscript(content);
        if (parsedTiming) {
          toolInterval = parsedTiming.interval;
          durationMs = parsedTiming.durationMs;
        }
      }
      step = acceptingTools ? steps[steps.length - 1].step : steps.length + 1;
      const call = acceptingTools ? currentCalls[postPlannerToolCount] : undefined;
      const info = toolInfo(call, row, content);
      if (toolInterval !== null && durationMs !== null) {
        allToolIntervals.push(toolInterval);
        timingToolRuns++;
      }
      if (acceptingTools) {
        const stepObj = steps[steps.length - 1];
        if (postPlannerToolCount === 0) {
          if (!plannerHasDbTiming) {
            const modelDur =
              stepObj.timestamp !== null && timestamp !== null
                ? timestamp - stepObj.timestamp
                : null;
            if (modelDur !== null && modelDur >= 0 && modelDur <= 900_000) {
              stepObj.decodeMs = modelDur;
              fallbackModelMsSum += modelDur;
              fallbackModelCalls++;
              if (stepObj.outputTokens !== null && modelDur > 0) {
                tps2Output += stepObj.outputTokens;
                tps2ModelMs += modelDur;
              }
              if (plannerItem !== null) plannerItem.durationMs = modelDur;
            }
          }
          if (plannerLabelPending && info.summary && plannerItem !== null) {
            plannerItem.label = info.summary;
          }
        }
        postPlannerToolCount++;
        if (info.summary) {
          stepObj.toolSummary = stepObj.toolSummary
            ? `${stepObj.toolSummary}; ${info.summary}`
            : info.summary;
        }
        if (stepObj.toolName === null) stepObj.toolName = info.name;
        if (toolInterval !== null) {
          stepToolIntervals.push(toolInterval);
          stepObj.toolMs = shared.unionIntervalMs(stepToolIntervals);
        }
        const hasStepModel = stepObj.ttftMs !== null || stepObj.decodeMs !== null;
        const stepModelDur = (stepObj.ttftMs ?? 0) + (stepObj.decodeMs ?? 0);
        stepObj.durationMs =
          !hasStepModel && stepObj.toolMs === null
            ? null
            : (hasStepModel ? stepModelDur : 0) + (stepObj.toolMs ?? 0);
      } else {
        pendingTools.push({
          name: info.name,
          summary: info.summary,
          durationMs,
          interval: toolInterval,
        });
      }
      toolAcc += estimateTextTokens(content);
      const stripped = stripTimingPrefix(content);
      previewText = stripped.trim().length > 0 ? stripped : textOf(row.error);
      tag = shared.shortToolTag(info.name);
      label = info.summary || info.name;
      ok =
        row.status !== "ERROR" &&
        !row.error &&
        (row.exit_code === undefined || row.exit_code === 0);
      itemDurationMs = durationMs;
    }

    const estimatedTokens =
      category === "assistant" ? estimateAssistantRowTokens(row) : estimateTextTokens(content);
    const preview = shared.buildPreview(previewText);
    const kind = shared.detectPreviewKind(previewText);
    const item: SC.SessionContextBrowserItem = {
      id: itemId,
      category,
      step,
      tag,
      label,
      timestamp,
      estimatedTokens,
      ok,
      durationMs: itemDurationMs,
      lineCount: shared.countLines(previewText),
      preview: preview.preview,
      previewKind: kind.previewKind,
      ...(kind.language ? { language: kind.language } : {}),
      hasMoreBody: preview.hasMoreBody || flagTruncated,
    };
    items.push(item);
    if (row.type === "PLANNER_RESPONSE") plannerItem = item;
  }

  return {
    steps,
    items,
    contextStarts,
    plannerIndices,
    hostItems,
    compactionCount,
    modelSwitchCount,
    previousModel,
    timing: summarizeAcpTiming({
      hasThreePart,
      ttftMsSum,
      ttftCalls,
      decodeMsSum,
      decodeCalls,
      fallbackModelMsSum,
      fallbackModelCalls,
      toolIntervals: allToolIntervals,
      timingToolRuns,
      tps3Output,
      tps3DecodeMs,
      tps2Output,
      tps2ModelMs,
    }),
  };
}

function buildAcpBrowserSnapshot(
  opts: AcpContextReadOptions,
  projected: ProjectedAcpTranscript,
): SC.SessionContextBrowser | null {
  if (opts.beforeStep !== undefined && opts.step === undefined && !opts.browserOnly) return null;
  const { steps, items, plannerIndices, contextStarts, hostItems } = projected;
  const targetStep = opts.step ?? steps.length;
  if (targetStep < 1 || targetStep > steps.length) throw new RangeError("Step out of range");

  const target = steps[targetStep - 1];
  const plannerIndex = plannerIndices[targetStep - 1];
  const startIndex = contextStarts[targetStep - 1];
  const included = items.slice(startIndex, plannerIndex + 1);
  for (let i = plannerIndex + 1; i < items.length && items[i].step <= targetStep; i++) {
    if (items[i].category === "tool" && items[i].step === targetStep) included.push(items[i]);
  }

  const host = hostItems[targetStep - 1];
  const hostKind = shared.detectPreviewKind(HOST_PREVIEW);
  const hostPreview = shared.buildPreview(HOST_PREVIEW);
  const hostItem: SC.SessionContextBrowserItem = {
    id: "acp:host",
    category: "system",
    step: host.step,
    tag: "host",
    label: HOST_TITLE,
    timestamp: null,
    estimatedTokens: host.tokens,
    ok: true,
    durationMs: null,
    lineCount: shared.countLines(HOST_PREVIEW),
    preview: hostPreview.preview,
    previewKind: hostKind.previewKind,
    ...(hostKind.language ? { language: hostKind.language } : {}),
    hasMoreBody: hostPreview.hasMoreBody,
  };
  const categories = (["system", "user", "assistant", "tool"] as const).map((id) => {
    const groupItems =
      id === "system" ? [hostItem] : included.filter((item) => item.category === id);
    return {
      id,
      name: shared.ACP_CATEGORY_NAMES[id],
      estimatedTokens: groupItems.reduce((sum, item) => sum + item.estimatedTokens, 0),
      recorded: id !== "system",
      items: groupItems,
    };
  });
  const estimatedTotalTokens = categories.reduce((sum, group) => sum + group.estimatedTokens, 0);
  return {
    step: targetStep,
    isLive: targetStep === steps.length,
    measuredPromptTokens: target.promptTokens,
    estimatedTotalTokens,
    unestimatedTokens: Math.max(0, (target.promptTokens ?? 0) - estimatedTotalTokens),
    categories,
  };
}

function buildTranscriptResult(opts: AcpContextReadOptions, chain: Chain): AcpContextResult {
  const projected = projectTranscriptChain(chain);
  return {
    status: "ok",
    sourceKind: "acp-transcript",
    ...resultBase(opts, opts.model ?? projected.previousModel, "antigravity-acp", chain.partial),
    sessionKey: chain.sessionKey,
    summary: summarizeSteps(projected.steps, {
      compactionCount: projected.compactionCount,
      modelSwitchCount: projected.modelSwitchCount,
      contextEditCount: chain.pi.contextEditCount,
    }),
    timing: projected.timing,
    timeline: opts.browserOnly
      ? { ...shared.emptyTimeline(), totalSteps: projected.steps.length }
      : shared.sliceTimelineSteps(projected.steps, opts.beforeStep, opts.limit),
    browser: buildAcpBrowserSnapshot(opts, projected),
  };
}

export function readAcpContext(opts: AcpContextReadOptions): AcpContextResult {
  if (!opts.piSessionId) {
    return unavailableResult(opts, "ACP session has not been initialized yet.");
  }
  const budget = opts.byteBudget ?? shared.createByteBudget(opts.maxSessionBytes);
  const resolved = resolveChain(opts, opts.piSessionId, budget);
  let chain: Chain = { ...resolved, segments: [] };
  if (resolved.ids.length) {
    try {
      chain =
        withVerifiedAcpRoot(opts.baseDir, (pinned) =>
          scanChain(pinned, resolved, budget, opts.baseDir),
        ) ?? chain;
    } catch {
      chain.partial = true;
    }
  }
  const { compactions, contextEditCount } = chain.pi;
  let result: AcpContextResult;
  if (hasPlanner(chain)) {
    result = buildTranscriptResult(opts, chain);
  } else {
    // Ledger native IDs take precedence over Pi-keyed monitor records.
    result = fallbackResult(opts, resolved.ids.at(-1) ?? null, opts.piSessionId, chain.partial);
    result.summary.compactionCount = compactions.length;
    result.summary.contextEditCount = contextEditCount;
  }
  result.sessionKey = chain.sessionKey;
  if (compactions.length) {
    let records: ReturnType<typeof readLifecycle> = [];
    if (compactions.some((compaction) => !isSafeNonNegativeInt(compaction.details?.durationMs))) {
      try {
        records = readLifecycle(opts.baseDir, opts.workspaceId);
      } catch {}
    }
    result.timing = shared.addCompactionTiming(
      result.timing,
      compactions,
      records,
      opts.piSessionId,
    );
  }
  return result;
}

const hasPlanner = (chain: Chain): boolean =>
  chain.segments.some(({ rows }) => rows.some((row) => row.type === "PLANNER_RESPONSE"));

export function readAcpContextItem(
  opts: Pick<
    AcpContextReadOptions,
    | "baseDir"
    | "piSessionId"
    | "sessionFile"
    | "acpSessionIds"
    | "step"
    | "maxSessionBytes"
    | "byteBudget"
  > & { itemId: string },
): SC.SessionContextItemBody | null {
  if (!opts.piSessionId || !opts.itemId) return null;
  const budget = opts.byteBudget ?? shared.createByteBudget(opts.maxSessionBytes);
  const isHost = opts.itemId === "acp:host";
  const parts = /^acp:(?:([\da-f-]+):)?(\d+)$/i.exec(opts.itemId);
  const targetStepIndex = parts ? Number(parts[2]) : NaN;
  if (!isHost && !Number.isSafeInteger(targetStepIndex)) return null;
  const resolved = resolveChain(opts, opts.piSessionId, budget);
  const segmentId = parts?.[1] ?? resolved.sessionKey;
  if (!resolved.ids.length || (!isHost && !resolved.ids.includes(segmentId))) return null;
  try {
    return withVerifiedAcpRoot(opts.baseDir, (pinned) => {
      const chain = scanChain(pinned, resolved, budget);
      if (!hasPlanner(chain)) return null;
      const lookupId = isHost ? opts.itemId : `acp:${segmentId}:${targetStepIndex}`;
      const matched = buildTranscriptResult(
        { ...opts, workspaceId: "", model: null, contextWindow: null, limit: 1, browserOnly: true },
        chain,
      )
        .browser?.categories.flatMap((category) => category.items)
        .find((item) => item.id === lookupId);
      if (!matched) return null;
      if (isHost) {
        let plannerCount = 0;
        let firstPlanner: TranscriptRow | undefined;
        for (const { row } of segmentRows(chain.segments)) {
          if (row.type === "PLANNER_RESPONSE" && ++plannerCount === matched.step) {
            firstPlanner = row;
            break;
          }
        }
        const firstPromptTokens = firstPlanner
          ? (firstPlanner.input_tokens as number) +
            (isSafeNonNegativeInt(firstPlanner.cache_read_tokens)
              ? firstPlanner.cache_read_tokens
              : 0)
          : null;
        const bodyText = `Provider host prompt and tool schemas are not recorded as individual ACP transcript rows.\nEstimated host overhead: ${matched.estimatedTokens} tokens. Anchored from the Step 1 measured prompt${firstPromptTokens !== null ? ` (${firstPromptTokens} tokens)` : ""} minus the recorded pre-step user estimate.`;
        const capped = shared.capRawBody(bodyText);
        const kind = shared.detectPreviewKind(bodyText);
        return {
          itemId: opts.itemId,
          title: HOST_TITLE,
          step: matched.step,
          category: "system",
          estimatedTokens: matched.estimatedTokens,
          lineCount: shared.countLines(capped.content),
          truncated: capped.truncated,
          source: "acp-transcript",
          sessionKey: chain.sessionKey,
          previewKind: kind.previewKind,
          ...(kind.language ? { language: kind.language } : {}),
          content: capped.content,
        };
      }
      const segment = chain.segments.find((candidate) => candidate.id === segmentId);
      if (!segment) return null;
      const compactRow = segment.rows.find((row) => row.step_index === targetStepIndex) ?? null;
      const fullScanned = scanTranscript(
        pinned,
        layout.acpFullTranscriptRelativeParts(segment.id),
        budget,
        new Map(segment.rows.map((row) => [row.step_index, row.type] as [number, string])),
      );
      const fullRow = fullScanned.rows.find((row) => row.step_index === targetStepIndex) ?? null;
      const useFull = compactRow !== null && fullRow !== null && fullRow.type === compactRow.type;
      const row = useFull ? fullRow : compactRow;
      if (!row) return null;
      const formattedBody = formatRowBody(row);
      const capped = shared.capRawBody(formattedBody);
      const kind = shared.detectPreviewKind(formattedBody);
      return {
        itemId: opts.itemId,
        title: ROW_TITLES[row.type] ?? row.type,
        step: matched.step,
        category:
          row.type === "PLANNER_RESPONSE" ? "assistant" : SIMPLE_ROLES[row.type] ? "user" : "tool",
        estimatedTokens:
          row.type === "PLANNER_RESPONSE"
            ? estimateAssistantRowTokens(row)
            : estimateFieldTokens(row.content),
        lineCount: shared.countLines(capped.content),
        truncated:
          capped.truncated ||
          (Array.isArray(row.truncated_fields) && row.truncated_fields.length > 0),
        source: useFull ? "acp-transcript-full" : "acp-transcript",
        sessionKey: chain.sessionKey,
        previewKind: kind.previewKind,
        ...(kind.language ? { language: kind.language } : {}),
        content: capped.content,
      };
    });
  } catch (error) {
    if (error instanceof RangeError && error.message === "Step out of range") throw error;
    return null;
  }
}
