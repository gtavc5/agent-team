import { sharedGeminiSlug } from "../../../shared/models";
import { isChineseLanguage } from "../config/i18n";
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
import type {
  CommandInfo,
  ContextUsage,
  RunState,
  SessionConfig,
  SessionState,
} from "../session/types";
import type { AgentEntry, Message } from "./types";

export const NO_ACTIVE_SESSION = "No active session — send a message first to start a session.";
export const NO_ACTIVE_SESSION_ZH = "当前没有活跃会话——请先发送一条消息以启动会话。";

function noActiveSession(zh: boolean): string {
  return zh ? NO_ACTIVE_SESSION_ZH : NO_ACTIVE_SESSION;
}

export type CommandOutcome = string | { forward: string } | null;

export interface WorkspaceCommandContext {
  userLanguage?(): string | undefined;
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
  return /^\/fast(?: |$)|^\/(?:model|effort) +\S/.test(text);
}

// A slash command handled here answers locally; other commands go to the backend.
export function tryHandleCommand(
  text: string,
  agent: AgentEntry,
  ctx: WorkspaceCommandContext,
): CommandOutcome | Promise<string> {
  const zh = isChineseLanguage(ctx.userLanguage?.());
  if (hasCompactArguments(text)) {
    const state = agent.session.getState();
    const backend = state.config.backend ?? backendForModel(agent.info.model);
    if (backend === "codex") throw new Error(CODEX_COMPACT_ARGS_ERROR);
  }
  if (text === "/usage" || text === "/cost") {
    const u = agent.session.usage;
    const summary =
      !u.turns && !u.input_tokens && !u.output_tokens
        ? noActiveSession(zh)
        : [
            zh ? "## 会话用量" : "## Session Usage",
            `${zh ? "**输入：**" : "**Input:**"} ${u.input_tokens} tokens`,
            `${zh ? "**输出：**" : "**Output:**"} ${u.output_tokens} tokens`,
            `${zh ? "**缓存读取：**" : "**Cache read:**"} ${u.cache_read_tokens} tokens`,
            ...(u.cost_usd == null
              ? []
              : [`${zh ? "**费用：**" : "**Cost:**"} $${u.cost_usd.toFixed(4)}`]),
          ].join("\n");
    return (
      agent.session.getUsageInfo?.().then((data) => (data ? formatUsageInfo(data, zh) : summary)) ??
      summary
    );
  }
  if (text === "/context") {
    return formatContextUsage(ctx.lastContext(agent), agent.info.model, zh);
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
  ctx: Pick<WorkspaceCommandContext, "notifyAgentUpdated" | "userLanguage">,
): CommandOutcome {
  const zh = isChineseLanguage(ctx.userLanguage?.());
  const name = agent.info.name;
  const state = agent.session.getState();
  const backend = state.config.backend ?? backendForModel(agent.info.model);
  if (backend !== "codex" || !agent.session.setGoal) {
    return zh
      ? `**${name}**（${agent.info.model}）不支持目标设置（仅 Codex 支持）。`
      : `**${name}** (${agent.info.model}) does not support goals; they are a Codex feature.`;
  }
  const current = state.config.goal ?? null;
  if (arg === "" || arg.toLowerCase() === "show") {
    if (zh) {
      return current
        ? `**${name}** 当前正在推进的目标：\n\n> ${current.replace(/\n/g, "\n> ")}\n\n使用 \`/goal <objective>\` 替换目标，或使用 \`/goal clear\` 结束目标。`
        : `**${name}** 当前没有活跃目标。使用 \`/goal <objective>\` 设置一个目标。`;
    }
    return current
      ? `**${name}** is pursuing the goal:\n\n> ${current.replace(/\n/g, "\n> ")}\n\nUse \`/goal <objective>\` to replace it or \`/goal clear\` to end it.`
      : `**${name}** has no active goal. Use \`/goal <objective>\` to set one.`;
  }
  if (arg.toLowerCase() === "clear") {
    if (!current) return zh ? `**${name}** 当前没有活跃目标。` : `**${name}** has no active goal.`;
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
  ctx: Pick<WorkspaceCommandContext, "agentState" | "notifyAgentUpdated" | "userLanguage">,
): string {
  const zh = isChineseLanguage(ctx.userLanguage?.());
  const model = agent.info.model;
  const name = agent.info.name;
  if (!supportsFastMode(model) || !agent.session.setFastMode) {
    return zh
      ? `**${name}**（${model}）不支持快速模式。`
      : `**${name}** (${model}) does not support fast mode.`;
  }
  const current = Boolean(agent.session.getState().config.fast);
  const want = arg === "" ? !current : arg.toLowerCase();
  if (want !== true && want !== false && want !== "on" && want !== "off") {
    return zh
      ? `用法：\`/fast [on|off]\` —— **${name}** 当前的快速模式为 **${current ? "开启" : "关闭"}**。`
      : `Usage: \`/fast [on|off]\` — fast mode in this session for **${name}** is currently **${current ? "on" : "off"}**.`;
  }
  const on = want === true || want === "on";
  if (on === current) {
    return zh
      ? `**${name}** 的快速模式已是 **${on ? "开启" : "关闭"}** 状态。`
      : `Fast mode in this session for **${name}** is already **${on ? "on" : "off"}**.`;
  }
  agent.session.setFastMode(on);
  ctx.notifyAgentUpdated(agent);
  if (zh) {
    const cost = on ? "响应更快，消耗更高。" : "";
    return `**${name}** 的快速模式已 **${on ? "开启" : "关闭"}**。${cost}${appliesWhen(agent, ctx.agentState(agent), true)}`;
  }
  const cost = on ? " Faster responses at higher usage." : "";
  return `Fast mode in this session for **${name}** turned **${on ? "on" : "off"}**.${cost} ${appliesWhen(agent, ctx.agentState(agent), false)}`;
}

export function handleModelCommand(
  arg: string,
  agent: AgentEntry,
  ctx: WorkspaceCommandContext,
): string {
  const zh = isChineseLanguage(ctx.userLanguage?.());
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
  const selection = zh
    ? `已为 **${name}** 选择 **${label(current)}**（\`${current}\`）。${pending ? "Pi 设置待生效。" : "从下一条消息开始生效。"}`
    : `**${label(current)}** (\`${current}\`) is selected for **${name}**. ${pending ? "Pi settings are pending." : "Applies from the next message."}`;
  if (!arg) {
    const choiceList = choices
      .map((m) => (m.id === current ? `**${m.id}**` : `\`${m.id}\``))
      .join(" · ");
    if (zh) {
      return [
        pending || unconfirmed
          ? selection
          : `**${name}** 当前使用 **${label(current)}**（\`${current}\`）。`,
        `可用模型：${choiceList}`,
        "",
        canSwitchBackend
          ? "使用 `/model <id>` 切换模型（首轮对话前也支持跨后端切换）。"
          : "使用 `/model <id>` 切换模型，对话上下文会保留。",
      ].join("\n");
    }
    return [
      pending || unconfirmed
        ? selection
        : `**${name}** runs on **${label(current)}** (\`${current}\`).`,
      `Available: ${choiceList}`,
      "",
      canSwitchBackend
        ? "Use `/model <id>` to switch, including to another backend before the first turn."
        : "Use `/model <id>` to switch; the conversation carries over.",
    ].join("\n");
  }
  const next = arg;
  if (next === current && (pending || unconfirmed)) return selection;
  if (next === current) {
    return zh
      ? `**${name}** 当前已在使用 **${label(current)}**。`
      : `**${name}** already runs on **${label(current)}**.`;
  }
  const target = catalog.find((m) => m.id === next);
  const nextBackend = target?.backend ?? backendForModel(next);
  const crossesBackend = backend !== nextBackend;
  if (crossesBackend && !canSwitchBackend) {
    if (zh) {
      const [kind, of] = {
        pi: ["Pi 会话", "Pi"],
        codex: ["Codex 对话", "Codex"],
      }[backend];
      return `**${name}** 无法切换到 \`${next}\`：${kind}只能继续使用 ${of} 模型。`;
    }
    const [kind, of] = {
      pi: ["Pi session", "Pi"],
      codex: ["Codex thread", "Codex"],
    }[backend];
    return `**${name}** cannot move to \`${next}\`: a ${kind} continues only on a ${of} model.`;
  }
  if (crossesBackend && !target) {
    return zh ? `\`${next}\` 不在模型列表中。` : `\`${next}\` is not in the model list.`;
  }
  if (!crossesBackend && !agent.session.setModel) {
    return zh
      ? `**${name}** 不支持切换模型；请改用添加使用 \`${next}\` 的新 Agent。`
      : `**${name}** cannot switch models; add an agent on \`${next}\` instead.`;
  }

  const declared = crossesBackend
    ? effortLevelsForModel(next, catalog)
    : agentEffortLevels(agent, next, configuredOptions);
  const effort = state.config.effort;
  const fallback = target?.effort ?? target?.defaultEffort ?? defaultEffortForModel(next);
  const keep =
    effort && declared?.includes(effort)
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
  const known = choices.some((m) => m.id === next);
  const applies = appliesWhen(agent, ctx.agentState(agent), zh);
  if (zh) {
    return [
      nextBackend === "pi" && agent.session.optionsPending
        ? `已为 **${name}** 选择 **${label(next)}**。${applies}`
        : `**${name}** 已从 ${label(current)} 切换到 **${label(next)}**${crossesBackend ? "。" : "（对话上下文保留）。"}${applies}`,
      ...(known
        ? []
        : ["", `\`${next}\` 不在模型列表中：若 CLI 无法识别该模型，下一轮对话将失败。`]),
    ].join("\n");
  }
  return [
    nextBackend === "pi" && agent.session.optionsPending
      ? `Selected **${label(next)}** for **${name}**. ${applies}`
      : `**${name}** moves from ${label(current)} to **${label(next)}**${crossesBackend ? "." : "; the conversation carries over."} ${applies}`,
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
  zh = false,
): string | undefined {
  const levels = agentEffortLevels(agent, model, modelOptions);
  if (!levels) {
    return zh
      ? `${model} 的推理强度档位尚未就绪。`
      : `Effort levels for ${model} are not yet known.`;
  }
  if (levels.length === 0) {
    return zh
      ? `**${agent.info.name}**（${model}）不支持调节推理强度。`
      : `**${agent.info.name}** (${model}) does not support effort levels.`;
  }
  return undefined;
}

export function handleEffortCommand(
  arg: string,
  agent: AgentEntry,
  ctx: Pick<
    WorkspaceCommandContext,
    "agentState" | "modelOptions" | "notifyAgentUpdated" | "userLanguage"
  >,
): string {
  const zh = isChineseLanguage(ctx.userLanguage?.());
  const model = agent.info.model;
  const options = ctx.modelOptions();
  const unavailable = effortAvailabilityProblem(agent, model, options, zh);
  if (unavailable) return unavailable;
  const levels = agentEffortLevels(agent, model, options)!;

  const current = agent.session.getState().config.effort;
  const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");

  if (!arg) {
    if (zh) {
      return [
        `**${agent.info.name}**（${model}）`,
        `当前推理强度：${current ?? "*（默认）*"}`,
        `可用档位：${levelList}`,
        "",
        "使用 `/effort <level>` 修改推理强度。",
      ].join("\n");
    }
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
    return zh
      ? `${model} 不支持推理强度 \`${arg}\`。可用档位：${levelList}`
      : `Invalid effort level \`${arg}\` for ${model}. Available: ${levelList}`;
  }
  if (level === current) {
    return zh
      ? `**${agent.info.name}** 的推理强度已是 **${level}**。`
      : `Effort for **${agent.info.name}** is already **${level}**.`;
  }
  const problem = applyEffortChange(agent, level, ctx);
  if (problem) return problem;
  if (zh) {
    return `**${agent.info.name}** 的推理强度已设为 **${level}**${current ? `（原为 ${current}）` : ""}。${appliesWhen(agent, ctx.agentState(agent), true)}`;
  }
  return `Effort for **${agent.info.name}** set to **${level}**${current ? ` (was ${current})` : ""}. ${appliesWhen(agent, ctx.agentState(agent), false)}`;
}

export function applyEffortChange(
  agent: AgentEntry,
  level: string,
  ctx: Pick<WorkspaceCommandContext, "modelOptions" | "notifyAgentUpdated" | "userLanguage">,
): string | undefined {
  const zh = isChineseLanguage(ctx.userLanguage?.());
  const model = agent.info.model;
  const options = ctx.modelOptions();
  const unavailable = effortAvailabilityProblem(agent, model, options, zh);
  if (unavailable) return unavailable;
  const levels = agentEffortLevels(agent, model, options)!;
  if (!levels.includes(level)) {
    const current = agent.session.getState().config.effort;
    const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");
    return zh
      ? `${model} 不支持推理强度 \`${level}\`。可用档位：${levelList}`
      : `Invalid effort level \`${level}\` for ${model}. Available: ${levelList}`;
  }
  if (!agent.session.setEffort) {
    return zh
      ? `**${agent.info.name}** 不支持修改推理强度。`
      : `**${agent.info.name}** does not support changing the effort level.`;
  }
  agent.session.setEffort(level);
  ctx.notifyAgentUpdated(agent);
  return undefined;
}

export function appliesWhen(agent: AgentEntry, state: RunState, zh = false): string {
  if (agent.session.optionsPending && state === "waiting") {
    return zh
      ? `将在 **${agent.info.name}** 完成当前后台任务后生效。`
      : `Applies once **${agent.info.name}** has no background work.`;
  }
  return zh ? "从下一条消息开始生效。" : "Applies from the next message.";
}

export function isLegacyLocalCommandReply(input: Message | undefined, reply: Message): boolean {
  if (
    input?.kind !== "user" ||
    input.from ||
    input.status !== "done" ||
    reply.status !== "done" ||
    !reply.turnId ||
    reply.events?.length !== 0
  )
    return false;
  const prompt = input.content.replace(/(?:^|\s)@\S+\s*/, " ").trim();
  const hasArgs = (name: string) => prompt === name || prompt.startsWith(`${name} `);
  // Older local commands wrote adjacent user/reply pairs with no localCommand marker.
  if (hasArgs("/model"))
    return /^\*\*.*\*\* (?:runs on|already runs on|moves from|cannot move to|cannot switch models)\b/.test(
      reply.content,
    );
  if (hasArgs("/effort"))
    return /^(?:Effort (?:levels for|for)|Invalid effort level|\*\*[^\n]+(?:does not support|\nEffort:))/.test(
      reply.content,
    );
  if (hasArgs("/fast"))
    return /^(?:Fast mode (?:in this session )?for |Usage: `\/fast|\*\*.*\*\* .*does not support fast mode)/.test(
      reply.content,
    );
  if (prompt === "/usage" || prompt === "/cost")
    return (
      reply.content.startsWith("## Session Usage") ||
      reply.content.startsWith("## 会话用量") ||
      reply.content === NO_ACTIVE_SESSION ||
      reply.content === NO_ACTIVE_SESSION_ZH
    );
  if (prompt === "/context")
    return (
      reply.content.startsWith("## Context Usage") ||
      reply.content.startsWith("## 上下文占用") ||
      reply.content === NO_ACTIVE_SESSION ||
      reply.content === NO_ACTIVE_SESSION_ZH
    );
  return (
    hasArgs("/goal") &&
    /^(?:\/goal is disabled\.|\*\*.*\*\* (?:is pursuing the goal:|has no active goal\.|.*does not support goals))/.test(
      reply.content,
    )
  );
}

export function formatUsageInfo(data: Record<string, unknown>, zh = false): string {
  const lines: string[] = [zh ? "## 会话用量" : "## Session Usage"];

  const session = data.session as Record<string, unknown> | undefined;
  if (session) {
    const cost = session.total_cost_usd as number | undefined;
    if (cost != null) {
      lines.push(
        zh ? `**会话费用：** $${cost.toFixed(4)}` : `**Session cost:** $${cost.toFixed(4)}`,
      );
    }
    const dur = session.total_duration_ms as number | undefined;
    if (dur != null) {
      lines.push(
        zh ? `**耗时：** ${Math.round(dur / 1000)} 秒` : `**Duration:** ${Math.round(dur / 1000)}s`,
      );
    }
    const added = session.total_lines_added as number | undefined;
    const removed = session.total_lines_removed as number | undefined;
    if (added != null || removed != null) {
      lines.push(
        zh
          ? `**代码行数：** +${added ?? 0} / -${removed ?? 0}`
          : `**Lines:** +${added ?? 0} / -${removed ?? 0}`,
      );
    }
  }

  const sub = data.subscription_type as string | undefined;
  if (sub) lines.push(zh ? `**订阅计划：** ${sub}` : `**Plan:** ${sub}`);

  const rl = data.rate_limits as Record<string, unknown> | undefined;
  if (rl) {
    lines.push("", zh ? "### 速率限制" : "### Rate Limits");
    for (const key of ["five_hour", "seven_day"] as const) {
      const w = rl[key] as Record<string, unknown> | undefined;
      if (!w) continue;
      const util = w.utilization as number;
      const resets = w.resets_at as string | undefined;
      const label = key === "five_hour" ? (zh ? "5 小时" : "5-hour") : zh ? "7 天" : "7-day";
      const bar = renderBar(util);
      const resetStr = resets
        ? zh
          ? `（${new Date(resets).toLocaleTimeString()} 重置）`
          : ` (resets ${new Date(resets).toLocaleTimeString()})`
        : "";
      lines.push(
        zh
          ? `**${label}：** ${bar} ${util.toFixed(1)}%${resetStr}`
          : `**${label}:** ${bar} ${util.toFixed(1)}%${resetStr}`,
      );
    }
  }

  return lines.join("\n");
}

export function formatContextUsage(
  context: ContextUsage | null | undefined,
  model: string,
  zh = false,
): string {
  const lines = zh
    ? ["## 上下文占用", `**模型：** ${model}`]
    : ["## Context Usage", `**Model:** ${model}`];
  if (context === undefined)
    return [...lines, zh ? "**占用：** 空" : "**Occupancy:** Empty"].join("\n");
  if (context === null)
    return [...lines, zh ? "**占用：** 未知" : "**Occupancy:** Unknown"].join("\n");
  const { tokens, window, estimated } = context;
  const pct = (tokens / window) * 100;
  lines.push(
    `${zh ? `**Tokens${estimated ? "（估算）" : ""}：**` : `**Tokens${estimated ? " (estimate)" : ""}:**`} ${(tokens / 1000).toFixed(1)}k / ${(window / 1000).toFixed(1)}k ${renderBar(pct)} ${pct.toFixed(1)}%`,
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
    argumentHint: "[on|off]",
  },
  {
    name: "goal",
    description: "Set, show, or clear a Codex goal the agent keeps working toward",
    argumentHint: "[objective|show|clear]",
  },
  { name: "context", description: "Show context window usage", argumentHint: "" },
  { name: "usage", description: "Show session token usage and cost", argumentHint: "" },
].map((command): CommandInfo => ({ ...command, source: "panel" }));

const chineseGlobalCommands: Record<string, [description: string, argumentHint?: string]> = {
  effort: ["查看或设置模型推理强度"],
  model: ["查看或切换当前 Agent 的模型（保留对话上下文）", "[模型 ID]"],
  fast: ["切换快速模式（响应更快，消耗更高）"],
  goal: ["设置、查看或清除 Codex Agent 持续推进的目标"],
  context: ["查看上下文窗口占用情况"],
  usage: ["查看当前会话的 Token 用量与费用"],
};

export function commandsForLanguage(language?: string): CommandInfo[] {
  if (!isChineseLanguage(language)) return globalCommands;
  return globalCommands.map((command) => {
    const localized = chineseGlobalCommands[command.name];
    return localized
      ? {
          ...command,
          description: localized[0],
          argumentHint: localized[1] ?? command.argumentHint,
        }
      : command;
  });
}
