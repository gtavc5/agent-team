import { sharedGeminiSlug, splitAcpEffortModel } from "../../../shared/models";
import type { GlobalFastState } from "../../../shared/workspace-types";
import {
  MODEL_OPTIONS,
  backendForModel,
  defaultEffortForModel,
  effortLevelsForModel,
  supportsFastMode,
  type Backend,
  type ModelOption,
} from "../config/presets";
import { clampGeminiEffort } from "../quota/gemini-pools";
import { CODEX_COMPACT_ARGS_ERROR, hasCompactArguments } from "../session/handle";
import { canonicalizeModelId } from "../session/model-selection";
import type {
  CommandInfo,
  ContextUsage,
  RunState,
  SessionConfig,
  SessionState,
} from "../session/types";
import type { AgentEntry } from "./types";

export const NO_ACTIVE_SESSION = "No active session — send a message first to start a session.";

export type CommandOutcome = string | { forward: string } | null;

export interface GlobalFastControl {
  current(): GlobalFastState | null;
  set(state: GlobalFastState | null): void;
  nextReset(): number | undefined;
}

export interface WorkspaceCommandContext {
  globalFast?: GlobalFastControl;
  lastContext(agent: AgentEntry): ContextUsage | null | undefined;
  agentState(agent: AgentEntry): RunState;
  canSwitchBackend(agent: AgentEntry, state: SessionState): boolean;
  modelOptions(): ModelOption[] | undefined;
  selectGeminiModel(logicalModel: string): { model: string; retryAt?: number } | undefined;
  replaceBackendSession(
    agent: AgentEntry,
    params: {
      stateConfig: SessionConfig;
      nextBackend: Backend;
      model: string;
      effort: string | undefined;
      fast: boolean;
    },
  ): string | undefined;
  onModelChanged(agent: AgentEntry): void;
  notifyAgentUpdated(agent: AgentEntry): void;
}

export function shouldPersistLocalCommand(text: string): boolean {
  return /^\/fast(?: +(on|off))?$/i.test(text) || /^\/(?:model|effort) +\S/.test(text);
}

// A slash command handled here answers locally; other commands go to the backend.
export function tryHandleCommand(
  text: string,
  agent: AgentEntry,
  ctx: WorkspaceCommandContext,
): CommandOutcome | Promise<string> {
  if (hasCompactArguments(text)) {
    const state = agent.session.getState();
    const backend = state.config.backend ?? backendForModel(agent.info.model);
    if (backend === "codex") throw new Error(CODEX_COMPACT_ARGS_ERROR);
  }
  if (/^\/reload(?:\s|$)/.test(text)) {
    if (!agent.session.reload) return "`/reload` is available only in Pi sessions.";
    if (text !== "/reload") return "Usage: `/reload` (no arguments).";
    if (ctx.agentState(agent) !== "idle")
      return "Wait for Pi and its subagents to finish before reloading.";
    return agent.session
      .reload()
      .then(() => "Reloaded Pi settings, extensions, skills and prompts.");
  }
  if (text === "/usage" || text === "/cost") {
    const u = agent.session.usage;
    if (!u.turns && !u.input_tokens && !u.output_tokens) return NO_ACTIVE_SESSION;
    return [
      "## Session Usage",
      `**Input:** ${u.input_tokens} tokens`,
      `**Output:** ${u.output_tokens} tokens`,
      `**Cache read:** ${u.cache_read_tokens} tokens`,
      ...(u.cost_usd == null ? [] : [`**Cost:** $${u.cost_usd.toFixed(4)}`]),
    ].join("\n");
  }
  if (text === "/context") {
    return formatContextUsage(ctx.lastContext(agent), agent.info.model);
  }
  if (text === "/effort" || text.startsWith("/effort ")) {
    return handleEffortCommand(text.slice("/effort".length).trim(), agent, ctx);
  }
  if (text === "/model" || text.startsWith("/model ")) {
    return handleModelCommand(text.slice("/model".length).trim(), agent, ctx);
  }
  if (text === "/fast" || text.startsWith("/fast ")) {
    return handleFastCommand(text.slice("/fast".length).trim(), agent, ctx);
  }
  if (text === "/goal" || text.startsWith("/goal ")) {
    return handleGoalCommand(text.slice("/goal".length).trim(), agent, ctx);
  }
  return null;
}

// Codex goals: the objective lives in the codex thread (create_goal /
// update_goal tools), so setting or clearing one is a prompt to the agent;
// the server only remembers the text for display.
export function handleGoalCommand(
  arg: string,
  agent: AgentEntry,
  ctx: Pick<WorkspaceCommandContext, "notifyAgentUpdated">,
): CommandOutcome {
  const name = agent.info.name;
  const state = agent.session.getState();
  const backend = state.config.backend ?? backendForModel(agent.info.model);
  if (backend !== "codex" || !agent.session.setGoal) {
    return `**${name}** (${agent.info.model}) does not support goals; they are a Codex feature.`;
  }
  const current = state.config.goal ?? null;
  if (arg === "" || arg.toLowerCase() === "show") {
    return current
      ? `**${name}** is pursuing the goal:\n\n> ${current.replace(/\n/g, "\n> ")}\n\nUse \`/goal <objective>\` to replace it or \`/goal clear\` to end it.`
      : `**${name}** has no active goal. Use \`/goal <objective>\` to set one.`;
  }
  if (arg.toLowerCase() === "clear") {
    if (!current) return `**${name}** has no active goal.`;
    agent.session.setGoal(null);
    ctx.notifyAgentUpdated(agent);
    return {
      forward:
        "The user ended the current goal. Mark it complete with the update_goal tool " +
        "(if this thread has no goal, just say so), summarise where things stand, and stop.",
    };
  }
  agent.session.setGoal(arg);
  ctx.notifyAgentUpdated(agent);
  return {
    forward:
      "Start a goal for this thread with the create_goal tool using the objective below, " +
      "then begin working toward it. If the create_goal tool is not available, say so and " +
      "treat the objective as your standing task for this session instead.\n\n" +
      `Objective:\n${arg}`,
  };
}

export function handleFastCommand(
  arg: string,
  agent: AgentEntry,
  ctx: Pick<WorkspaceCommandContext, "agentState" | "notifyAgentUpdated" | "globalFast">,
): string {
  const { model, name } = agent.info;
  const global = ctx.globalFast;
  const current = Boolean(agent.session.getState().config.fast);
  arg = arg.toLowerCase();
  if (arg === "off" && global?.current()) {
    global.set(null);
    if (current) {
      agent.session.setFastMode?.(false);
      ctx.notifyAgentUpdated(agent);
    }
    return `Global fast mode is off. Local fast mode for **${name}** is off.`;
  }
  if (!supportsFastMode(model) || !agent.session.setFastMode) {
    return `**${name}** (${model}) does not support fast mode.`;
  }
  if (arg === "" && !current && global?.current()) {
    return "Global fast mode is active. Use `/fast off` to disable it for all sessions or `/fast on` to keep this session fast.";
  }
  if (arg && arg !== "on" && arg !== "off") {
    const duration = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(arg);
    const units: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
    const now = Date.now();
    const until = duration
      ? now + Number(duration[1]) * units[duration[2]]
      : arg === "reset"
        ? global?.nextReset()
        : undefined;
    if (arg === "reset" && !until)
      return "No current Codex quota reset is known. Refresh quota or use a duration such as `/fast 2h`.";
    if (!global || !until || !Number.isSafeInteger(until) || until <= now || until > 8.64e15) {
      return "Usage: `/fast [on|off]` or `/fast 2h` / `/fast reset` for all fast-capable sessions.";
    }
    global.set({ until, source: duration ? "duration" : "reset" });
    return `Global fast mode is on for all supported sessions until **${new Date(until).toISOString()}**. Use \`/fast off\` to stop it.`;
  }
  const on = arg === "" ? !current : arg === "on";
  if (on === current) {
    return `Fast mode in this session for **${name}** is already **${on ? "on" : "off"}**.`;
  }
  agent.session.setFastMode(on);
  ctx.notifyAgentUpdated(agent);
  if (!on && global?.current())
    return `Local fast mode for **${name}** is off. Global fast mode is still active.`;
  const cost = on ? " Faster responses at higher usage." : "";
  return `Fast mode in this session for **${name}** turned **${on ? "on" : "off"}**.${cost} ${appliesWhen(agent, ctx.agentState(agent))}`;
}

export function handleModelCommand(
  arg: string,
  agent: AgentEntry,
  ctx: WorkspaceCommandContext,
): string {
  const { name, model: current } = agent.info;
  const state = agent.session.getState();
  const backend =
    state.config.backend === "pi" || state.config.backend === "codex"
      ? state.config.backend
      : backendForModel(current);
  const canSwitchBackend = ctx.canSwitchBackend(agent, state);
  const configuredOptions = ctx.modelOptions();
  const catalog: ModelOption[] = configuredOptions ?? [
    ...MODEL_OPTIONS,
    ...(agent.session.getAvailableModels?.() ?? [])
      .filter((m) => !MODEL_OPTIONS.some((preset) => preset.id === m.id))
      .map((m) => ({ id: m.id, label: m.name ?? m.id, backend: "pi" as const })),
  ];
  const choices = canSwitchBackend ? catalog : catalog.filter((m) => m.backend === backend);
  const label = (id: string) => choices.find((m) => m.id === id)?.label ?? id;
  const pending = backend === "pi" && Boolean(agent.session.optionsPending);
  const unconfirmed = backend === "pi" && agent.session.modelConfirmed === false;
  const selection = pending
    ? `**${label(current)}** (\`${current}\`) is selected for **${name}**. Pi settings are pending.`
    : `**${label(current)}** (\`${current}\`) is selected for **${name}**. Applies from the next message.`;
  if (!arg) {
    return [
      pending || unconfirmed
        ? selection
        : `**${name}** runs on **${label(current)}** (\`${current}\`).`,
      `Available: ${choices.map((m) => (m.id === current ? `**${m.id}**` : `\`${m.id}\``)).join(" · ")}`,
      "",
      canSwitchBackend
        ? "Use `/model <id>` to switch, including to another backend before the first turn."
        : "Use `/model <id>` to switch; the conversation carries over.",
    ].join("\n");
  }
  const raw = arg;
  const legacy = splitAcpEffortModel(raw);
  const canonical = legacy
    ? canonicalizeModelId(
        catalog.map((m) => m.id),
        raw,
      )
    : undefined;
  const next = canonical ?? raw;
  const impliedEffort = canonical && canonical !== raw ? legacy?.effort : undefined;
  const sameModel = next === current;
  if (sameModel && (!impliedEffort || impliedEffort === state.config.effort)) {
    if (pending || unconfirmed) return selection;
    return `**${name}** already runs on **${label(current)}**.`;
  }
  const target = catalog.find((m) => m.id === next);
  const nextBackend = target?.backend ?? backendForModel(next);
  const crossesBackend = backend !== nextBackend;
  if (crossesBackend && !canSwitchBackend) {
    const [kind, of] = {
      pi: ["Pi session", "Pi"],
      codex: ["Codex thread", "Codex"],
    }[backend];
    return `**${name}** cannot move to \`${next}\`: a ${kind} continues only on a ${of} model.`;
  }
  if (crossesBackend && !target) return `\`${next}\` is not in the model list.`;
  if (!crossesBackend && !agent.session.setModel) {
    return `**${name}** cannot switch models; add an agent on \`${next}\` instead.`;
  }

  const declared = crossesBackend
    ? effortLevelsForModel(next, catalog)
    : agentEffortLevels(agent, next, configuredOptions);
  const effort = state.config.effort;
  const fallback = target?.effort ?? target?.defaultEffort ?? defaultEffortForModel(next);
  const keep =
    impliedEffort && declared?.includes(impliedEffort) !== false
      ? impliedEffort
      : effort && declared?.includes(effort)
        ? effort
        : fallback && declared?.includes(fallback) !== false
          ? fallback
          : undefined;
  const fast = Boolean(state.config.fast) && supportsFastMode(next);
  const selected = ctx.selectGeminiModel(next);
  const physical = selected?.model ?? next;
  const physicalEffort = selected
    ? clampGeminiEffort(physical, keep, agent.session.getAvailableThinkingLevels?.(physical))
    : keep;
  if (crossesBackend) {
    const replaceError = ctx.replaceBackendSession(agent, {
      stateConfig: state.config,
      nextBackend,
      model: physical,
      effort: physicalEffort,
      fast,
    });
    if (replaceError) return replaceError;
  } else {
    try {
      agent.session.setModel!(physical, physicalEffort, fast);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  agent.info.model = next;
  ctx.onModelChanged(agent);
  ctx.notifyAgentUpdated(agent);
  if (sameModel) {
    const appliedEffort = physicalEffort ?? keep;
    if (appliedEffort && appliedEffort !== effort) {
      return `Effort for **${name}** set to **${appliedEffort}**${effort ? ` (was ${effort})` : ""}. ${appliesWhen(agent, ctx.agentState(agent))}`;
    }
    return pending || unconfirmed
      ? selection
      : `**${name}** already runs on **${label(current)}**.`;
  }
  const known = choices.some((m) => m.id === next);
  return [
    nextBackend === "pi" && agent.session.optionsPending
      ? `Selected **${label(next)}** for **${name}**. ${appliesWhen(agent, ctx.agentState(agent))}`
      : `**${name}** moves from ${label(current)} to **${label(next)}**${crossesBackend ? "." : "; the conversation carries over."} ${appliesWhen(agent, ctx.agentState(agent))}`,
    ...(known
      ? []
      : [
          "",
          `\`${next}\` is not in the model list: if the CLI does not know it, the next turn fails.`,
        ]),
  ].join("\n");
}

export function agentEffortLevels(
  agent: AgentEntry,
  model: string,
  modelOptions?: ModelOption[],
): string[] | undefined {
  if (model === agent.info.model && sharedGeminiSlug(model))
    model = agent.session.routedModel ?? agent.session.getState().config.model ?? model;
  return (
    agent.session.getAvailableThinkingLevels?.(model) ?? effortLevelsForModel(model, modelOptions)
  );
}

function effortAvailabilityProblem(
  agent: AgentEntry,
  model: string,
  modelOptions?: ModelOption[],
): string | undefined {
  const levels = agentEffortLevels(agent, model, modelOptions);
  if (!levels) return `Effort levels for ${model} are not yet known.`;
  if (levels.length === 0) {
    return `**${agent.info.name}** (${model}) does not support effort levels.`;
  }
  return undefined;
}

export function handleEffortCommand(
  arg: string,
  agent: AgentEntry,
  ctx: Pick<WorkspaceCommandContext, "agentState" | "modelOptions" | "notifyAgentUpdated">,
): string {
  const model = agent.info.model;
  const options = ctx.modelOptions();
  const unavailable = effortAvailabilityProblem(agent, model, options);
  if (unavailable) return unavailable;
  const levels = agentEffortLevels(agent, model, options)!;

  const current = agent.session.getState().config.effort;
  const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");

  if (!arg) {
    return [
      `**${agent.info.name}** (${model})`,
      `Effort: ${current ?? "*(default)*"}`,
      `Available: ${levelList}`,
      "",
      "Use `/effort <level>` to change it.",
    ].join("\n");
  }

  const level = arg.toLowerCase();
  if (!levels.includes(level)) {
    return `Invalid effort level \`${arg}\` for ${model}. Available: ${levelList}`;
  }
  if (level === current) {
    return `Effort for **${agent.info.name}** is already **${level}**.`;
  }
  const problem = applyEffortChange(agent, level, ctx);
  if (problem) return problem;
  return `Effort for **${agent.info.name}** set to **${level}**${current ? ` (was ${current})` : ""}. ${appliesWhen(agent, ctx.agentState(agent))}`;
}

export function applyEffortChange(
  agent: AgentEntry,
  level: string,
  ctx: Pick<WorkspaceCommandContext, "modelOptions" | "notifyAgentUpdated">,
): string | undefined {
  const model = agent.info.model;
  const options = ctx.modelOptions();
  const unavailable = effortAvailabilityProblem(agent, model, options);
  if (unavailable) return unavailable;
  const levels = agentEffortLevels(agent, model, options)!;
  if (!levels.includes(level)) {
    const current = agent.session.getState().config.effort;
    const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");
    return `Invalid effort level \`${level}\` for ${model}. Available: ${levelList}`;
  }
  if (!agent.session.setEffort) {
    return `**${agent.info.name}** does not support changing the effort level.`;
  }
  agent.session.setEffort(level);
  ctx.notifyAgentUpdated(agent);
  return undefined;
}

export function appliesWhen(agent: AgentEntry, state: RunState): string {
  return agent.session.optionsPending && state === "waiting"
    ? `Applies once **${agent.info.name}** has no background work.`
    : "Applies from the next message.";
}

export function formatContextUsage(
  context: ContextUsage | null | undefined,
  model: string,
): string {
  const lines = ["## Context Usage", `**Model:** ${model}`];
  if (context === undefined) return [...lines, "**Occupancy:** Empty"].join("\n");
  if (context === null) return [...lines, "**Occupancy:** Unknown"].join("\n");
  const { tokens, window, estimated } = context;
  const pct = (tokens / window) * 100;
  lines.push(
    `**Tokens${estimated ? " (estimate)" : ""}:** ${(tokens / 1000).toFixed(1)}k / ${(window / 1000).toFixed(1)}k ${renderBar(pct)} ${pct.toFixed(1)}%`,
  );
  return lines.join("\n");
}

function renderBar(pct: number): string {
  const filled = Math.max(0, Math.min(20, Math.round(pct / 5)));
  return "█".repeat(filled) + "░".repeat(20 - filled);
}

export const globalCommands: CommandInfo[] = [
  {
    name: "effort",
    description: "Show or set the model reasoning effort level",
    argumentHint: "[low|medium|high|xhigh|max|ultra]",
  },
  {
    name: "model",
    description: "Show or switch the agent's model; the conversation carries over",
    argumentHint: "[model id]",
  },
  {
    name: "fast",
    description: "Toggle fast mode (quicker responses, higher usage)",
    argumentHint: "[on|off|duration|reset]",
  },
  {
    name: "goal",
    description: "Set, show, or clear a Codex goal the agent keeps working toward",
    argumentHint: "[objective|show|clear]",
  },
  { name: "context", description: "Show context window usage", argumentHint: "" },
  { name: "usage", description: "Show session token usage and cost", argumentHint: "" },
].map((command): CommandInfo => ({ ...command, source: "panel" }));
