import { projectAsideDisplayItems, type AsideState } from "../../../shared/aside";
import type { AgentInfo, Message } from "./types";

const SETTLED_AGENT_STATUSES = new Set(["done", "error", "outcome_unknown"]);

function collectRepliedInputIds(messages: readonly Message[]): Set<string> {
  const replied = new Set<string>();
  for (const m of messages) {
    if (m.kind === "agent" && m.replyTo) {
      replied.add(m.replyTo);
    }
  }
  return replied;
}

function isAcceptedInput(m: Message, repliedInputIds: ReadonlySet<string>): boolean {
  return m.status === "done" || repliedInputIds.has(m.id);
}

function collectRepliedInputIdsByAgent(messages: readonly Message[], agentId: string): Set<string> {
  const replied = new Set<string>();
  for (const m of messages) {
    if (m.kind === "agent" && m.agentId === agentId && m.replyTo) {
      replied.add(m.replyTo);
    }
  }
  return replied;
}

function isTargetUserMessage(
  m: Message,
  agentId: string,
  repliedByAgent: ReadonlySet<string>,
): boolean {
  return m.queuedFor === agentId || repliedByAgent.has(m.id);
}

/**
 * Derives what `agentId` has already seen strictly from persisted rows:
 * union of `input.aside.included` over `agentId`'s accepted user inputs
 * (produced a reply or reached `status === "done"`), plus `agentId`'s own
 * accepted inputs and replies. Rejected/cancelled/error/outcome_unknown
 * inputs without a reply do not mark items seen.
 */
export function computeSeenMessageIds(messages: readonly Message[], agentId: string): Set<string> {
  const repliedInputIds = collectRepliedInputIds(messages);
  const repliedByAgent = collectRepliedInputIdsByAgent(messages, agentId);
  const seen = new Set<string>();
  for (const m of messages) {
    if (m.kind === "user" && isTargetUserMessage(m, agentId, repliedByAgent)) {
      if (!isAcceptedInput(m, repliedInputIds)) continue;
      seen.add(m.id);
      if (m.aside?.included) {
        for (const id of m.aside.included) seen.add(id);
      }
      continue;
    }
    if (m.kind === "agent" && m.agentId === agentId) {
      seen.add(m.id);
    }
  }
  return seen;
}

export function hasAcceptedAsideTurn(messages: readonly Message[], agentId: string): boolean {
  const repliedInputIds = collectRepliedInputIds(messages);
  const repliedByAgent = collectRepliedInputIdsByAgent(messages, agentId);
  return messages.some(
    (m) =>
      (m.kind === "user" &&
        isTargetUserMessage(m, agentId, repliedByAgent) &&
        isAcceptedInput(m, repliedInputIds)) ||
      (m.kind === "agent" && m.agentId === agentId),
  );
}

export function countSettledVisibleTurns(messages: readonly Message[]): number {
  const repliedInputIds = collectRepliedInputIds(messages);
  let count = 0;
  for (const item of projectAsideDisplayItems(messages)) {
    if (item.kind === "user") {
      if (item.inputs.some((inp) => isAcceptedInput(inp, repliedInputIds))) count += 1;
    } else if (item.kind === "agent") {
      if (SETTLED_AGENT_STATUSES.has(item.message.status)) count += 1;
    }
  }
  return count;
}

function formatAnchorContext(aside: AsideState): string {
  const parts = ["[Anchored message context]:"];
  if (aside.anchor.replyToContent || aside.anchor.replyToImages?.length) {
    const replyLines: string[] = [];
    if (aside.anchor.replyToContent) replyLines.push(aside.anchor.replyToContent);
    if (aside.anchor.replyToImages?.length) {
      replyLines.push(
        `[Attached images: ${aside.anchor.replyToImages.map((img) => img.name).join(", ")}]`,
      );
    }
    parts.push(`User prompt:\n${replyLines.join("\n")}`);
  }
  const msgLines: string[] = [];
  if (aside.anchor.content) msgLines.push(aside.anchor.content);
  if (aside.anchor.images?.length) {
    msgLines.push(`[Attached images: ${aside.anchor.images.map((img) => img.name).join(", ")}]`);
  }
  parts.push(`${aside.anchor.author}:\n${msgLines.join("\n")}`);
  return parts.join("\n\n");
}

function advisorLabel(agents: ReadonlyMap<string, AgentInfo>, agentId: string | null): string {
  if (!agentId) return "Advisor";
  return agents.get(agentId)?.name ?? "Advisor";
}

export function buildAsidePrompt(opts: {
  aside: AsideState;
  messages: readonly Message[];
  agents: ReadonlyMap<string, AgentInfo>;
  targetAgentId: string;
  userText: string;
  carryForwardReply?: { content: string; timestamp: number };
}): { prompt: string; included: string[] } {
  const { aside, messages, agents, targetAgentId, userText, carryForwardReply } = opts;
  const repliedInputIds = collectRepliedInputIds(messages);
  const repliedByAgent = collectRepliedInputIdsByAgent(messages, targetAgentId);
  const firstPrompt = !hasAcceptedAsideTurn(messages, targetAgentId);
  const seen = firstPrompt ? undefined : computeSeenMessageIds(messages, targetAgentId);

  const included: string[] = [];
  const turnBlocks: string[] = [];
  const streamingNames: string[] = [];
  const streamingSeen = new Set<string>();

  for (const item of projectAsideDisplayItems(messages)) {
    if (item.kind === "divider") continue;
    if (item.kind === "user") {
      if (!item.inputs.some((inp) => isAcceptedInput(inp, repliedInputIds))) continue;
      if (item.inputs.every((inp) => isTargetUserMessage(inp, targetAgentId, repliedByAgent)))
        continue;
      if (seen && item.inputs.some((inp) => seen.has(inp.id))) continue;
      included.push(item.primary.id);
      turnBlocks.push(`You:\n${item.primary.content}`);
      continue;
    }
    const reply = item.message;
    if (reply.agentId === targetAgentId) continue;
    if (reply.status === "streaming") {
      const name = advisorLabel(agents, reply.agentId);
      const key = reply.agentId ?? name;
      if (!streamingSeen.has(key)) {
        streamingSeen.add(key);
        streamingNames.push(name);
      }
      continue;
    }
    if (!SETTLED_AGENT_STATUSES.has(reply.status) || !reply.content.trim()) continue;
    if (seen?.has(reply.id)) continue;
    included.push(reply.id);
    turnBlocks.push(`${advisorLabel(agents, reply.agentId)}:\n${reply.content}`);
  }

  const sections: string[] = [];
  if (firstPrompt) {
    if (carryForwardReply?.content.trim()) {
      sections.push(
        `[Prior aside conclusion (your own previous reply)]:\n${carryForwardReply.content}`,
      );
    }
    sections.push(formatAnchorContext(aside));
    if (turnBlocks.length) {
      sections.push(`[Aside discussion so far]:\n${turnBlocks.join("\n\n")}`);
    }
  } else if (turnBlocks.length) {
    sections.push(`[New aside turns since your last reply]:\n${turnBlocks.join("\n\n")}`);
  }

  for (const name of streamingNames) {
    sections.push(`(${name} still replying — omitted)`);
  }
  if (userText.trim()) {
    sections.push(userText);
  }

  return { prompt: sections.join("\n\n"), included };
}

export function formatAsideTranscriptForHandoff(
  aside: AsideState,
  messages: readonly Message[],
  agents: ReadonlyMap<string, AgentInfo>,
): string {
  const repliedInputIds = collectRepliedInputIds(messages);
  const sections: string[] = [formatAnchorContext(aside)];
  const turns: string[] = [];

  for (const item of projectAsideDisplayItems(messages)) {
    if (item.kind === "divider") continue;
    if (item.kind === "user") {
      if (!item.inputs.some((inp) => isAcceptedInput(inp, repliedInputIds))) continue;
      turns.push(`You:\n${item.primary.content}`);
      continue;
    }
    const reply = item.message;
    if (!SETTLED_AGENT_STATUSES.has(reply.status) || !reply.content.trim()) continue;
    turns.push(`${advisorLabel(agents, reply.agentId)}:\n${reply.content}`);
  }

  if (turns.length) {
    sections.push(`[Aside discussion]:\n${turns.join("\n\n")}`);
  }
  return sections.join("\n\n");
}
