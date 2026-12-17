import { classifyNetworkFailure } from "./network-failure";
import type { RateLimitWindow, ThreadItem, TurnError } from "./codex-rpc";
import { normalizePanelToolArgs } from "./panel-schema";
import type { PanelTool } from "./panel-tools";
import { fenced, formatToolUse, panelToolInput, type StreamEvent, type ToolInput } from "./types";

export const PANEL_NAMESPACE = "panel";

type SubagentCard = {
  description: string;
  startedAt: number;
  lastText: string;
  done: boolean;
  model?: string;
  effort?: string;
};

// Owns Codex item/delta/subagent frame-to-StreamEvent projection and in-flight tool/card
// bookkeeping, separated from CodexSession's subprocess, RPC, steering, and recovery lifecycle.
export class CodexStreamProjector {
  private textEmitted = false;
  private readonly itemText = new Map<string, number>();
  private readonly itemStartedAt = new Map<string, number>();
  private readonly openTools = new Set<string>();
  private readonly commandsInFlight = new Set<string>();
  private readonly subagents = new Map<string, SubagentCard>();

  constructor(
    private readonly emit: (event: StreamEvent) => void,
    private readonly findPanelTool?: (name: string) => Pick<PanelTool, "shape"> | undefined,
  ) {}

  resetTurn(): void {
    this.textEmitted = false;
    this.itemText.clear();
    this.itemStartedAt.clear();
    this.openTools.clear();
  }

  resetParagraphs(): void {
    this.textEmitted = false;
  }

  trackCommand(item: ThreadItem | undefined, started: boolean): void {
    if (item?.type !== "commandExecution") return;
    if (started) this.commandsInFlight.add(item.id);
    else this.commandsInFlight.delete(item.id);
  }

  get hasActiveProcessActivity(): boolean {
    return (
      this.commandsInFlight.size > 0 || [...this.subagents.values()].some((card) => !card.done)
    );
  }

  // Calls the turn left without a completion: an interrupted or failed turn
  // gets no item/completed for its open commands (codex/interrupt), whereas a
  // normal completed turn may leave a background command running.
  closeOpenTools(content: string, { clearCommands = false } = {}): void {
    for (const id of this.openTools) {
      if (clearCommands) this.commandsInFlight.delete(id);
      this.emit({ kind: "tool_result", content, toolUseId: id, isError: true });
    }
    this.openTools.clear();
  }

  // The process is gone, and the commands and subagents it ran with it.
  clearProcessActivity(): void {
    for (const [taskId, card] of this.subagents) {
      if (!card.done) this.finishSubagent(taskId, card);
    }
    this.commandsInFlight.clear();
  }

  // Several agent messages in a turn are paragraphs of one reply.
  text(itemId: string, delta: string): void {
    if (!delta) return;
    const sent = this.itemText.get(itemId);
    const lead = sent === undefined && this.textEmitted ? "\n\n" : "";
    this.itemText.set(itemId, (sent ?? 0) + delta.length);
    this.textEmitted = true;
    this.emit({ kind: "text_delta", content: lead + delta });
  }

  thinkingDelta(
    itemId: string,
    content: string,
    startedAt = this.itemStartedAt.get(itemId) ?? Date.now(),
  ): void {
    this.itemStartedAt.set(itemId, startedAt);
    this.emit({ kind: "thinking_delta", content, startedAt });
  }

  projectRootItem(item: ThreadItem, started: boolean): void {
    switch (item.type) {
      case "agentMessage": {
        if (started) return;
        // The text deltas did not carry: the rest of the item's text.
        const rest = item.text.slice(this.itemText.get(item.id) ?? 0);
        if (rest.trim()) this.text(item.id, rest);
        return;
      }
      case "reasoning": {
        if (started) return this.thinkingDelta(item.id, "", Date.now());
        const text = (item.summary.length ? item.summary : item.content).join("\n\n").trim();
        const start = this.itemStartedAt.get(item.id);
        this.itemStartedAt.delete(item.id);
        const durationMs = start == null ? undefined : Date.now() - start;
        if (text) this.emit({ kind: "thinking", content: text, durationMs });
        else if (durationMs != null) this.emit({ kind: "thinking_delta", content: "", durationMs });
        return;
      }
      case "commandExecution": {
        if (started) return this.toolUse(item, "Bash", commandUseContent(item));
        const exit = item.exitCode ?? 0;
        const status = exit === 0 ? "" : ` (exit code ${exit})`;
        const output = item.aggregatedOutput ?? "";
        return this.toolResult(
          item,
          `${output || (status ? "" : "(no output)")}${status}`,
          false,
          item.durationMs,
        );
      }
      case "fileChange":
        if (started)
          return this.toolUse(item, "Edit", `**Edit**\n${fenced(changeList(item.changes))}`);
        return this.toolResult(
          item,
          item.status === "completed" ? "applied" : item.status,
          item.status !== "completed",
        );
      case "mcpToolCall":
        if (started) return this.toolUse(item, "MCP", `**MCP** \`${item.server}.${item.tool}\``);
        return this.toolResult(
          item,
          item.error
            ? `Error: ${item.error.message}`
            : JSON.stringify(item.result?.structuredContent ?? item.result?.content ?? "done"),
          !!item.error,
          item.durationMs,
        );
      case "dynamicToolCall": {
        if (started) {
          const isPanel = item.namespace === PANEL_NAMESPACE;
          const name = isPanel ? `mcp__panel__${item.tool}` : item.tool;
          const raw = (item.arguments ?? {}) as Record<string, unknown>;
          const tool = isPanel ? this.findPanelTool?.(item.tool) : undefined;
          const input = tool ? normalizePanelToolArgs(tool.shape, raw) : raw;
          const toolInput = isPanel ? panelToolInput(item.tool, input) : undefined;
          return this.toolUse(item, name, formatToolUse({ name, input }), toolInput);
        }
        const text = (item.contentItems ?? []).map((c) => c.text ?? "").join("\n");
        return this.toolResult(item, text, item.success === false, item.durationMs);
      }
      case "webSearch":
        if (started) return this.toolUse(item, "WebSearch", `**WebSearch** ${item.query}`);
        return this.toolResult(item, "done");
      case "imageView":
        if (started) return this.toolUse(item, "ViewImage", `**ViewImage** \`${item.path}\``);
        // The path on the call is the useful payload; the empty result still
        // settles its timer and pairs with the tool_use in every projection.
        return this.toolResult(item, "");
      case "imageGeneration": {
        if (started) return this.toolUse(item, "ImageGeneration", imageGenerationUseContent(item));
        const { content, isError } = imageGenerationResult(item);
        return this.toolResult(item, content, isError);
      }
      case "sleep":
        if (started)
          return this.toolUse(item, "Sleep", `**Sleep** ${formatSleepDuration(item.durationMs)}`);
        return this.toolResult(item, "done");
      case "collabAgentToolCall":
        if (started)
          return this.toolUse(
            item,
            "Agent",
            `**Agent** ${item.tool}${item.prompt ? `\n\n> ${item.prompt}` : ""}`,
          );
        return this.toolResult(item, "done");
      case "subAgentActivity":
        this.subagentActivity(item, started);
        return;
    }
  }

  projectSubagentItem(threadId: string, item: ThreadItem, started: boolean): void {
    const card = this.subagents.get(threadId);
    if (!card) return;
    let event: StreamEvent;
    if (item.type === "commandExecution") {
      event = started
        ? toolUseEvent(item.id, "Bash", commandUseContent(item), Date.now())
        : {
            kind: "tool_result",
            content: item.aggregatedOutput || "(no output)",
            toolUseId: item.id,
          };
    } else if (!started && item.type === "agentMessage") {
      const text = item.text.trim();
      if (!text) return;
      card.lastText = text;
      event = { kind: "text", content: text };
    } else return;
    this.emit({
      kind: "subagent_progress",
      content: "",
      subagent: { taskId: threadId, description: "", _innerEvent: event },
    });
  }

  private toolUse(
    item: ThreadItem,
    toolName: string,
    content: string,
    toolInput?: ToolInput,
  ): void {
    this.openTools.add(item.id);
    const startedAt = Date.now();
    this.itemStartedAt.set(item.id, startedAt);
    this.emit(toolUseEvent(item.id, toolName, content, startedAt, toolInput));
  }

  private toolResult(
    item: ThreadItem,
    content: string,
    isError = false,
    durationMs?: number | null,
  ): void {
    if (!this.openTools.delete(item.id)) return;
    const started = this.itemStartedAt.get(item.id);
    this.emit({
      kind: "tool_result",
      content,
      toolUseId: item.id,
      ...(isError && { isError: true }),
      durationMs: durationMs ?? (started !== undefined ? Date.now() - started : undefined),
    });
  }

  // A subagent's card: its spawn starts it, its end ends it, and its
  // thread's items are the card's events. A subagent sent more work is the
  // same card going on.
  private subagentActivity(
    item: Extract<ThreadItem, { type: "subAgentActivity" }>,
    started: boolean,
  ): void {
    const taskId = item.agentThreadId;
    const description = item.agentPath.split("/").filter(Boolean).at(-1) ?? item.agentPath;
    const model = trimmedNonEmpty(item.model);
    const effort = trimmedNonEmpty(item.reasoningEffort);
    const known = this.subagents.get(taskId);
    if (started && item.kind === "started" && !known) {
      this.subagents.set(taskId, {
        description,
        startedAt: Date.now(),
        lastText: "",
        done: false,
        model,
        effort,
      });
      return this.emit({
        kind: "subagent_start",
        content: description,
        subagent: {
          taskId,
          description,
          ...(model && { model }),
          ...(effort && { effort }),
          agentType: "subagent",
          taskType: "local_agent",
          status: "running",
          events: [],
        },
      });
    }
    if (!known) return;
    const nextModel = model ?? known.model;
    const nextEffort = effort ?? known.effort;
    const changed = nextModel !== known.model || nextEffort !== known.effort;
    known.model = nextModel;
    known.effort = nextEffort;
    if (started && (item.kind === "completed" || item.kind === "interrupted")) {
      this.finishSubagent(taskId, known, {
        description,
        status: item.kind === "completed" ? "completed" : "stopped",
      });
    } else if (changed) {
      this.emit({
        kind: "subagent_enrichment",
        content: "",
        subagent: {
          taskId,
          description: "",
          ...(known.model && { model: known.model }),
          ...(known.effort && { effort: known.effort }),
        },
      });
    }
  }

  private finishSubagent(
    taskId: string,
    card: SubagentCard,
    completion?: { description: string; status: "completed" | "stopped" },
  ): void {
    card.done = true;
    this.emit({
      kind: "subagent_done",
      content: "",
      subagent: {
        taskId,
        description: completion?.description ?? card.description,
        ...(card.model && { model: card.model }),
        ...(card.effort && { effort: card.effort }),
        status: completion?.status ?? "stopped",
        durationMs: Date.now() - card.startedAt,
        ...(completion && card.lastText && { summary: card.lastText }),
      },
    });
  }
}

export function codexTerminalError(error: TurnError | null, notice: TurnError | null): StreamEvent {
  const content = `[Codex error] ${errorText(error?.message)}`;
  const transient =
    classifyNetworkFailure({
      backend: "codex",
      codexErrorInfo: error?.codexErrorInfo ?? notice?.codexErrorInfo,
      errorMessage: error?.message,
    }) === "transient";
  return { kind: "error", content, ...(transient && { networkFailure: true }) };
}

// A backend error codex passes on as the response body: its message.
function errorText(message: string | undefined): string {
  if (!message) return "Turn failed";
  try {
    const body = JSON.parse(message) as { detail?: unknown; error?: { message?: unknown } };
    const text = body.detail ?? body.error?.message;
    if (typeof text === "string") return text;
  } catch {
    // plain text
  }
  return message;
}

// The panel's limit types: a window of up to a day is the short one.
export function windowType(w: RateLimitWindow): "five_hour" | "seven_day" {
  return (w.windowDurationMins ?? 0) <= 24 * 60 ? "five_hour" : "seven_day";
}

function toolUseEvent(
  toolUseId: string,
  toolName: string,
  content: string,
  startedAt: number,
  toolInput?: ToolInput,
) {
  return {
    kind: "tool_use" as const,
    toolName,
    content,
    toolUseId,
    startedAt,
    ...(toolInput && { toolInput }),
  };
}

function commandUseContent(item: Extract<ThreadItem, { type: "commandExecution" }>): string {
  return `**Bash**\n${fenced(commandText(item), "bash")}`;
}

// What the model ran, without the shell codex wraps it in.
function commandText(item: Extract<ThreadItem, { type: "commandExecution" }>): string {
  const actions = item.commandActions ?? [];
  if (actions.length === 1) return actions[0].command;
  const wrapped = /^\/bin\/(?:ba|z)?sh -lc '(.*)'$/s.exec(item.command);
  return wrapped ? wrapped[1].replace(/'\\''/g, "'") : item.command;
}

function changeList(changes: Array<{ path: string; kind: { type: string } }>): string {
  const mark = (t: string) => (t === "add" ? "+" : t === "delete" ? "-" : "~");
  return changes.map((c) => `${mark(c.kind.type)} ${c.path}`).join("\n");
}

function imageGenerationUseContent(item: Extract<ThreadItem, { type: "imageGeneration" }>): string {
  const prompt = item.revisedPrompt?.trim();
  if (!prompt) return "**ImageGeneration**";
  return prompt.includes("\n") ? `**ImageGeneration**\n${prompt}` : `**ImageGeneration** ${prompt}`;
}

function imageGenerationResult(item: Extract<ThreadItem, { type: "imageGeneration" }>): {
  content: string;
  isError: boolean;
} {
  const isError = item.failure != null || (item.status !== "" && item.status !== "completed");
  const lines: string[] = [];
  if (item.failure) {
    if (item.failure.type === "usageLimitExceeded") {
      const reset =
        typeof item.failure.resetsAt === "number" &&
        Number.isFinite(item.failure.resetsAt) &&
        item.failure.resetsAt > 0
          ? `, resets at ${new Date(item.failure.resetsAt * 1000).toISOString()}`
          : "";
      lines.push(`Usage limit exceeded (${item.failure.limitId})${reset}`);
    } else {
      lines.push(`Image generation failed (${String(item.failure.type)})`);
    }
  } else if (isError) {
    lines.push(`Image generation ${item.status}`);
  }
  if (item.savedPath) lines.push(`Saved to ${item.savedPath}`);
  const prompt = item.revisedPrompt?.trim();
  if (prompt) lines.push(`Revised prompt: ${prompt}`);
  if (item.fileId) {
    lines.push(`File ID: ${item.fileId}`);
  } else if (!isError && !item.savedPath && item.result) {
    // Never dump raw base64 image payloads into transcript text; report decoded size instead.
    const bytes = estimateBase64Bytes(item.result);
    if (bytes > 0) lines.push(`Image data (${formatByteSize(bytes)})`);
  }
  if (lines.length === 0) lines.push(item.status || "completed");
  return { content: lines.join("\n"), isError };
}

function estimateBase64Bytes(raw: string): number {
  const comma = raw.startsWith("data:") ? raw.indexOf(",") : -1;
  const body = (comma >= 0 ? raw.slice(comma + 1) : raw).replace(/\s+/g, "");
  if (!body.length) return 0;
  const padding = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((body.length * 3) / 4) - padding);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function trimmedNonEmpty(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function formatSleepDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs >= 1000 && durationMs % 1000 === 0) return `${durationMs / 1000}s`;
  return `${durationMs}ms`;
}
