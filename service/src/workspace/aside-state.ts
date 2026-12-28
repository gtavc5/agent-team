import {
  clipAsidePreview,
  computeAsideSummary,
  type AsideSummary,
  type AsideSummaryAgent,
} from "../../../shared/aside";
import type { AsideInfo, AsideState, ForwardRef, Message, MessageQuote } from "./types";

export function asideForwardRef(
  quote: MessageQuote,
  sources: NonNullable<MessageQuote["sources"]>,
): ForwardRef {
  return {
    messageId: quote.messageId || sources[0].messageId,
    ...(quote.workspaceId && { workspaceId: quote.workspaceId }),
    ...(quote.asideId && { asideId: quote.asideId }),
    ...(quote.anchorMessageId && { anchorMessageId: quote.anchorMessageId }),
    sources: sources.map((s) => ({
      agentName: s.agentName,
      ...(s.agentAvatar !== undefined && { agentAvatar: s.agentAvatar }),
      messageId: s.messageId,
      ...(s.contextMode !== undefined && { contextMode: s.contextMode }),
    })),
    fromAgent: sources.length === 1 ? sources[0].agentName : "Aside",
    fromAvatar: sources[0]?.agentAvatar ?? "",
    preview:
      sources.length === 1
        ? clipAsidePreview(sources[0].content, 80)
        : sources.map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 60)}`).join(" | "),
  };
}

/**
 * Strips legacy display-only `readOnlyEnforcement` metadata from persisted advisor records.
 */
export function normalizeAsideState(aside?: AsideState): AsideState | undefined {
  if (!aside) return undefined;
  const { parentWorkspaceId, anchorMessageId, anchor, advisors, summary } = aside;
  let normalized: AsideState = { parentWorkspaceId, anchorMessageId, anchor, advisors, summary };
  for (const [id, advisor] of Object.entries(normalized.advisors)) {
    if ("readOnlyEnforcement" in advisor) {
      const { readOnlyEnforcement: _legacyEnforcement, ...rest } = advisor;
      normalized = { ...normalized, advisors: { ...normalized.advisors, [id]: rest } };
    }
  }
  return normalized;
}

export function resolveAsideSummary(
  aside: AsideState,
  messages: Message[],
  messagesLoaded: boolean,
  cachedSummary: AsideSummary | undefined,
  agents: AsideSummaryAgent[],
): AsideSummary | undefined {
  const raw = messagesLoaded
    ? computeAsideSummary(messages, agents)
    : (cachedSummary ?? aside.summary);
  if (!raw) return undefined;
  return {
    ...raw,
    lastReplyByModel: raw.lastReplyByModel ?? {},
  };
}

export function projectAsideInfo(
  aside: AsideState | undefined,
  messages: Message[],
  messagesLoaded: boolean,
  cachedSummary: AsideSummary | undefined,
  agents: AsideSummaryAgent[],
): AsideInfo | undefined {
  if (!aside) return undefined;
  const summary = resolveAsideSummary(aside, messages, messagesLoaded, cachedSummary, agents);
  const { summary: _persistedSummary, ...asideState } = aside;
  return {
    ...asideState,
    turnCount: summary?.turnCount ?? 0,
    topicPreview: summary?.topicPreview,
    latestPreview: summary?.latestPreview ?? "",
    lastReplyByAdvisor: summary?.lastReplyByAdvisor ?? {},
    lastReplyByModel: summary?.lastReplyByModel ?? {},
  };
}

export function persistAsideState(
  aside: AsideState | undefined,
  messages: Message[],
  messagesLoaded: boolean,
  cachedSummary: AsideSummary | undefined,
  agents: AsideSummaryAgent[],
): AsideState | undefined {
  if (!aside) return undefined;
  const summary = resolveAsideSummary(aside, messages, messagesLoaded, cachedSummary, agents);
  return {
    ...aside,
    ...(summary ? { summary } : undefined),
  };
}
