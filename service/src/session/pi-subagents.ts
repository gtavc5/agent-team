import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { extractPiToolResultText, formatPiToolUse } from "./pi-tool-format";
import {
  definedFields,
  mergeToolResult,
  type ActiveAsyncChildRecord,
  type ActiveAsyncRunRecord,
  type StreamEvent,
} from "./types";

export const SUBAGENT_MODES = ["single", "parallel", "chain", "workflow"] as const;

export type TrackableSubagentMode = (typeof SUBAGENT_MODES)[number];

export function isTrackableSubagentMode(mode: unknown): mode is TrackableSubagentMode {
  return typeof mode === "string" && (SUBAGENT_MODES as readonly string[]).includes(mode);
}

export function makeSyntheticSubagentTaskId(toolCallId: string, childIndex: number): string {
  return `${toolCallId}:${childIndex}`;
}

export interface SubagentStepIdentity {
  childId?: unknown;
  workflowKey?: unknown;
  runId?: unknown;
}

function childIdentityCandidates(step: SubagentStepIdentity, index: number): string[] {
  return [step.childId, step.workflowKey, step.runId, `step:${index}`].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

export function resolveCanonicalChildId(step: SubagentStepIdentity, childIndex: number): string {
  return childIdentityCandidates(step, childIndex)[0];
}

export interface SubagentNotifyChild extends SubagentStepIdentity {
  transcriptPath?: string;
  sessionFile?: string;
  outputTruncated?: boolean;
  transcriptError?: string;
  summary?: string;
  usage?: Record<string, unknown>;
  canonicalChildId: string;
  stepIndex: number;
  status?: string;
}

export interface SubagentNotifyRun {
  runId: string;
  mode?: string;
  status?: string;
  asyncDir?: string;
  children: SubagentNotifyChild[];
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function* jsonlObjects(lines: Iterable<string>): Generator<Record<string, unknown>> {
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = objectValue(JSON.parse(line));
      if (row) yield row;
    } catch {
      // One malformed record does not invalidate the surrounding artifact.
    }
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function decodeNotifyChild(child: Record<string, unknown>, index: number): SubagentNotifyChild {
  const integer = (value: unknown) =>
    typeof value === "number" && Number.isInteger(value) ? value : undefined;
  const stepIndex = integer(child.stepIndex) ?? integer(child.index) ?? index;
  // Keep raw child fields when no normalized value is available.
  return {
    ...child,
    ...definedFields({
      transcriptPath: stringValue(child.transcriptPath) || undefined,
      sessionFile: stringValue(child.sessionFile ?? child.sessionPath) || undefined,
      outputTruncated: child.outputTruncated === true || child.outputPartial === true || undefined,
      transcriptError: stringValue(child.transcriptError) || undefined,
      summary: stringValue(child.summary ?? child.output ?? child.preview) || undefined,
      usage: objectValue(child.usage),
      canonicalChildId: resolveCanonicalChildId(child, stepIndex),
      stepIndex,
      status: stringValue(child.status ?? child.state) || undefined,
    }),
  };
}

function decodeNotifyRun(value: unknown): SubagentNotifyRun | undefined {
  const run = objectValue(value);
  const runId = stringValue(run?.runId ?? run?.id ?? run?.asyncId);
  if (!run || !runId) return;
  const rawChildren =
    [run.children, run.results, run.childRuns, run.childOutputs].find(Array.isArray) ?? [];
  // Workflow notices may separate execution identity from output metadata; the
  // output array is not necessarily in roster order. Only join explicit keys.
  const outputs =
    Array.isArray(run.childOutputs) && rawChildren !== run.childOutputs
      ? run.childOutputs.map(objectValue)
      : [];
  const sessionFile =
    rawChildren.length === 1 && run.sessionLabel === "Session file"
      ? stringValue(run.sessionValue)
      : undefined;
  const children = rawChildren.flatMap((child, index) => {
    const row = objectValue(child);
    if (!row) return [];
    const matches = outputs.filter(
      (output) =>
        output &&
        (typeof row.runId === "string" && typeof output.runId === "string"
          ? row.runId === output.runId
          : typeof row.workflowKey === "string" && row.workflowKey === output.workflowKey),
    );
    const decoded = decodeNotifyChild(
      matches.length === 1 ? { ...matches[0], ...row } : row,
      index,
    );
    if (!decoded.sessionFile && sessionFile) decoded.sessionFile = sessionFile;
    return [decoded];
  });
  return definedFields({
    runId,
    mode: stringValue(run.mode) || undefined,
    status: stringValue(run.status ?? run.state) || undefined,
    asyncDir: stringValue(run.asyncDir) || undefined,
    children,
  });
}

/** Decode only subagent-notify wire messages, never Session or transcript records. */
export function decodeSubagentNotifyWire(message: unknown): SubagentNotifyRun[] {
  const wire = objectValue(message);
  if (wire?.role !== "custom" || wire.customType !== "subagent-notify") return [];
  const details = objectValue(wire.details);
  if (!details) return [];
  const rawRuns = Array.isArray(details.runs) ? details.runs : [details];
  return rawRuns.flatMap((run) => {
    const decoded = decodeNotifyRun(run);
    return decoded ? [decoded] : [];
  });
}

interface SubagentExecution {
  model?: string;
  effort?: string;
}

/** Project only execution fields, never request overrides or plugin state. */
export function projectSubagentExecution(
  ...sources: (Record<string, unknown> | undefined)[]
): SubagentExecution {
  const model = sources.map((source) => stringValue(source?.model)?.trim()).find(Boolean);
  const effort = sources.map((source) => stringValue(source?.thinking)?.trim()).find(Boolean);
  return { ...(model && { model }), ...(effort && { effort }) };
}

interface ChildExecution extends SubagentExecution {
  events: StreamEvent[];
}

export type DecodePiSessionResult =
  ({ ok: true } & ChildExecution) | { ok: false; reason: "not_session_v3"; events: [] };

export function observedStatusExecution(
  step: Record<string, unknown> | undefined,
): SubagentExecution {
  const state = step?.status ?? step?.state;
  if (state === "pending" || state === "queued") return {};
  const resolved = objectValue(step?.resolvedModel);
  const model = sessionModel(resolved?.provider, resolved?.model);
  return model ? { ...projectSubagentExecution(step), model } : {};
}

export function assistantExecution(message: Record<string, unknown>): SubagentExecution {
  return projectSubagentExecution({
    model: sessionModel(message.provider, message.model),
    thinking: message.thinkingLevel,
  });
}

function sessionExecutionSetting(record: Record<string, unknown>): SubagentExecution {
  if (record.type === "model_change") {
    const model = sessionModel(record.provider, record.modelId);
    return model ? { model } : {};
  }
  if (record.type === "thinking_level_change") {
    const effort = stringValue(record.thinkingLevel)?.trim();
    return effort ? { effort } : {};
  }
  return {};
}

function sessionModel(provider: unknown, id: unknown): string | undefined {
  const model = stringValue(id)?.trim();
  const prefix = stringValue(provider)?.trim();
  if (!model) return;
  return prefix && !model.startsWith(`${prefix}/`) ? `${prefix}/${model}` : model;
}

function projectAssistantMessage(
  message: Record<string, unknown>,
  bridgeOwnedTools: ReadonlySet<string> | undefined,
  includeToolCalls: boolean,
  seenToolUses?: Set<string>,
): StreamEvent[] {
  const content = message.content;
  if (typeof content === "string") return content ? [{ kind: "text", content }] : [];
  if (!Array.isArray(content)) return [];
  const events: StreamEvent[] = [];
  for (const rawBlock of content) {
    const block = objectValue(rawBlock);
    if (!block) continue;
    if (block.type === "thinking" || block.type === "text") {
      const content = block.type === "thinking" ? block.thinking : block.text;
      if (typeof content === "string" && content) events.push({ kind: block.type, content });
    } else if (includeToolCalls && block.type === "toolCall" && typeof block.name === "string") {
      const event = projectToolUse(
        block.name,
        objectValue(block.arguments),
        stringValue(block.id),
        bridgeOwnedTools,
        seenToolUses,
      );
      if (event) events.push(event);
    }
  }
  return events;
}

function claimToolId(id: string | undefined, seen?: Set<string>): boolean {
  if (!id || !seen) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  return true;
}

function projectToolUse(
  toolName: string,
  args: Record<string, unknown> | undefined,
  id: string | undefined,
  bridgeOwnedTools?: ReadonlySet<string>,
  seen?: Set<string>,
): StreamEvent | undefined {
  if (!claimToolId(id, seen)) return;
  return {
    kind: "tool_use",
    ...formatPiToolUse(toolName, args, bridgeOwnedTools),
    // Complete artifacts retain even an explicitly empty id.
    ...(id !== undefined && (id || !seen) && { toolUseId: id }),
  };
}

function projectToolResult(
  message: Record<string, unknown>,
  content: unknown,
  toolUseId: string | undefined,
  source: "message" | "runner" = "message",
): StreamEvent {
  const toolName = stringValue(message.toolName);
  return definedFields({
    kind: "tool_result" as const,
    content: extractPiToolResultText(content),
    toolUseId,
    toolName: source === "runner" ? toolName || undefined : toolName,
    isError: message.isError === true || undefined,
    isMarkdown: (source === "message" && message.isMarkdown === true) || undefined,
    durationMs: typeof message.durationMs === "number" ? message.durationMs : undefined,
  });
}

function foldChildToolResults(events: StreamEvent[]): StreamEvent[] {
  const calls = new Map<string, StreamEvent>();
  // Only earlier calls can own a result, as in the live transcript.
  return events.filter((event) => {
    const id = event.toolUseId;
    if (!id) return true;
    if (event.kind === "tool_use" && !calls.has(id)) calls.set(id, event);
    if (event.kind !== "tool_result") return true;
    const call = calls.get(id);
    if (!call) return true;
    // Artifacts can report failure in tool_end but omit it in toolResult.
    mergeToolResult(call, event, true);
    return false;
  });
}

/** Decode the active branch of a native Pi Session v3 JSONL tree. */
export function decodePiSessionV3Tree(
  sessionFilePath: string,
  bridgeOwnedTools?: ReadonlySet<string>,
): DecodePiSessionResult {
  let lines: string[];
  try {
    lines = fs.readFileSync(sessionFilePath, "utf8").split(/\r?\n/);
    const header = objectValue(JSON.parse(lines[0] ?? ""));
    if (header?.type !== "session") return { ok: false, reason: "not_session_v3", events: [] };
  } catch {
    return { ok: false, reason: "not_session_v3", events: [] };
  }

  const byId = new Map<string, Record<string, unknown>>();
  let leaf: Record<string, unknown> | undefined;
  for (const entry of jsonlObjects(lines.slice(1))) {
    if (typeof entry.id !== "string") continue;
    byId.set(entry.id, entry);
    leaf = entry;
  }
  const branch: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let current = leaf;
  while (current && typeof current.id === "string" && !visited.has(current.id)) {
    visited.add(current.id);
    branch.push(current);
    current = typeof current.parentId === "string" ? byId.get(current.parentId) : undefined;
  }
  branch.reverse();

  const events: StreamEvent[] = [];
  let settings: SubagentExecution = {};
  let execution: SubagentExecution | undefined;
  for (const entry of branch) {
    if (entry.type === "model_change" || entry.type === "thinking_level_change") {
      settings = { ...settings, ...sessionExecutionSetting(entry) };
    }
    if (entry.type !== "message") continue;
    const message = objectValue(entry.message);
    if (!message) continue;
    if (message.role === "assistant") {
      // Snapshot settings at the reply, not a change made after it ran.
      settings = { ...settings, ...assistantExecution(message) };
      execution = { ...settings };
      events.push(...projectAssistantMessage(message, bridgeOwnedTools, true));
    } else if (message.role === "toolResult" || message.role === "tool_result") {
      events.push(projectToolResult(message, message.content, stringValue(message.toolCallId)));
    }
  }
  return { ok: true, events: foldChildToolResults(events), ...execution };
}

export interface ChildTranscriptMeta {
  outputTruncated?: boolean;
  transcriptError?: string;
}

export interface SubagentChildRef extends ChildTranscriptMeta, SubagentStepIdentity {
  sessionFile?: string;
  transcriptPath?: string;
}

function transcriptWarning(content: string): StreamEvent {
  return { kind: "notice", level: "warning", content };
}

function parseToolArguments(record: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof record.argsPayload !== "string") return objectValue(record.args);
  try {
    return objectValue(JSON.parse(record.argsPayload));
  } catch {
    return undefined;
  }
}

/** Decode the bounded child-transcript artifact protocol, including gap notices. */
export function decodeChildTranscriptArtifact(
  transcriptPath: string,
  bridgeOwnedTools?: ReadonlySet<string>,
  meta?: ChildTranscriptMeta,
): ChildExecution {
  let source: string;
  try {
    source = fs.readFileSync(transcriptPath, "utf8");
  } catch (error) {
    return {
      events: [
        transcriptWarning(
          `Child transcript unavailable at ${transcriptPath}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ],
    };
  }

  const events: StreamEvent[] = [];
  const warnings: StreamEvent[] = [];
  const state = createSubagentProjectionState();
  const batch = { warnings, toolCalls: new Map<string, StreamEvent>() };
  if (meta?.outputTruncated) {
    warnings.push(
      transcriptWarning("Child output was truncated; the transcript may be incomplete."),
    );
  }
  if (meta?.transcriptError) {
    warnings.push(transcriptWarning(`Child transcript error: ${meta.transcriptError}`));
  }
  for (const record of jsonlObjects(source.split(/\r?\n/))) {
    events.push(...projectTranscriptRecord(record, state, bridgeOwnedTools, batch).events);
  }
  events.push(...warnings);
  return { events: foldChildToolResults(events), ...state.execution };
}

export function reconstructSubagentChild(
  childRef: SubagentChildRef,
  bridgeOwnedTools?: ReadonlySet<string>,
): ChildExecution {
  if (childRef.sessionFile) {
    const decoded = decodePiSessionV3Tree(childRef.sessionFile, bridgeOwnedTools);
    if (decoded.ok) {
      const { events, model, effort } = decoded;
      const fallback =
        childRef.transcriptPath && (!model || !effort)
          ? decodeChildTranscriptArtifact(childRef.transcriptPath, bridgeOwnedTools, childRef)
          : undefined;
      return { events, model: model ?? fallback?.model, effort: effort ?? fallback?.effort };
    }
  }
  if (childRef.transcriptPath) {
    return decodeChildTranscriptArtifact(childRef.transcriptPath, bridgeOwnedTools, childRef);
  }
  return {
    events: [
      transcriptWarning(
        `No valid session file or child transcript is available for ${childRef.sessionFile ?? "this subagent child"}.`,
      ),
    ],
  };
}

export interface IncrementalJsonlCursor {
  filePath: string;
  offset: number;
  carry: Buffer;
}

export function createIncrementalJsonlCursor(
  filePath: string,
  initialOffset = 0,
): IncrementalJsonlCursor {
  return {
    filePath,
    offset: Number.isFinite(initialOffset) && initialOffset > 0 ? Math.floor(initialOffset) : 0,
    carry: Buffer.alloc(0),
  };
}

/** Byte offset up to the last newline-delimited record consumed from the cursor. */
export function consumedJsonlOffset(cursor: IncrementalJsonlCursor): number {
  return Math.max(0, cursor.offset - cursor.carry.length);
}

/** Read newly appended complete JSONL object records without failing on partial trailing lines. */
export function readIncrementalJsonlRecords(
  cursor: IncrementalJsonlCursor,
): Record<string, unknown>[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cursor.filePath);
  } catch {
    return [];
  }
  if (!stat.isFile()) return [];
  if (stat.size < cursor.offset) {
    cursor.offset = 0;
    cursor.carry = Buffer.alloc(0);
  }
  const delta = stat.size - cursor.offset;
  if (delta <= 0) return [];

  let fd: number | undefined;
  let bytesRead = 0;
  const buf = Buffer.allocUnsafe(delta);
  try {
    fd = fs.openSync(cursor.filePath, "r");
    while (bytesRead < delta) {
      const n = fs.readSync(fd, buf, bytesRead, delta - bytesRead, cursor.offset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close errors */
      }
    }
  }
  if (bytesRead <= 0) return [];
  cursor.offset += bytesRead;
  const chunk = bytesRead < delta ? buf.subarray(0, bytesRead) : buf;
  const combined = cursor.carry.length ? Buffer.concat([cursor.carry, chunk]) : chunk;
  const end = combined.lastIndexOf(0x0a) + 1;
  cursor.carry = Buffer.from(combined.subarray(end));
  return end ? [...jsonlObjects(combined.toString("utf8", 0, end - 1).split(/\r?\n/))] : [];
}

export interface SubagentProjectionState {
  seenToolUses: Set<string>;
  seenToolResults: Set<string>;
  execution: SubagentExecution;
}

export interface ProjectedRecordBatch {
  events: StreamEvent[];
  executionChanged: boolean;
}

export function createSubagentProjectionState(
  initialExecution?: SubagentExecution,
): SubagentProjectionState {
  return {
    seenToolUses: new Set<string>(),
    seenToolResults: new Set<string>(),
    execution: { ...initialExecution },
  };
}

function mergeProjectionExecution(
  state: SubagentProjectionState,
  next: SubagentExecution,
): boolean {
  const model = next.model ?? state.execution.model;
  const effort = next.effort ?? state.execution.effort;
  const changed = model !== state.execution.model || effort !== state.execution.effort;
  state.execution = { ...(model && { model }), ...(effort && { effort }) };
  return changed;
}

function projectEvent(event?: StreamEvent): ProjectedRecordBatch {
  return { events: event ? [event] : [], executionChanged: false };
}

function projectMessageToolResult(
  message: Record<string, unknown>,
  seen?: Set<string>,
  contentOverride?: unknown,
): StreamEvent | undefined {
  const id = stringValue(message.toolCallId);
  if (!claimToolId(id, seen)) return;
  return projectToolResult(
    message,
    contentOverride === undefined ? message.content : contentOverride,
    id,
  );
}

// Both native session entries and runner message_end frames carry a Pi message.
function projectLivePiMessage(
  raw: unknown,
  state: SubagentProjectionState,
  bridgeOwnedTools?: ReadonlySet<string>,
): ProjectedRecordBatch {
  const message = objectValue(raw);
  if (message?.role === "assistant") {
    const executionChanged = mergeProjectionExecution(state, assistantExecution(message));
    const events = projectAssistantMessage(message, bridgeOwnedTools, true, state.seenToolUses);
    return { events, executionChanged };
  }
  if (message?.role === "toolResult" || message?.role === "tool_result") {
    return projectEvent(projectMessageToolResult(message, state.seenToolResults));
  }
  return projectEvent();
}

/** Project one line from an async runner `events.jsonl` incrementally without duplicates. */
export function projectAsyncEventRecord(
  record: Record<string, unknown>,
  state: SubagentProjectionState,
  bridgeOwnedTools?: ReadonlySet<string>,
): ProjectedRecordBatch {
  const type = stringValue(record.type);
  if (type === "message_end") {
    return projectLivePiMessage(record.message, state, bridgeOwnedTools);
  }
  if (type === "tool_execution_start") {
    const name = stringValue(record.toolName);
    const args = objectValue(record.args);
    const id = stringValue(record.toolCallId);
    if (!name) return projectEvent();
    return projectEvent(projectToolUse(name, args, id, bridgeOwnedTools, state.seenToolUses));
  }
  if (type === "tool_execution_end") {
    const id = stringValue(record.toolCallId);
    if (id && state.seenToolResults.has(id)) return projectEvent();
    const rawContent = objectValue(record.result)?.content ?? record.result;
    if (rawContent === undefined && record.isError !== true) return projectEvent();
    if (id) state.seenToolResults.add(id);
    return projectEvent(projectToolResult(record, rawContent, id || undefined, "runner"));
  }
  return projectEvent();
}

/** Project one line from a foreground `transcriptPath` JSONL incrementally. */
export function projectTranscriptArtifactRecord(
  record: Record<string, unknown>,
  state: SubagentProjectionState,
  bridgeOwnedTools?: ReadonlySet<string>,
): ProjectedRecordBatch {
  return projectTranscriptRecord(record, state, bridgeOwnedTools);
}

function projectTranscriptRecord(
  record: Record<string, unknown>,
  state: SubagentProjectionState,
  bridgeOwnedTools: ReadonlySet<string> | undefined,
  batch?: { warnings: StreamEvent[]; toolCalls: Map<string, StreamEvent> },
): ProjectedRecordBatch {
  const warning = (event: StreamEvent): StreamEvent | undefined => {
    if (!batch) return event;
    batch.warnings.push(event);
  };
  if (record.recordType === "truncated") {
    const content =
      stringValue(record.message) ?? "Child transcript was truncated; later records are missing.";
    return projectEvent(warning(transcriptWarning(content)));
  }
  if (record.recordType === "tool_start") {
    const toolName = stringValue(record.toolName);
    if (toolName === undefined) return projectEvent();
    const id = stringValue(record.toolCallId);
    const event = projectToolUse(
      toolName,
      parseToolArguments(record),
      id,
      bridgeOwnedTools,
      batch ? undefined : state.seenToolUses,
    );
    if (id !== undefined && event) batch?.toolCalls.set(id, event);
    return projectEvent(event);
  }
  if (record.recordType === "tool_end" && batch) {
    const id = stringValue(record.toolCallId);
    const call = id === undefined ? undefined : batch.toolCalls.get(id);
    if (call && record.isError === true) call.isError = true;
    return projectEvent();
  }
  if (record.recordType !== "message") return projectEvent();
  const message = objectValue(record.message);
  if (!message) return projectEvent();
  const role = record.role ?? message.role;
  if (role === "assistant") {
    // Tool calls are projected from tool_start records; projecting the copy
    // embedded in message_end as well would duplicate every call.
    const executionChanged = mergeProjectionExecution(state, assistantExecution(message));
    const events = projectAssistantMessage(message, bridgeOwnedTools, false);
    return { events, executionChanged };
  }
  if (role === "toolResult" || role === "tool_result") {
    const result = projectMessageToolResult(
      message,
      batch ? undefined : state.seenToolResults,
      record.text,
    );
    const projected = projectEvent(result);
    if (record.outputTruncated === true) {
      const notice = warning(
        transcriptWarning("A child tool result was truncated; its output is incomplete."),
      );
      if (notice) projected.events.push(notice);
    }
    return projected;
  }
  return projectEvent();
}

/** Project one entry from a native Pi Session v3 JSONL incrementally. */
export function projectSessionV3Record(
  record: Record<string, unknown>,
  state: SubagentProjectionState,
  bridgeOwnedTools?: ReadonlySet<string>,
): ProjectedRecordBatch {
  if (record.type === "model_change" || record.type === "thinking_level_change") {
    const next = sessionExecutionSetting(record);
    return {
      events: [],
      executionChanged: Object.keys(next).length > 0 && mergeProjectionExecution(state, next),
    };
  }
  if (record.type !== "message") return projectEvent();
  return projectLivePiMessage(record.message, state, bridgeOwnedTools);
}

export function resolveWorkflowStepIndex(
  row: Record<string, unknown>,
  childCount: number,
  fallbackIndex?: number,
): number | undefined {
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value < childCount;
  if (valid(row.stepIndex)) return row.stepIndex;
  const key = stringValue(row.childId) ?? stringValue(row.workflowKey);
  if (key) {
    const m = /^(?:task|step)-(\d+)$/.exec(key);
    if (m && valid(Number(m[1]) - 1)) return Number(m[1]) - 1;
  }
  return valid(fallbackIndex) ? fallbackIndex : undefined;
}

export function isSafeChildRunId(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." && !/[/\\]/.test(value);
}

export type StopTarget =
  | { scope: "run"; run: ActiveAsyncRunRecord }
  | { scope: "child"; run: ActiveAsyncRunRecord; child: ActiveAsyncChildRecord };

export function resolveStopTarget(
  activeRuns: readonly ActiveAsyncRunRecord[],
  requestedId: string,
): StopTarget | undefined {
  const runMatches = activeRuns.filter((run) => run.runId === requestedId);
  if (runMatches.length === 1) return { scope: "run", run: runMatches[0] };
  if (runMatches.length > 1) return;

  const childMatches = activeRuns.flatMap((run) =>
    run.children.flatMap((child) =>
      child.taskId === requestedId || child.canonicalChildId === requestedId
        ? [{ run, child }]
        : [],
    ),
  );
  if (childMatches.length !== 1) return;
  const [{ run, child }] = childMatches;
  return run.mode === "single" ? { scope: "run", run } : { scope: "child", run, child };
}

export interface FallbackAsyncStopOptions {
  piSubagentsRoot: string;
  ownsSession: (sessionId: string | undefined) => boolean;
  requestAsyncStopImpl?: (
    asyncDir: string,
    payload: { source: string; targetIndex?: number; childId?: string },
  ) => string | Promise<string>;
}

export type FallbackAsyncStopResult =
  { ok: true; requestPath: string } | { ok: false; error: string };

function stopInboxClosed(asyncDir: string): boolean {
  return fs.existsSync(path.join(asyncDir, "control", "stop-inbox-closed.json"));
}

function readStopStatus(asyncDir: string): Record<string, unknown> | undefined {
  try {
    return objectValue(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")));
  } catch {
    return undefined;
  }
}

function isStoppableRunState(state: unknown): boolean {
  return state === "running" || state === "queued";
}

/** Validate on-disk ownership and exact target scope before writing a stop request. */
export async function executeFallbackAsyncStop(
  target: StopTarget,
  opts: FallbackAsyncStopOptions,
): Promise<FallbackAsyncStopResult> {
  const unavailable: FallbackAsyncStopResult = {
    ok: false,
    error:
      target.scope === "child"
        ? "child_stop_unavailable_bridge_disconnected"
        : "run_stop_unavailable_bridge_disconnected",
  };
  const { asyncDir } = target.run;
  const status = readStopStatus(asyncDir);
  if (!status) return unavailable;

  const workflow = status.mode === "workflow";
  if (
    status.runId !== target.run.runId ||
    !opts.ownsSession(stringValue(status.sessionId)) ||
    !isStoppableRunState(status.state) ||
    (workflow && target.scope !== "child") ||
    (!workflow && stopInboxClosed(asyncDir))
  ) {
    return unavailable;
  }

  let stopDir = asyncDir;
  let childTarget: { targetIndex: number; childId: string } | undefined;
  if (target.scope === "child") {
    const targetIndex = target.child.stepIndex;
    if (!Number.isInteger(targetIndex) || targetIndex < 0) return unavailable;
    const steps = Array.isArray(status.steps) ? status.steps : [];
    const matches = steps.flatMap((rawStep, index) => {
      const step = objectValue(rawStep);
      return step && childIdentityCandidates(step, index).includes(target.child.canonicalChildId)
        ? [{ step, index }]
        : [];
    });
    if (
      matches.length !== 1 ||
      matches[0].index !== targetIndex ||
      (matches[0].step.status !== "pending" && matches[0].step.status !== "running")
    ) {
      return unavailable;
    }
    if (workflow) {
      // Async workflow controllers live in-process in Pi, while each async child
      // step runs in its own sibling detached runner directory with a control inbox.
      const childRunId = stringValue(matches[0].step.runId);
      if (!childRunId || !isSafeChildRunId(childRunId)) return unavailable;
      const childAsyncDir = path.join(path.dirname(asyncDir), childRunId);
      const childStatus = readStopStatus(childAsyncDir);
      if (
        !childStatus ||
        childStatus.runId !== childRunId ||
        (childStatus.parentWorkflowRunId !== undefined &&
          childStatus.parentWorkflowRunId !== status.runId) ||
        !opts.ownsSession(stringValue(childStatus.sessionId)) ||
        childStatus.mode === "workflow" ||
        !isStoppableRunState(childStatus.state) ||
        stopInboxClosed(childAsyncDir)
      ) {
        return unavailable;
      }
      stopDir = childAsyncDir;
    } else {
      childTarget = { targetIndex, childId: target.child.canonicalChildId };
    }
  }

  try {
    const requestAsyncStop =
      opts.requestAsyncStopImpl ??
      (
        (await import(
          pathToFileURL(path.join(opts.piSubagentsRoot, "bundle/control-channel.js")).href
        )) as {
          requestAsyncStop: NonNullable<FallbackAsyncStopOptions["requestAsyncStopImpl"]>;
        }
      ).requestAsyncStop;
    const requestPath = await requestAsyncStop(stopDir, {
      ...childTarget,
      source: "panel-host-fallback",
    });
    return { ok: true, requestPath };
  } catch (error) {
    if (target.scope === "child") return unavailable;
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
