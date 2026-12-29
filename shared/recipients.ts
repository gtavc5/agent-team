import { agentMentions } from "./mentions";
import type { WireMessage } from "./workspace-types";

type Participant = { id: string; name: string; isDefault?: boolean };
type Row = Pick<
  WireMessage,
  | "id"
  | "kind"
  | "agentId"
  | "content"
  | "replyTo"
  | "from"
  | "localCommand"
  | "triggerId"
  | "to"
  | "queuedFor"
>;

export function recipientOf(row: Row, messages: readonly Row[]) {
  return (
    row.to ??
    row.queuedFor ??
    messages.find((m) => m.kind === "agent" && m.replyTo === row.id)?.agentId
  );
}

// Only suggest a switch for a distinctive identifier or multiple shared words.
// Bound both sides of the comparison: this runs on each keystroke.
function suggest<T extends Participant>(
  text: string,
  messages: readonly Row[],
  agents: readonly T[],
) {
  const words = (s: string) => s.toLowerCase().match(/[a-z_][a-z0-9_.-]{2,}/g) ?? [];
  const tokens = new Set(words(text.slice(-1024)));
  if (!tokens.size || (tokens.size === 1 && !/[._]/.test(text))) return;
  const ranked = agents
    .map((agent) => {
      const recent = new Set<string>();
      let replies = 0;
      for (let i = messages.length - 1; i >= 0 && replies < 2; i--) {
        const m = messages[i];
        if (m.kind !== "agent" || m.agentId !== agent.id || m.localCommand) continue;
        for (const word of words(m.content.slice(-4096))) recent.add(word);
        replies++;
      }
      let score = 0;
      for (const word of tokens) if (recent.has(word)) score += /[._]/.test(word) ? 2 : 1;
      return { agent, score };
    })
    .sort((a, b) => b.score - a.score);
  if (ranked[0].score >= Math.max(2, ranked[1].score * 2)) return ranked[0].agent;
}

export function resolveRecipient<T extends Participant>(
  { agents, messages }: { agents: readonly T[]; messages: readonly Row[] },
  text: string,
  targetAgentId: string | null,
  quote?: { agentId?: string | null; anchorMessageId?: string },
  dismissed = false,
) {
  const matches = agentMentions(text, agents);
  const mentions = [...new Set(matches.map((m) => m.agent))];
  const byId = (id: string | null | undefined) => agents.find((a) => a.id === id);
  let previous: T | undefined;
  for (let i = messages.length - 1; agents.length > 1 && i >= 0; i--) {
    const row = messages[i];
    if (row.kind !== "user" || row.from || row.localCommand || row.triggerId) continue;
    previous = byId(recipientOf(row, messages));
    break;
  }
  const resting = previous ?? agents.find((a) => a.isDefault) ?? agents[0];
  let target = resting;
  let locked = false;
  let suggestion: T | undefined;
  if (mentions.length) target = mentions[0];
  else if (agents.length > 1) {
    const lock = byId(targetAgentId);
    const start = text.trimStart();
    const named = agents
      .filter(({ name }) => {
        const label = name.trim();
        return (
          label &&
          /[，,:：]/.test(start[label.length] ?? "") &&
          start.slice(0, label.length).toLowerCase() === label.toLowerCase()
        );
      })
      .sort((a, b) => b.name.length - a.name.length)[0];
    const anchor =
      !dismissed && quote?.anchorMessageId
        ? byId(messages.find((m) => m.id === quote.anchorMessageId && m.kind === "agent")?.agentId)
        : undefined;
    target = lock ?? named ?? anchor ?? resting;
    locked = !!lock || (!named && target !== resting);
    if (!lock && !named && !anchor && !dismissed) {
      const candidate = byId(quote?.agentId) ?? suggest(text, messages, agents);
      if (candidate !== resting) suggestion = candidate;
    }
  }
  return { target, locked, suggestion, mentions, leading: matches[0] };
}
