import { appendLiveToolOutput } from "../../../shared/stream-events";
import { CODEX_TERMINAL_SPEND_LIMITS, classifyNetworkFailure } from "./network-failure";
import type { RateLimitWindow, ThreadItem, TurnError } from "./codex-rpc";
import { panelInvocation } from "./codex-panel";
import { normalizePanelToolArgs } from "./panel-schema";
import type { PanelTool } from "./panel-tools";
import {
  fenced,
  formatToolUse,
  panelToolInput,
  type BackgroundTask,
  type StreamEvent,
  type ToolInput,
} from "./types";

export const PANEL_NAMESPACE = "panel";

const TOOL_PROGRESS_THROTTLE_MS = 250;

type InFlightCommand = {
  id: string;
  description: string;
  startedAt: number;
  background: boolean;
  liveOutput: string;
  lastEmitAt: number;
  timer?: NodeJS.Timeout;
};

type SubagentRun = {
  taskId: string;
  runSeq: number;
  description: string;
  startedAt: number;
  lastText: string;
  openTools: Set<string>;
  commands: Map<string, InFlightCommand>;
  reasoningStartedAt: Map<string, number>;
  liveTextItemId?: string;
  liveText: string;
  liveReasoningItemId?: string;
  liveReasoningSummary: string;
  liveReasoningText: string;
  liveDeltaLastEmitAt: number;
  liveDeltaTimer?: NodeJS.Timeout;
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
  private readonly commandsInFlight = new Map<string, InFlightCommand>();
  private readonly subagents = new Map<string, SubagentRun>();

  constructor(
    private readonly emit: (event: StreamEvent) => void,
    private readonly findPanelTool?: (name: string) => Pick<PanelTool, "shape"> | undefined,
    private readonly onBackgroundTasksChanged?: () => void,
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

  get hasActiveSubagents(): boolean {
    for (const run of this.subagents.values()) if (!run.done) return true;
    return false;
  }

  hasActiveSubagent(threadId: string): boolean {
    const run = this.subagents.get(threadId);
    return Boolean(run && !run.done);
  }

  get hasBackgroundCommands(): boolean {
    for (const cmd of this.commandsInFlight.values()) if (cmd.background) return true;
    return false;
  }

  get hasActiveBackgroundTasks(): boolean {
    return this.hasActiveSubagents || this.hasBackgroundCommands;
  }

  get backgroundTaskList(): BackgroundTask[] {
    const tasks: BackgroundTask[] = [];
    for (const run of this.subagents.values()) {
      if (!run.done)
        tasks.push({
          id: run.taskId,
          type: "local_agent",
          description: run.description,
          since: run.startedAt,
          cancellable: false,
        });
    }
    for (const cmd of this.commandsInFlight.values()) {
      if (cmd.background)
        tasks.push({
          id: cmd.id,
          type: "local_bash",
          description: cmd.description,
          since: cmd.startedAt,
          cancellable: false,
        });
    }
    return tasks;
  }

  get hasActiveProcessActivity(): boolean {
    return this.commandsInFlight.size > 0 || this.hasActiveSubagents;
  }

  // Interrupted/failed turns may never get a completion. A normal completed
  // turn promotes still-running root commands into background tasks so their
  // late completion attaches to the original call instead of being dropped.
  closeOpenTools(content: string, { clearCommands = false } = {}): boolean {
    let promoted = false;
    for (const id of this.openTools) {
      const cmd = this.commandsInFlight.get(id);
      if (cmd && !clearCommands) {
        this.itemStartedAt.delete(id);
        if (!cmd.background) {
          cmd.background = true;
          promoted = true;
        }
        continue;
      }
      if (cmd) {
        this.disposeCommandTimer(cmd);
        this.commandsInFlight.delete(id);
      }
      this.emit({ kind: "tool_result", content, toolUseId: id, isError: true });
    }
    this.openTools.clear();
    return promoted;
  }

  // The process is gone, and the commands and subagents it ran with it.
  clearProcessActivity(): void {
    let changed = false;
    for (const cmd of this.commandsInFlight.values()) {
      this.disposeCommandTimer(cmd);
      if (cmd.background) {
        changed = true;
        this.emit({
          kind: "tool_result",
          content: "(stopped)",
          toolUseId: cmd.id,
          isError: true,
          durationMs: Date.now() - cmd.startedAt,
        });
      }
    }
    this.commandsInFlight.clear();
    for (const card of this.subagents.values()) {
      if (!card.done) this.finishSubagent(card);
    }
    if (changed) this.onBackgroundTasksChanged?.();
  }

  projectCommandOutputDelta(itemId: unknown, delta: unknown): boolean {
    if (typeof itemId !== "string") return false;
    const cmd = this.commandsInFlight.get(itemId);
    if (!cmd) return false;
    if (typeof delta === "string" && delta) {
      this.appendCommandDelta(cmd, delta, (content) =>
        this.emit({ kind: "tool_progress", toolUseId: cmd.id, content }),
      );
    }
    return true;
  }

  projectTerminalInteraction(itemId: unknown, stdin: unknown): boolean {
    if (typeof itemId !== "string") return false;
    const cmd = this.commandsInFlight.get(itemId);
    if (!cmd) return false;
    const chunk = typeof stdin === "string" ? formatTerminalInteraction(cmd.liveOutput, stdin) : "";
    if (chunk) {
      this.appendCommandDelta(cmd, chunk, (content) =>
        this.emit({ kind: "tool_progress", toolUseId: cmd.id, content }),
      );
    }
    return true;
  }

  projectSubagentCommandOutputDelta(threadId: string, itemId: unknown, delta: unknown): boolean {
    const card = this.subagents.get(threadId);
    if (!card || card.done || typeof itemId !== "string") return false;
    const cmd = card.commands.get(itemId);
    if (cmd && typeof delta === "string" && delta) {
      this.appendCommandDelta(cmd, delta, (content) =>
        this.emit({
          kind: "subagent_progress",
          content: "",
          subagent: {
            taskId: card.taskId,
            description: "",
            _innerEvent: { kind: "tool_progress", toolUseId: cmd.id, content },
          },
        }),
      );
    }
    return true;
  }

  projectSubagentTerminalInteraction(threadId: string, itemId: unknown, stdin: unknown): boolean {
    const card = this.subagents.get(threadId);
    if (!card || card.done || typeof itemId !== "string") return false;
    const cmd = card.commands.get(itemId);
    if (cmd && typeof stdin === "string") {
      const chunk = formatTerminalInteraction(cmd.liveOutput, stdin);
      if (chunk) {
        this.appendCommandDelta(cmd, chunk, (content) =>
          this.emit({
            kind: "subagent_progress",
            content: "",
            subagent: {
              taskId: card.taskId,
              description: "",
              _innerEvent: { kind: "tool_progress", toolUseId: cmd.id, content },
            },
          }),
        );
      }
    }
    return true;
  }

  projectSubagentTextDelta(threadId: string, itemId: unknown, delta: unknown): boolean {
    const card = this.subagents.get(threadId);
    if (!card || card.done) return false;
    if (typeof itemId === "string" && typeof delta === "string" && delta) {
      if (card.liveTextItemId !== itemId) {
        card.liveTextItemId = itemId;
        card.liveText = "";
      }
      const next = appendLiveToolOutput(card.liveText, delta);
      if (next !== card.liveText) {
        card.liveText = next;
        this.scheduleChildLiveText(card);
      }
    }
    return true;
  }

  projectSubagentReasoningDelta(
    threadId: string,
    itemId: unknown,
    delta: unknown,
    channel: "summary" | "text",
  ): boolean {
    const card = this.subagents.get(threadId);
    if (!card || card.done) return false;
    if (typeof itemId === "string" && typeof delta === "string" && delta) {
      if (card.liveReasoningItemId !== itemId) {
        card.liveReasoningItemId = itemId;
        card.liveReasoningSummary = "";
        card.liveReasoningText = "";
      }
      const current = channel === "summary" ? card.liveReasoningSummary : card.liveReasoningText;
      const next = appendLiveToolOutput(current, delta);
      if (next !== current) {
        if (channel === "summary") card.liveReasoningSummary = next;
        else card.liveReasoningText = next;
        this.scheduleChildLiveText(card);
      }
    }
    return true;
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
      case "subAgentActivity":
        this.subagentActivity(item, started);
        return;
    }
    // Only root commands can outlive their owning turn independently.
    const cmd = item.type === "commandExecution" ? this.commandsInFlight.get(item.id) : undefined;
    const event = this.toolEvent(item, started);
    if (!event) return;
    if (event.kind === "tool_use") {
      this.openTools.add(item.id);
      this.itemStartedAt.set(item.id, event.startedAt);
      if (item.type === "commandExecution") {
        this.commandsInFlight.set(item.id, this.makeInFlightCommand(item, event.startedAt));
      }
    } else {
      const wasOpen = this.openTools.delete(item.id);
      if (!wasOpen && !cmd) return;
      const wasBackground = cmd?.background === true;
      const start = cmd?.startedAt ?? this.itemStartedAt.get(item.id);
      if (cmd) {
        this.disposeCommandTimer(cmd);
        this.commandsInFlight.delete(item.id);
      }
      if (start !== undefined) event.durationMs ??= Date.now() - start;
      this.itemStartedAt.delete(item.id);
      this.emit(event);
      if (wasBackground) this.onBackgroundTasksChanged?.();
      return;
    }
    this.emit(event);
  }

  private toolEvent(item: ThreadItem, started: boolean) {
    const use = (name: string, content: string, input?: ToolInput) =>
      toolUseEvent(item.id, name, content, Date.now(), input);
    const result = (content: string, isError = false, durationMs?: number | null) => ({
      kind: "tool_result" as const,
      content,
      toolUseId: item.id,
      ...(isError && { isError: true }),
      durationMs: durationMs ?? undefined,
    });
    switch (item.type) {
      case "commandExecution": {
        if (started) return use("Bash", commandUseContent(item));
        const exit = item.exitCode ?? 0;
        const status = exit === 0 ? "" : ` (exit code ${exit})`;
        const output = item.aggregatedOutput ?? "";
        return result(
          `${output || (status ? "" : "(no output)")}${status}`,
          false,
          item.durationMs,
        );
      }
      case "fileChange":
        if (started) return use("Edit", `**Edit**\n${fenced(changeList(item.changes))}`);
        return result(
          item.status === "completed" ? "applied" : item.status,
          item.status !== "completed",
        );
      case "mcpToolCall":
        if (started) return use("MCP", `**MCP** \`${item.server}.${item.tool}\``);
        return result(
          item.error
            ? `Error: ${item.error.message}`
            : JSON.stringify(item.result?.structuredContent ?? item.result?.content ?? "done"),
          !!item.error,
          item.durationMs,
        );
      case "dynamicToolCall": {
        if (started) {
          const isPanel = item.namespace === PANEL_NAMESPACE;
          const call = isPanel ? panelInvocation(item.tool, item.arguments) : undefined;
          const target = call && !call.describe ? call : undefined;
          const toolName = target?.name ?? item.tool;
          const name = isPanel ? `mcp__panel__${toolName}` : item.tool;
          const raw = (target?.args ?? item.arguments ?? {}) as Record<string, unknown>;
          const tool = isPanel ? this.findPanelTool?.(toolName) : undefined;
          const input = tool ? normalizePanelToolArgs(tool.shape, raw) : raw;
          const toolInput = isPanel ? panelToolInput(toolName, input) : undefined;
          return use(name, formatToolUse({ name, input }), toolInput);
        }
        const text = (item.contentItems ?? []).map((c) => c.text ?? "").join("\n");
        return result(text, item.success === false, item.durationMs);
      }
      case "webSearch":
        if (started) return use("WebSearch", `**WebSearch** ${item.query}`);
        return result("done");
      case "imageView":
        if (started) return use("ViewImage", `**ViewImage** \`${item.path}\``);
        // The path on the call is the useful payload; the empty result still
        // settles its timer and pairs with the tool_use in every projection.
        return result("");
      case "imageGeneration": {
        if (started) return use("ImageGeneration", imageGenerationUseContent(item));
        const { content, isError } = imageGenerationResult(item);
        return result(content, isError);
      }
      case "sleep":
        if (started) return use("Sleep", `**Sleep** ${formatSleepDuration(item.durationMs)}`);
        return result("done");
      case "collabAgentToolCall": {
        if (started)
          return use("Agent", `**Agent** ${item.tool}${item.prompt ? `\n\n> ${item.prompt}` : ""}`);
        const { content, isError } = this.collabAgentToolCallResult(item);
        return result(content, isError);
      }
    }
  }

  private collabAgentToolCallResult(item: Extract<ThreadItem, { type: "collabAgentToolCall" }>): {
    content: string;
    isError: boolean;
  } {
    const isError = item.status === "failed" || item.status === "interrupted";
    const targets: string[] = [];
    const seen = new Set<string>();
    const addTarget = (id: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      targets.push(id);
    };
    for (const id of item.receiverThreadIds ?? []) addTarget(id);
    for (const id of Object.keys(item.agentsStates ?? {})) addTarget(id);
    const lines = targets.map((id) => {
      const label = this.subagents.get(id)?.description ?? id;
      const state = item.agentsStates?.[id];
      if (!state) return label;
      const msg = trimmedNonEmpty(state.message);
      const bounded = msg ? clipText(msg.replace(/\s+/g, " "), 200) : undefined;
      return `${label}: ${state.status}${bounded ? ` — ${bounded}` : ""}`;
    });
    if (lines.length === 0) {
      return { content: item.status === "completed" ? "done" : item.status, isError };
    }
    return { content: `${item.status}\n${lines.join("\n")}`, isError };
  }

  projectSubagentItem(threadId: string, item: ThreadItem, started: boolean): void {
    const card = this.subagents.get(threadId);
    if (!card || card.done) return;
    let event: StreamEvent | undefined;
    let liveTextPatch: string | undefined;
    if (item.type === "reasoning") {
      if (started) {
        card.reasoningStartedAt.set(item.id, Date.now());
        return;
      }
      const start = card.reasoningStartedAt.get(item.id);
      card.reasoningStartedAt.delete(item.id);
      const cleared = this.clearChildLiveReasoning(card, item.id);
      const text = (item.summary.length ? item.summary : item.content).join("\n\n").trim();
      if (!text) {
        if (cleared !== undefined) {
          this.emit({
            kind: "subagent_progress",
            content: "",
            subagent: { taskId: card.taskId, description: "", liveText: cleared },
          });
        }
        return;
      }
      event = {
        kind: "thinking",
        content: text,
        ...(start != null && { durationMs: Date.now() - start }),
      };
      liveTextPatch = cleared;
    } else if (!started && item.type === "agentMessage") {
      const cleared = this.clearChildLiveText(card, item.id);
      const text = item.text.trim();
      if (!text) {
        if (cleared !== undefined) {
          this.emit({
            kind: "subagent_progress",
            content: "",
            subagent: { taskId: card.taskId, description: "", liveText: cleared },
          });
        }
        return;
      }
      card.lastText = text;
      event = { kind: "text", content: text };
      liveTextPatch = cleared;
    } else {
      event = this.toolEvent(item, started);
      if (!event) return;
      // A late completion from a previous run must not enter the new trace.
      if (started) {
        card.openTools.add(item.id);
        if (item.type === "commandExecution") {
          card.commands.set(item.id, this.makeInFlightCommand(item, event.startedAt ?? Date.now()));
        }
      } else {
        if (!card.openTools.delete(item.id)) return;
        const cmd = card.commands.get(item.id);
        if (cmd) {
          this.disposeCommandTimer(cmd);
          card.commands.delete(item.id);
        }
      }
    }
    this.emit({
      kind: "subagent_progress",
      content: "",
      subagent: {
        taskId: card.taskId,
        description: "",
        _innerEvent: event,
        ...(liveTextPatch !== undefined && { liveText: liveTextPatch }),
      },
    });
  }

  // A native thread can take more work. A terminal transcript card cannot.
  private subagentActivity(
    item: Extract<ThreadItem, { type: "subAgentActivity" }>,
    started: boolean,
  ): void {
    const threadId = item.agentThreadId;
    const known = this.subagents.get(threadId);
    const description =
      known?.description ?? item.agentPath.split("/").filter(Boolean).at(-1) ?? item.agentPath;
    const model = trimmedNonEmpty(item.model) ?? known?.model;
    const effort = trimmedNonEmpty(item.reasoningEffort) ?? known?.effort;
    if (
      started &&
      (item.kind === "started" || item.kind === "interacted") &&
      (!known || known.done)
    ) {
      const runSeq = (known?.runSeq ?? 0) + 1;
      const taskId = runSeq === 1 ? threadId : `${threadId}#${runSeq}`;
      this.subagents.set(threadId, {
        taskId,
        runSeq,
        description,
        startedAt: Date.now(),
        lastText: "",
        openTools: new Set(),
        commands: new Map(),
        reasoningStartedAt: new Map(),
        liveText: "",
        liveReasoningSummary: "",
        liveReasoningText: "",
        liveDeltaLastEmitAt: 0,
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
          cancellable: false,
          events: [],
        },
      });
    }
    if (!known) return;
    const changed = model !== known.model || effort !== known.effort;
    known.model = model;
    known.effort = effort;
    if (started && !known.done && (item.kind === "completed" || item.kind === "interrupted")) {
      this.finishSubagent(known, item.kind === "completed" ? "completed" : "stopped");
    } else if (changed) {
      this.emit({
        kind: "subagent_enrichment",
        content: "",
        subagent: {
          taskId: known.taskId,
          description: "",
          ...(known.model && { model: known.model }),
          ...(known.effort && { effort: known.effort }),
        },
      });
    }
  }

  private finishSubagent(card: SubagentRun, status?: "completed" | "stopped"): void {
    card.done = true;
    card.openTools.clear();
    card.reasoningStartedAt.clear();
    for (const cmd of card.commands.values()) this.disposeCommandTimer(cmd);
    card.commands.clear();
    clearTimeout(card.liveDeltaTimer);
    card.liveDeltaTimer = undefined;
    card.liveTextItemId = undefined;
    card.liveText = "";
    card.liveReasoningItemId = undefined;
    card.liveReasoningSummary = "";
    card.liveReasoningText = "";
    this.emit({
      kind: "subagent_done",
      content: "",
      subagent: {
        taskId: card.taskId,
        description: card.description,
        ...(card.model && { model: card.model }),
        ...(card.effort && { effort: card.effort }),
        status: status ?? "stopped",
        durationMs: Date.now() - card.startedAt,
        ...(status && card.lastText && { summary: card.lastText }),
      },
    });
  }

  private makeInFlightCommand(
    item: Extract<ThreadItem, { type: "commandExecution" }>,
    startedAt: number,
  ): InFlightCommand {
    return {
      id: item.id,
      description: commandText(item),
      startedAt,
      background: false,
      liveOutput: "",
      lastEmitAt: 0,
    };
  }

  private appendCommandDelta(
    cmd: InFlightCommand,
    chunk: string,
    emitProgress: (content: string) => void,
  ): void {
    const next = appendLiveToolOutput(cmd.liveOutput, chunk);
    if (next === cmd.liveOutput) return;
    cmd.liveOutput = next;
    const now = Date.now();
    const wait = TOOL_PROGRESS_THROTTLE_MS - (now - cmd.lastEmitAt);
    if (wait <= 0) {
      this.disposeCommandTimer(cmd);
      cmd.lastEmitAt = now;
      emitProgress(cmd.liveOutput);
      return;
    }
    if (!cmd.timer) {
      cmd.timer = setTimeout(() => {
        cmd.timer = undefined;
        cmd.lastEmitAt = Date.now();
        emitProgress(cmd.liveOutput);
      }, wait).unref();
    }
  }

  private disposeCommandTimer(cmd: InFlightCommand): void {
    if (cmd.timer) {
      clearTimeout(cmd.timer);
      cmd.timer = undefined;
    }
  }

  private childLiveText(card: SubagentRun): string {
    return card.liveText || card.liveReasoningSummary || card.liveReasoningText;
  }

  private scheduleChildLiveText(card: SubagentRun): void {
    const now = Date.now();
    const wait = TOOL_PROGRESS_THROTTLE_MS - (now - card.liveDeltaLastEmitAt);
    const flush = () => {
      card.liveDeltaTimer = undefined;
      if (card.done) return;
      card.liveDeltaLastEmitAt = Date.now();
      this.emit({
        kind: "subagent_progress",
        content: "",
        subagent: { taskId: card.taskId, description: "", liveText: this.childLiveText(card) },
      });
    };
    if (wait <= 0) {
      clearTimeout(card.liveDeltaTimer);
      flush();
      return;
    }
    if (!card.liveDeltaTimer) {
      card.liveDeltaTimer = setTimeout(flush, wait).unref();
    }
  }

  private clearChildLiveText(card: SubagentRun, itemId: string): string | undefined {
    if (card.liveTextItemId !== itemId) return undefined;
    card.liveTextItemId = undefined;
    card.liveText = "";
    const remaining = this.childLiveText(card);
    if (!remaining) {
      clearTimeout(card.liveDeltaTimer);
      card.liveDeltaTimer = undefined;
    }
    return remaining;
  }

  private clearChildLiveReasoning(card: SubagentRun, itemId: string): string | undefined {
    if (card.liveReasoningItemId !== itemId) return undefined;
    card.liveReasoningItemId = undefined;
    card.liveReasoningSummary = "";
    card.liveReasoningText = "";
    const remaining = this.childLiveText(card);
    if (!remaining) {
      clearTimeout(card.liveDeltaTimer);
      card.liveDeltaTimer = undefined;
    }
    return remaining;
  }
}

export function codexTerminalError(error: TurnError | null, notice: TurnError | null): StreamEvent {
  const info = error?.codexErrorInfo ?? notice?.codexErrorInfo;
  const fallback =
    typeof info === "string" && Object.hasOwn(CODEX_TERMINAL_SPEND_LIMITS, info)
      ? CODEX_TERMINAL_SPEND_LIMITS[info]
      : undefined;
  const content = `[Codex error] ${errorText(error?.message, fallback)}`;
  const transient =
    classifyNetworkFailure({
      backend: "codex",
      codexErrorInfo: info,
      errorMessage: error?.message,
    }) === "transient";
  return { kind: "error", content, ...(transient && { networkFailure: true }) };
}

// A backend error codex passes on as the response body: its message.
function errorText(message: string | undefined, fallback = "Turn failed"): string {
  if (!message?.trim()) return fallback;
  try {
    const body = JSON.parse(message) as { detail?: unknown; error?: { message?: unknown } };
    const text = body.detail ?? body.error?.message;
    if (typeof text === "string" && text.trim()) return text;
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

function clipText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function formatTerminalInteraction(current: string, stdin: string): string {
  if (!stdin) return "";
  const prefix = current && !current.endsWith("\n") ? "\n" : "";
  const bounded = clipText(stdin.replace(/\r\n/g, "\n"), 200);
  return `${prefix}[stdin] ${bounded}${bounded.endsWith("\n") ? "" : "\n"}`;
}

function formatSleepDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs >= 1000 && durationMs % 1000 === 0) return `${durationMs / 1000}s`;
  return `${durationMs}ms`;
}
