import { createHash } from "node:crypto";
import { join } from "node:path";
import type * as SC from "../../../shared/session-context";
import { codexContextWindow, codexModelId } from "../config/presets";
import type { SessionState } from "../session/types";
import { isTokenCount } from "../session/usage-observation";
import { codexRolloutBinding, hostPaths, isCodexThreadUuid } from "../storage/host-paths";
import { lookupCodexRollout } from "./codex-native";
import {
  CONTROL_CHAR,
  MAX_PARAM_LENGTH,
  type ContextItemQuery,
  type ContextQuery,
} from "./context-request";
import * as shared from "./context-shared";
import { readOnlyUsageSnapshot } from "./ledger";

type Step = SC.SessionContextStep;
type Category = SC.ContextCategoryId;
type Rec = shared.JsonRecord;
const {
  isRecord: record,
  parseTimestampMs,
  stringOrEmpty: str,
  summarizeOneLine: oneLine,
} = shared;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const categories = Object.keys(shared.PI_CATEGORY_NAMES) as Category[];

function usage(raw: unknown) {
  if (!record(raw)) return;
  const {
    input_tokens: promptTokens,
    cached_input_tokens: cacheReadTokens,
    cache_write_input_tokens: cacheWriteTokens,
    output_tokens: outputTokens,
  } = raw;
  if (
    !isTokenCount(promptTokens) ||
    !isTokenCount(cacheReadTokens) ||
    !isTokenCount(cacheWriteTokens) ||
    !isTokenCount(outputTokens) ||
    promptTokens + outputTokens === 0 ||
    cacheReadTokens + cacheWriteTokens > promptTokens
  )
    return;
  return {
    promptTokens,
    inputTokens: promptTokens - cacheReadTokens - cacheWriteTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
  };
}

function inference(
  steps: Step[],
  entryId: string,
  model: string | null,
  timestamp: number | null,
  counts: NonNullable<ReturnType<typeof usage>>,
): Step {
  const prev = steps.at(-1);
  return {
    step: steps.length + 1,
    turn: null,
    entryId,
    model,
    timestamp,
    ...counts,
    deltaTokens: prev?.promptTokens == null ? null : counts.promptTokens - prev.promptTokens,
    durationMs: null,
    ttftMs: null,
    decodeMs: null,
    toolMs: null,
    event: prev?.model && model && model !== prev.model ? "model" : null,
    categories: [],
    unestimatedTokens: counts.promptTokens,
    userSummary: "",
    replySummary: "",
    toolName: null,
    toolSummary: "",
  };
}

function summarize(steps: Step[], compactionCount = 0) {
  const s = shared.emptySummary();
  s.compactionCount = compactionCount;
  for (const step of steps) {
    s.totalSteps++;
    s.totalTurns = Math.max(s.totalTurns, step.turn ?? 0);
    s.cumulativeInput += step.inputTokens ?? 0;
    s.cumulativeCacheRead += step.cacheReadTokens ?? 0;
    s.cumulativeCacheWrite += step.cacheWriteTokens ?? 0;
    s.cumulativeOutput += step.outputTokens ?? 0;
    s.livePromptTokens = step.promptTokens;
    s.peakPromptTokens = Math.max(s.peakPromptTokens ?? 0, step.promptTokens ?? 0);
    const previous = steps[step.step - 2]?.model;
    if (previous && step.model && previous !== step.model) s.modelSwitchCount++;
    s.hasRecordedSystem ||= step.categories.some((c) => c.id === "system");
  }
  const prompt = s.cumulativeInput + s.cumulativeCacheRead + s.cumulativeCacheWrite;
  s.cumulativeTotal = prompt + s.cumulativeOutput;
  s.cacheHitRate = prompt ? s.cumulativeCacheRead / prompt : null;
  return s;
}

// Keep only the requested body. Previews and indices also need an upper bound
// for files containing millions of tiny records within the byte budget.
const MAX_ITEMS = 10_000;
const MAX_CALL_INPUT = 4096;
const MAX_LOCAL_KEY_LEN = 1024;
const MAX_STEPS = 50_000;
// Keep normal call_id/turn_id unhashed as raw Map keys while bounding memory on oversized IDs.
const localKey = (raw: string) =>
  raw.length <= MAX_LOCAL_KEY_LEN && !raw.startsWith("h:") ? raw : `h:${digest(raw)}`;
const sanitized = (text: string) =>
  text.replace(/data:image\/[^,\s]+;base64,[\w+/=-]+/gi, "[image]");
function blocks(value: unknown) {
  if (!Array.isArray(value)) return { text: sanitized(str(value)), images: 0 };
  let images = 0;
  const parts: string[] = [];
  for (const block of value) {
    if (!record(block)) continue;
    switch (block.type) {
      case "input_text":
      case "output_text":
      case "summary_text":
      case "text":
        parts.push(str(block.text));
        break;
      case "input_image":
      case "output_image":
      case "image":
        images++;
        parts.push("[image]");
        break;
    }
  }
  return { text: sanitized(parts.join("\n")), images };
}

const toolTypes = new Set([
  "CommandExecution",
  "DynamicToolCall",
  "FileChange",
  "ImageView",
  "CollabAgentToolCall",
  "McpToolCall",
  "WebSearch",
  "ImageGeneration",
  "Sleep",
]);

class Timing {
  private readonly tools = new Map<string, { interval: shared.TimeInterval; turnId: string }>();
  private readonly compactions = new Map<
    string,
    { interval: shared.TimeInterval; turnId: string }
  >();
  private readonly turnStarts = new Map<string, number>();
  private readonly completedTurns = new Map<string, number>();

  turnStarted(p: Rec, timestamp: number | null) {
    const turnId = str(p.turn_id);
    if (turnId && timestamp !== null && !this.turnStarts.has(turnId)) {
      this.turnStarts.set(turnId, timestamp);
    }
  }

  turnEnded(p: Rec, timestamp: number | null) {
    const turnId = str(p.turn_id);
    if (!turnId || this.completedTurns.has(turnId)) return;
    const nativeDuration =
      typeof p.duration_ms === "number" && Number.isSafeInteger(p.duration_ms) && p.duration_ms >= 0
        ? p.duration_ms
        : null;
    const start = this.turnStarts.get(turnId);
    const spanDuration =
      start !== undefined && timestamp !== null && timestamp >= start ? timestamp - start : null;
    const duration = nativeDuration ?? spanDuration;
    if (duration !== null) this.completedTurns.set(turnId, duration);
  }

  completed(p: Rec) {
    const { item, started_at_ms: start, completed_at_ms: end } = p;
    if (
      !record(item) ||
      !str(item.id) ||
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      end < start
    )
      return;
    const runs =
      item.type === "ContextCompaction"
        ? this.compactions
        : toolTypes.has(str(item.type))
          ? this.tools
          : null;
    const id = str(item.id);
    if (runs && !runs.has(id)) runs.set(id, { interval: [start, end], turnId: str(p.turn_id) });
  }

  summary(): SC.SessionContextTiming {
    const compEntries = [...this.compactions.values()];
    const toolEntries = [...this.tools.values()];
    const compInts = compEntries.map((entry) => entry.interval);
    const toolInts = toolEntries.map((entry) => entry.interval);
    // Single-point attribution priority: Compaction > Tool runs > Model & other.
    const compactionMs = shared.unionIntervalMs(compInts);
    const compAndToolMs = shared.unionIntervalMs([...compInts, ...toolInts]);
    const toolOnlyMs = compAndToolMs - compactionMs;

    let turnElapsedMs = 0;
    let hasTurnElapsed = false;
    for (const duration of this.completedTurns.values()) {
      turnElapsedMs += duration;
      hasTurnElapsed = true;
    }
    // Bound any still-open turn that already produced completed items so those items
    // are attributed to the open turn instead of subtracted from earlier completed turns.
    const openTurnMaxEnd = new Map<string, number>();
    for (const entry of [...compEntries, ...toolEntries]) {
      if (!entry.turnId || this.completedTurns.has(entry.turnId)) continue;
      const prev = openTurnMaxEnd.get(entry.turnId) ?? -Infinity;
      if (entry.interval[1] > prev) openTurnMaxEnd.set(entry.turnId, entry.interval[1]);
    }
    for (const [turnId, maxEnd] of openTurnMaxEnd) {
      const start = this.turnStarts.get(turnId);
      if (start !== undefined && maxEnd >= start) {
        turnElapsedMs += maxEnd - start;
        hasTurnElapsed = true;
      }
    }

    if (!hasTurnElapsed && !toolInts.length && !compInts.length) return shared.emptyTiming();
    if (!hasTurnElapsed) {
      return {
        ...shared.emptyTiming(),
        available: true,
        mode: "2-part",
        basis: "partial",
        totalActiveMs: compAndToolMs,
        toolMs: toolOnlyMs,
        toolRuns: toolInts.length,
        compactionMs: compInts.length ? compactionMs : null,
        compactionRuns: compInts.length,
      };
    }

    const totalElapsedMs = Math.max(turnElapsedMs, compAndToolMs);
    return {
      ...shared.emptyTiming(),
      available: true,
      mode: "2-part",
      basis: "elapsed",
      totalActiveMs: totalElapsedMs,
      decodeMs: totalElapsedMs - compAndToolMs,
      decodeCalls: 0,
      toolMs: toolOnlyMs,
      toolRuns: toolInts.length,
      compactionMs: compInts.length ? compactionMs : null,
      compactionRuns: compInts.length,
    };
  }
}

interface ToolCall {
  name: string;
  step: number;
  summary: string;
  input: string;
  clipped: boolean;
}

function withInput(output: string, input?: string) {
  return input ? `Input:\n${input}\n\nOutput:\n${output}` : output;
}

class Prompt {
  epoch = 0;
  private readonly stepEpochs: number[] = [];
  private readonly itemEpochs = new Map<string, number>();
  private readonly totals = { system: 0, schema: 0, user: 0, assistant: 0, tool: 0 };
  private readonly items: SC.SessionContextBrowserItem[] = [];
  private readonly schemas = new Set<string>();
  private readonly calls = new Map<string, ToolCall>();
  private readonly pending: SC.SessionContextBrowserItem[] = [];
  private next = 1;
  private userSummary = "";
  private replySummary = "";
  private toolName: string | null = null;
  private toolSummary = "";
  private timestamp: number | null = null;
  body?: SC.SessionContextItemBody;
  partial = false;
  constructor(private readonly wanted?: string) {}

  private add(
    category: Category,
    tag: string,
    value: string | (ReturnType<typeof blocks> & { call?: ToolCall }),
    step: number,
    label?: string,
    id = "item:" + this.items.length,
  ) {
    const { text, images, call } =
      typeof value === "string" ? { text: sanitized(value), images: 0, call: undefined } : value;
    const input = call?.input;
    if (!text) return;
    if (this.items.length >= MAX_ITEMS) {
      this.partial = true;
      return;
    }
    // The input already counts toward the assistant call. Repeat it only for display.
    const estimatedTokens =
      Math.ceil((text.length - images * "[image]".length) / 4) +
      images * shared.IMAGE_TOKEN_ESTIMATE;
    const content = withInput(text, input);
    const previewInput = input && oneLine(input, shared.MAX_PREVIEW_CHARS / 2);
    const preview = shared.buildPreview(
      input === previewInput ? content : withInput(text, previewInput),
    );
    const title = label || oneLine(text, 80);
    const meta = {
      category,
      step,
      estimatedTokens,
      lineCount: shared.countLines(content),
      ...(category === "schema"
        ? { previewKind: "code" as const, language: "json" }
        : shared.detectPreviewKind(content)),
    };
    const item = {
      ...meta,
      id,
      label: title,
      tag,
      timestamp: this.timestamp,
      ok: null,
      durationMs: null,
      preview: preview.preview,
      hasMoreBody: preview.hasMoreBody || input !== previewInput,
    };
    this.items.push(item);
    this.itemEpochs.set(id, this.epoch);
    if (step === this.next) this.totals[category] += estimatedTokens;
    else this.pending.push(item);
    if (id === this.wanted)
      this.body = {
        ...meta,
        itemId: id,
        title,
        source: "codex-rollout",
        preview: preview.preview,
        ...shared.capRawBody(content),
        ...(call?.clipped && { truncated: true }),
      };
  }

  private tools(value: unknown) {
    if (!Array.isArray(value)) return;
    for (const group of value) {
      if (!record(group)) continue;
      for (const tool of Array.isArray(group.tools) ? group.tools : [group]) {
        if (!record(tool)) continue;
        const name = str(tool.name),
          id = this.epoch ? `epoch:${this.epoch}:schema:${name}` : "schema:" + name;
        if (!name || sanitized(name) !== name || this.schemas.has(name)) continue;
        if (
          id.length > MAX_PARAM_LENGTH ||
          CONTROL_CHAR.test(id) ||
          this.items.length >= MAX_ITEMS
        ) {
          this.partial = true;
          continue;
        }
        this.schemas.add(name);
        const { type, description, inputSchema, outputSchema, format, deferLoading } = tool;
        const definition = {
          type,
          name,
          description,
          inputSchema,
          outputSchema,
          format,
          deferLoading,
        };
        this.add("schema", "schema", JSON.stringify(definition, null, 2), this.next, name, id);
      }
    }
  }

  header(p: Rec, timestamp: number | null) {
    this.timestamp = timestamp;
    if (record(p.base_instructions))
      this.add(
        "system",
        "system",
        str(p.base_instructions.text),
        1,
        "Base instructions",
        "system:base",
      );
    this.tools(p.dynamic_tools);
  }

  compact(history: unknown[], message: string, timestamp: number | null) {
    this.epoch++;
    for (const category of categories) this.totals[category] = 0;
    const base = this.items[0];
    if (base?.id === "system:base") this.totals.system = base.estimatedTokens;
    this.pending.length = 0;
    this.calls.clear();
    this.schemas.clear();
    this.userSummary = this.replySummary = this.toolSummary = "";
    this.toolName = null;
    this.timestamp = timestamp;
    for (const entry of history) if (record(entry)) this.response(entry, timestamp, true);
    if (message) this.add("assistant", "compaction", message, this.next);
  }

  // response_item is canonical. event_msg.item_completed mirrors those items.
  response(p: Rec, timestamp: number | null, replay = false) {
    // Replacement history is already input, including any prior outputs.
    const outputStep = replay ? this.next : this.next + 1;
    this.timestamp = timestamp;
    if (this.items.length >= MAX_ITEMS) {
      this.partial = true;
      return;
    }
    switch (p.type) {
      case "additional_tools":
        this.tools(p.tools);
        break;
      case "agent_message":
        this.add("assistant", "reply", blocks(p.content), this.next);
        break;
      case "message": {
        const message = blocks(p.content);
        if (p.role === "developer") this.add("system", "developer", message, this.next);
        if (p.role === "user") {
          this.userSummary = oneLine(message.text);
          this.add("user", "user", message, this.next);
        }
        if (p.role === "assistant") {
          if (!replay) this.replySummary = oneLine(message.text);
          this.add("assistant", "reply", message, outputStep);
        }
        break;
      }
      case "reasoning":
        this.add("assistant", "thinking", blocks(p.summary), outputStep);
        break;
      case "function_call":
      case "custom_tool_call": {
        const name = sanitized(str(p.name)).slice(0, 128) || "tool";
        const input = sanitized(str(p.arguments ?? p.input));
        const tag = shared.shortToolTag(name);
        const summary = shared.formatToolLabel(tag, name, input, "No input");
        const callId = str(p.call_id);
        if (callId)
          this.calls.set(localKey(callId), {
            name,
            step: this.next,
            summary,
            clipped: input.length > MAX_CALL_INPUT,
            input:
              input.length > MAX_CALL_INPUT
                ? input.slice(0, MAX_CALL_INPUT - 1) + "…"
                : input.trimEnd(),
          });
        if (!replay) {
          this.toolName = name;
          this.toolSummary = summary;
        }
        this.add("assistant", tag, name + " " + input, outputStep, summary);
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        const callId = str(p.call_id);
        const key = callId ? localKey(callId) : "";
        const call = key ? this.calls.get(key) : undefined;
        if (call) this.calls.delete(key);
        this.add(
          "tool",
          shared.shortToolTag(call?.name ?? "tool"),
          { ...blocks(p.output), call },
          replay ? this.next : Math.max(this.next, (call?.step ?? 0) + 1),
          call?.summary,
        );
        break;
      }
    }
  }

  snapshot(step: Step) {
    if (this.epoch > (this.stepEpochs.at(-1) ?? 0)) step.event = "compact";
    this.stepEpochs.push(this.epoch);
    Object.assign(
      step,
      shared.capCategoriesToPrompt(
        categories.map((id) => ({ id, tokens: this.totals[id] })),
        step.promptTokens,
      ),
      {
        userSummary: this.userSummary,
        replySummary: this.replySummary,
        toolName: this.toolName,
        toolSummary: this.toolSummary,
      },
    );
    // Outputs often precede their usage record. They first contribute to the next request.
    for (const item of this.pending) this.totals[item.category] += item.estimatedTokens;
    this.pending.length = 0;
    this.next++;
    this.replySummary = this.toolSummary = "";
    this.toolName = null;
  }

  visible(id: string, added: number, step: number) {
    return (
      added <= step &&
      (id === "system:base" || this.itemEpochs.get(id) === this.stepEpochs[step - 1])
    );
  }

  browser(step: Step, total: number): SC.SessionContextBrowser {
    const groups = categories.map((id) => {
      const items = this.items.filter(
        (item) => item.category === id && this.visible(item.id, item.step, step.step),
      );
      return {
        id,
        name: shared.PI_CATEGORY_NAMES[id],
        items: id === "tool" ? shared.stripOlderToolPreviews(items) : items,
        recorded: items.length > 0,
        estimatedTokens: step.categories.find((c) => c.id === id)?.tokens ?? 0,
      };
    });
    return {
      step: step.step,
      isLive: step.step === total,
      measuredPromptTokens: step.promptTokens,
      estimatedTotalTokens: groups.reduce((n, g) => n + g.estimatedTokens, 0),
      unestimatedTokens: step.unestimatedTokens,
      categories: groups,
    };
  }
}

function readRollout(session: SessionState, budget: shared.ByteBudget, itemId?: string) {
  const { sessionId: thread, codexRollout } = session;
  if (!isCodexThreadUuid(thread)) return;
  const root = hostPaths().codex;
  const steps: Step[] = [];
  const seen = new Set<string>(),
    turns = new Map<string, number>();
  const prompt = new Prompt(itemId);
  const timing = new Timing();
  let awaitingCompactionNotice = false;
  let key = "",
    channel: string | null = null,
    window: number | null = null;
  let partial = false,
    uncertain = false;
  let checkpoint: ReturnType<typeof usage>;
  try {
    const file = codexRollout ?? lookupCodexRollout(root, thread);
    if (!file || codexRolloutBinding(thread, file) !== file) return;
    let turnContext: { turn: string; model: string } | null = null;
    const scan = shared.scanCompleteLines(
      join(root, file),
      root,
      (line) => {
        let row: unknown;
        try {
          row = JSON.parse(line) as unknown;
        } catch {
          partial = true;
          return false;
        }
        if (!record(row) || !record(row.payload)) {
          partial = true;
          return false;
        }
        const p = row.payload;
        const timestamp = parseTimestampMs(row.timestamp);
        if (!key) {
          if (row.type !== "session_meta" || p.id !== thread) return false;
          key = digest(file + "\n" + line);
          channel = str(p.model_provider) || null;
          prompt.header(p, timestamp);
          return;
        }
        const foreign = p.thread_id != null && p.thread_id !== thread;
        const boundary = row.type === "compacted";
        const notice = row.type === "event_msg" && p.type === "context_compacted";
        if (row.type === "event_msg" && (p.type === "task_started" || p.type === "task_complete"))
          awaitingCompactionNotice = false;
        if (notice && awaitingCompactionNotice && !foreign) {
          awaitingCompactionNotice = false;
          return;
        }
        // Only a verified replacement history can restart prompt reconstruction.
        if (
          foreign ||
          row.type === "session_meta" ||
          boundary ||
          notice ||
          p.type === "thread_rolled_back" ||
          (row.type === "token_usage_record" && p.thread_id !== thread)
        ) {
          checkpoint = undefined;
          window = null;
          turnContext = null;
          if (
            boundary &&
            !foreign &&
            !uncertain &&
            Array.isArray(p.replacement_history) &&
            p.replacement_history.length
          ) {
            prompt.compact(p.replacement_history, str(p.message), timestamp);
            awaitingCompactionNotice = true;
          } else uncertain = partial = true;
        } else if (row.type === "event_msg" && p.type === "task_started" && !uncertain) {
          timing.turnStarted(p, timestamp);
        } else if (
          row.type === "event_msg" &&
          (p.type === "task_complete" || p.type === "turn_aborted") &&
          !uncertain
        ) {
          timing.turnEnded(p, timestamp);
        } else if (row.type === "event_msg" && p.type === "item_completed" && !uncertain) {
          timing.completed(p);
        } else if (row.type === "turn_context" && !uncertain) {
          const model = str(p.model);
          turnContext = model ? { turn: str(p.turn_id), model } : null;
        } else if (row.type === "response_item" && !uncertain) {
          prompt.response(p, timestamp);
        } else if (row.type === "event_msg" && p.type === "token_count" && record(p.info)) {
          if (uncertain || !checkpoint) return;
          const last = usage(p.info.last_token_usage);
          if (
            !last ||
            last.promptTokens !== checkpoint.promptTokens ||
            last.outputTokens !== checkpoint.outputTokens ||
            last.cacheReadTokens !== checkpoint.cacheReadTokens ||
            last.cacheWriteTokens !== checkpoint.cacheWriteTokens
          ) {
            partial = true;
            return;
          }
          if (isTokenCount(p.info.model_context_window) && p.info.model_context_window > 0)
            window = p.info.model_context_window;
        } else if (row.type === "token_usage_record") {
          awaitingCompactionNotice = false;
          const counts = usage(p.usage);
          if (!counts || !str(p.response_id) || !str(p.turn_id)) {
            partial = true;
            return false;
          }
          const id = digest(str(p.response_id));
          if (seen.has(id)) return;
          if (steps.length >= MAX_STEPS) {
            partial = true;
            return false;
          }
          seen.add(id);
          checkpoint = counts;
          const turnId = str(p.turn_id);
          const turn = localKey(turnId);
          if (!turns.has(turn)) turns.set(turn, turns.size + 1);
          // Older rollouts record the model only on turn_context, sometimes without a turn ID.
          if (turnContext && !turnContext.turn) turnContext.turn = turnId;
          const model = str(p.model) || (turnContext?.turn === turnId ? turnContext.model : null);
          const step = inference(steps, id, model, timestamp, counts);
          if (steps.at(-1)?.model !== step.model) window = null;
          step.turn = turns.get(turn)!;
          if (!uncertain) prompt.snapshot(step);
          steps.push(step);
        }
      },
      { budget },
    );
    if (!key || !steps.length) return;
    return {
      steps,
      key,
      channel,
      window,
      compactionCount: prompt.epoch,
      timing: timing.summary(),
      prompt: uncertain ? null : prompt,
      partial:
        partial ||
        prompt.partial ||
        scan.partial ||
        scan.oversized ||
        scan.incomplete ||
        scan.budgetExceeded,
    };
  } catch {
    return;
  }
}

function ledger(base: string, workspace: string, thread: string) {
  return readOnlyUsageSnapshot(base, (db) => {
    const steps: Step[] = [];
    let channel: string | null = null;
    const rows = db
      .prepare(
        `SELECT id, timestamp, model, channel, input, cache_read, cache_write, output
      FROM observations WHERE source='codex' AND session=? AND unit='inference'
      AND (workspace_id=? OR (workspace_id IS NULL AND EXISTS
        (SELECT 1 FROM usage_workspace WHERE source='codex' AND session=? AND workspace=?)
        AND NOT EXISTS (SELECT 1 FROM usage_workspace WHERE source='codex' AND session=? AND workspace<>?)))
      ORDER BY timestamp,rowid`,
      )
      .iterate(thread, workspace, thread, workspace, thread, workspace);
    for (const row of rows) {
      if (steps.length >= MAX_STEPS) return { steps, channel, partial: true };
      const inputTokens = Number(row.input),
        cacheReadTokens = Number(row.cache_read),
        cacheWriteTokens = Number(row.cache_write);
      const counts = {
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens: Number(row.output),
        promptTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
      };
      channel = str(row.channel) || null;
      steps.push(
        inference(
          steps,
          digest(str(row.id)),
          str(row.model) || null,
          row.timestamp === null ? null : Number(row.timestamp),
          counts,
        ),
      );
    }
    return { steps, channel, partial: false };
  });
}

function boundTo(session: SessionState, workspace: string) {
  return session.config.workspaceId == null || session.config.workspaceId === workspace;
}

export function readCodexContext(
  base: string,
  q: ContextQuery,
  session: SessionState,
  model: string | null,
  liveWindow: number | null,
  budget: shared.ByteBudget,
): Partial<SC.SessionContextResponse> {
  const missing = {
    sourceKind: "codex" as const,
    statusReason: "No verified Codex usage available.",
  };
  const thread = session.sessionId;
  if (!thread || !boundTo(session, q.workspaceId)) return missing;
  const rollout = readRollout(session, budget);
  const snapshot = rollout ? null : ledger(base, q.workspaceId, thread);
  const data = rollout ?? (snapshot?.status === "ok" ? snapshot.value : null);
  if (!data?.steps.length)
    return { ...missing, partial: budget.exceeded || snapshot?.status === "failed" };
  const { steps, channel, partial } = data;
  const target = steps[(q.step ?? steps.length) - 1];
  if (q.step !== undefined && !target) throw new RangeError("Step out of range");
  const latest = steps.at(-1)?.model ?? model;
  const sameModel = latest && model && codexModelId(model) === codexModelId(latest);
  const configured = sameModel ? (liveWindow ?? codexContextWindow(model)) : null;
  const logicalSessionKey = digest(thread);
  return {
    sourceKind: rollout ? "codex" : "codex-usage-fallback",
    status: rollout ? "ok" : "fallback",
    ...(rollout &&
      !rollout.prompt && { statusReason: "Prompt history cannot be verified for this thread." }),
    sessionKey: rollout?.key ?? logicalSessionKey,
    logicalSessionKey,
    partial,
    model: latest,
    channel: shared.resolveDisplayChannel(
      steps.at(-1)?.model ? null : model,
      steps.at(-1)?.model ?? null,
      channel,
    ),
    contextWindow: shared.inferContextWindow(latest, rollout?.window ?? configured),
    summary: summarize(steps, rollout?.compactionCount),
    timing: rollout?.timing ?? shared.emptyTiming(),
    timeline: q.browserOnly
      ? { ...shared.emptyTimeline(), totalSteps: steps.length }
      : shared.sliceTimelineSteps(steps, q.beforeStep, q.limit),
    browser:
      target && (q.browserOnly || q.beforeStep === undefined || q.step !== undefined)
        ? (rollout?.prompt?.browser(target, steps.length) ?? null)
        : null,
  };
}

export function readCodexContextItem(
  q: ContextItemQuery,
  session: SessionState,
  budget: shared.ByteBudget,
): SC.SessionContextItemBody | null {
  if (!boundTo(session, q.workspaceId)) return null;
  const result = readRollout(session, budget, q.itemId);
  if (!result) return null;
  const step = q.step ?? result.steps.length;
  if (step > result.steps.length) throw new RangeError("Step out of range");
  const body = result.prompt?.body;
  return body && result.prompt?.visible(body.itemId, body.step, step)
    ? { ...body, sessionKey: result.key }
    : null;
}
