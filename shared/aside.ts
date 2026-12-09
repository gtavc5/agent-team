export type ReadOnlyEnforcement = "hard" | "advisory";

export interface AsideAnchorSnapshot {
  messageId: string;
  author: string;
  content: string;
  replyToContent?: string;
  images?: Array<{ name: string; url: string }>;
  replyToImages?: Array<{ name: string; url: string }>;
}

export interface AsideAdvisorMeta {
  agentId: string;
  presetName?: string;
  readOnlyEnforcement: ReadOnlyEnforcement;
  carriedFromAsideId?: string;
  carriedFromMessageId?: string;
  carriedTimestamp?: number;
}

export interface AsidePromotion {
  agentId: string;
  agentName: string;
  agentAvatar: string;
  agentColor?: string;
  promotedAt: number;
}

export interface AsideAdvisorLastReply {
  messageId: string;
  agentId: string;
  agentName: string;
  model: string;
  agentAvatar?: string;
  agentColor?: string;
  timestamp: number;
  preview: string;
}

export interface AsideState {
  parentWorkspaceId: string;
  anchorMessageId: string;
  anchor: AsideAnchorSnapshot;
  collapsed?: boolean;
  advisors: Record<string, AsideAdvisorMeta>;
  promoted?: AsidePromotion;
  summary?: Pick<
    AsideInfo,
    "turnCount" | "latestPreview" | "lastReplyByAdvisor" | "lastReplyByModel"
  >;
}

export interface AsideInfo extends AsideState {
  turnCount: number;
  latestPreview: string;
  advisoryReadOnly: boolean;
  lastReplyByAdvisor: Record<string, AsideAdvisorLastReply>;
  lastReplyByModel: Record<string, AsideAdvisorLastReply>;
}

export interface AsideMessageMeta {
  fanout: string;
  index: number;
  included: string[];
}

export interface AsideDividerMeta {
  kind: "parallel" | "joined";
  advisorNames: string[];
  advisorIds: string[];
  priorCount?: number;
}

export interface AsideQuoteSource {
  workspaceId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  agentAvatar?: string;
  agentColor?: string;
  content: string;
}

export interface AsideForwardRefSource {
  agentName: string;
  agentAvatar?: string;
  messageId: string;
}

export interface AgentHandoffSeed {
  asideId: string;
  text: string;
  turnCount: number;
}

export interface AsideAdvisorSpec {
  name: string;
  model: string;
  avatar: string;
  color: string;
  effort?: string;
  account?: string;
  carryForward?: boolean;
}

export const READ_ONLY_PI_TOOLS = ["read", "grep", "find", "ls"] as const;

export const READ_ONLY_ADVISOR_INSTRUCTIONS = [
  "You are participating in a strictly read-only Message-Anchored Aside review room.",
  "Do NOT modify, create, or delete files, do NOT run mutating commands, and do NOT spawn writable subagents.",
  "Inspect the repository read-only as needed and give concise, grounded feedback.",
].join(" ");

export function isAdvisoryReadOnlyModel(model?: string): boolean {
  return typeof model === "string" && model.startsWith("antigravity-acp/");
}

export function readOnlyEnforcementFor(model?: string): ReadOnlyEnforcement {
  return isAdvisoryReadOnlyModel(model) ? "advisory" : "hard";
}

export function clipAsidePreview(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, Math.max(1, max - 1)) + "…";
}

export function formatBundleQuotePrompt(
  anchorPreview: string,
  sources: readonly AsideQuoteSource[],
  userText: string,
): string {
  const header = `[Aside review of "${clipAsidePreview(anchorPreview, 80)}"]`;
  const sections = sources.map((s) => `— ${s.agentName}:\n${s.content.trim()}`);
  const body = [header, ...sections].join("\n");
  const trimmed = userText.trim();
  return trimmed ? `${body}\n\n${trimmed}` : body;
}

export interface AsideSummaryMessage {
  id: string;
  kind: "user" | "agent" | "system";
  agentId: string | null;
  content: string;
  timestamp: number;
  status: string;
  localCommand?: boolean;
  aside?: AsideMessageMeta;
  asideDivider?: AsideDividerMeta;
}

export interface AsideSummaryAgent {
  id: string;
  name: string;
  model?: string;
  avatar?: string;
  color?: string;
}

const SETTLED_AGENT_STATUSES = new Set(["done", "error", "outcome_unknown"]);

/**
 * Counts visible turns (user fanout groups + settled agent replies, excluding
 * system dividers and local commands), finds the latest preview text, and maps
 * each advisor name and modelId to its latest settled reply.
 */
export function computeAsideSummary(
  messages: readonly AsideSummaryMessage[],
  agents: readonly AsideSummaryAgent[],
): Pick<AsideInfo, "turnCount" | "latestPreview" | "lastReplyByAdvisor" | "lastReplyByModel"> {
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const seenFanouts = new Set<string>();
  let turnCount = 0;
  let latestAgentPreview = "";
  let latestFallbackPreview = "";
  const lastReplyByAdvisor: Record<string, AsideAdvisorLastReply> = {};
  const lastReplyByModel: Record<string, AsideAdvisorLastReply> = {};

  for (const m of messages) {
    if (m.kind === "system" || m.asideDivider || m.localCommand) continue;
    if (m.kind === "user") {
      const fanout = m.aside?.fanout;
      if (fanout) {
        if (!seenFanouts.has(fanout)) {
          seenFanouts.add(fanout);
          turnCount += 1;
        }
      } else {
        turnCount += 1;
      }
      if (m.content.trim()) latestFallbackPreview = clipAsidePreview(m.content);
      continue;
    }
    if (m.kind === "agent") {
      if (m.content.trim()) latestFallbackPreview = clipAsidePreview(m.content);
      if (SETTLED_AGENT_STATUSES.has(m.status)) {
        turnCount += 1;
        if (m.content.trim()) {
          latestAgentPreview = clipAsidePreview(m.content);
          if (m.agentId) {
            const agent = agentById.get(m.agentId);
            if (agent) {
              const entry: AsideAdvisorLastReply = {
                messageId: m.id,
                agentId: m.agentId,
                agentName: agent.name,
                model: agent.model ?? "",
                ...(agent.avatar !== undefined ? { agentAvatar: agent.avatar } : undefined),
                ...(agent.color !== undefined ? { agentColor: agent.color } : undefined),
                timestamp: m.timestamp,
                preview: clipAsidePreview(m.content, 120),
              };
              lastReplyByAdvisor[agent.name] = entry;
              if (agent.model) {
                lastReplyByModel[agent.model] = entry;
              }
            }
          }
        }
      }
    }
  }

  return {
    turnCount,
    latestPreview: latestAgentPreview || latestFallbackPreview,
    lastReplyByAdvisor,
    lastReplyByModel,
  };
}

export type AsideDisplayItem<M> =
  | { kind: "divider"; id: string; message: M; divider: AsideDividerMeta }
  | { kind: "user"; id: string; fanout?: string; primary: M; inputs: M[] }
  | { kind: "agent"; id: string; message: M; fanout?: string; fanoutIndex?: number };

export interface AsideDisplayableMessage {
  id: string;
  kind: "user" | "agent" | "system";
  replyTo?: string;
  localCommand?: boolean;
  aside?: AsideMessageMeta;
  asideDivider?: AsideDividerMeta;
}

/**
 * Pure projection of persisted aside messages into chronological display items:
 * - Collapses user rows sharing the same `aside.fanout` into one visible `You` turn.
 * - Pins agent replies belonging to a `fanout` group in deterministic `aside.index`
 *   (selection/start) order immediately following their fanout `You` turn (and before
 *   any subsequent fanout/user turn or divider), so streaming and reconnect always
 *   show the exact same order regardless of which advisor finishes first.
 */
export function projectAsideDisplayItems<M extends AsideDisplayableMessage>(
  messages: readonly M[],
): AsideDisplayItem<M>[] {
  const inputById = new Map<string, M>();
  const fanoutInputs = new Map<string, M[]>();
  for (const m of messages) {
    if (m.kind === "user") {
      inputById.set(m.id, m);
      const fanout = m.aside?.fanout;
      if (fanout) {
        const list = fanoutInputs.get(fanout) ?? [];
        list.push(m);
        fanoutInputs.set(fanout, list);
      }
    }
  }
  for (const list of fanoutInputs.values()) {
    list.sort((a, b) => (a.aside?.index ?? 0) - (b.aside?.index ?? 0));
  }

  // Group replies by fanout id so they render immediately after their fanout user turn
  // in deterministic start/selection order.
  const fanoutReplies = new Map<string, Array<{ message: M; index: number; seq: number }>>();
  const claimedReplyIds = new Set<string>();
  messages.forEach((m, seq) => {
    if (m.kind !== "agent" || !m.replyTo) return;
    const input = inputById.get(m.replyTo);
    const fanout = input?.aside?.fanout;
    if (!fanout) return;
    claimedReplyIds.add(m.id);
    const list = fanoutReplies.get(fanout) ?? [];
    list.push({ message: m, index: input.aside?.index ?? 0, seq });
    fanoutReplies.set(fanout, list);
  });
  for (const list of fanoutReplies.values()) {
    list.sort((a, b) => a.index - b.index || a.seq - b.seq);
  }

  const emittedFanouts = new Set<string>();
  const items: AsideDisplayItem<M>[] = [];

  for (const m of messages) {
    if (m.asideDivider) {
      items.push({ kind: "divider", id: m.id, message: m, divider: m.asideDivider });
      continue;
    }
    if (m.kind === "system" || m.localCommand) continue;
    if (m.kind === "user") {
      const fanout = m.aside?.fanout;
      if (fanout) {
        if (emittedFanouts.has(fanout)) continue;
        emittedFanouts.add(fanout);
        const inputs = fanoutInputs.get(fanout) ?? [m];
        items.push({ kind: "user", id: inputs[0].id, fanout, primary: inputs[0], inputs });
        const replies = fanoutReplies.get(fanout) ?? [];
        for (const r of replies) {
          items.push({
            kind: "agent",
            id: r.message.id,
            message: r.message,
            fanout,
            fanoutIndex: r.index,
          });
        }
      } else {
        items.push({ kind: "user", id: m.id, primary: m, inputs: [m] });
      }
      continue;
    }
    if (m.kind === "agent") {
      if (claimedReplyIds.has(m.id)) continue;
      items.push({ kind: "agent", id: m.id, message: m });
    }
  }

  return items;
}
