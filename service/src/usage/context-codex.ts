import { createHash } from "node:crypto";
import { join } from "node:path";
import type * as SC from "../../../shared/session-context";
import { codexContextWindow, codexModelId } from "../config/presets";
import type { SessionState } from "../session/types";
import { isTokenCount } from "../session/usage-observation";
import { codexRolloutBinding, hostPaths } from "../storage/host-paths";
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
type Rec = Record<string, unknown>;
const record = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const categories = Object.keys(shared.PI_CATEGORY_NAMES) as Category[];
const oneLine = shared.summarizeOneLine;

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

function summarize(steps: Step[]) {
  const s = shared.emptySummary();
  for (const step of steps) {
    s.totalSteps++;
    s.totalTurns = Math.max(s.totalTurns, step.turn ?? 0);
    s.cumulativeInput += step.inputTokens ?? 0;
    s.cumulativeCacheRead += step.cacheReadTokens ?? 0;
    s.cumulativeCacheWrite += step.cacheWriteTokens ?? 0;
    s.cumulativeOutput += step.outputTokens ?? 0;
    s.livePromptTokens = step.promptTokens;
    s.peakPromptTokens = Math.max(s.peakPromptTokens ?? 0, step.promptTokens ?? 0);
    if (step.event === "model") s.modelSwitchCount++;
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
const MAX_STEPS = 50_000;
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

class Prompt {
  private readonly totals = { system: 0, schema: 0, user: 0, assistant: 0, tool: 0 };
  private readonly items: SC.SessionContextBrowserItem[] = [];
  private readonly schemas = new Set<string>();
  private readonly calls = new Map<string, { name: string; step: number }>();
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
    value: string | ReturnType<typeof blocks>,
    step: number,
    label?: string,
    id = "item:" + this.items.length,
  ) {
    const { text: content, images } =
      typeof value === "string" ? { text: sanitized(value), images: 0 } : value;
    if (!content) return;
    if (this.items.length >= MAX_ITEMS) {
      this.partial = true;
      return;
    }
    const estimatedTokens =
      Math.ceil((content.length - images * "[image]".length) / 4) +
      images * shared.IMAGE_TOKEN_ESTIMATE;
    const title = label || oneLine(content, 80);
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
      ...shared.buildPreview(content),
    };
    this.items.push(item);
    if (step === this.next) this.totals[category] += estimatedTokens;
    else this.pending.push(item);
    if (id === this.wanted)
      this.body = {
        ...meta,
        itemId: id,
        title,
        source: "codex-rollout",
        ...shared.capRawBody(content),
      };
  }

  private tools(value: unknown) {
    if (!Array.isArray(value)) return;
    for (const group of value) {
      if (!record(group)) continue;
      for (const tool of Array.isArray(group.tools) ? group.tools : [group]) {
        if (!record(tool)) continue;
        const name = str(tool.name),
          id = "schema:" + name;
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

  // response_item is canonical. event_msg.item_completed mirrors those items.
  response(p: Rec, timestamp: number | null) {
    this.timestamp = timestamp;
    if (this.items.length >= MAX_ITEMS) {
      this.partial = true;
      return;
    }
    switch (p.type) {
      case "additional_tools":
        this.tools(p.tools);
        break;
      case "message": {
        const message = blocks(p.content);
        if (p.role === "developer") this.add("system", "developer", message, this.next);
        if (p.role === "user") {
          this.userSummary = oneLine(message.text);
          this.add("user", "user", message, this.next);
        }
        if (p.role === "assistant") {
          this.replySummary = oneLine(message.text);
          this.add("assistant", "reply", message, this.next + 1);
        }
        break;
      }
      case "reasoning":
        this.add("assistant", "thinking", blocks(p.summary), this.next + 1);
        break;
      case "function_call":
      case "custom_tool_call": {
        const name = sanitized(str(p.name)).slice(0, 128) || "tool";
        const text = sanitized(name + " " + str(p.arguments ?? p.input));
        if (str(p.call_id)) this.calls.set(digest(str(p.call_id)), { name, step: this.next });
        this.toolName = name;
        this.toolSummary = oneLine(text);
        this.add("assistant", shared.shortToolTag(name), text, this.next + 1);
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        const call = this.calls.get(digest(str(p.call_id)));
        this.add(
          "tool",
          shared.shortToolTag(call?.name ?? "tool"),
          blocks(p.output),
          Math.max(this.next, (call?.step ?? 0) + 1),
          call?.name,
        );
        break;
      }
    }
  }

  snapshot(step: Step) {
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

  browser(step: Step, total: number): SC.SessionContextBrowser {
    const groups = categories.map((id) => {
      const items = this.items.filter((item) => item.category === id && item.step <= step.step);
      return {
        id,
        name: shared.PI_CATEGORY_NAMES[id],
        items,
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
  const { sessionId: thread, codexRollout: file } = session;
  if (!thread || !file || codexRolloutBinding(thread, file) !== file) return;
  const root = hostPaths().codex;
  const steps: Step[] = [];
  const seen = new Set<string>(),
    turns = new Map<string, number>();
  const prompt = new Prompt(itemId);
  let key = "",
    channel: string | null = null,
    window: number | null = null;
  let partial = false,
    uncertain = false;
  let checkpoint: ReturnType<typeof usage>;
  try {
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
        const time = Date.parse(str(row.timestamp));
        const timestamp = Number.isFinite(time) ? time : null;
        if (!key) {
          if (row.type !== "session_meta" || p.id !== thread) return false;
          key = digest(file + "\n" + line);
          channel = str(p.model_provider) || null;
          prompt.header(p, timestamp);
          return;
        }
        // Fork histories can contain parent headers and unscoped messages.
        // Keep only thread-attributed measurements across ambiguous boundaries.
        if (
          row.type === "session_meta" ||
          row.type === "compacted" ||
          p.type === "context_compacted" ||
          p.type === "thread_rolled_back"
        ) {
          uncertain = partial = true;
          checkpoint = undefined;
        } else if (row.type === "response_item" && !uncertain) {
          prompt.response(p, timestamp);
        } else if (row.type === "event_msg" && p.type === "token_count" && record(p.info)) {
          if (!checkpoint) return;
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
          if (p.thread_id !== thread) {
            uncertain = partial = true;
            checkpoint = undefined;
            return;
          }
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
          const turn = digest(str(p.turn_id));
          if (!turns.has(turn)) turns.set(turn, turns.size + 1);
          const step = inference(steps, id, str(p.model) || null, timestamp, counts);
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
    channel,
    contextWindow: shared.inferContextWindow(latest, rollout?.window ?? configured),
    summary: summarize(steps),
    timing: shared.emptyTiming(),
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
  return body && body.step <= step ? { ...body, sessionKey: result.key } : null;
}
