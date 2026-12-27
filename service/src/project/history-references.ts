import { historyKey } from "../session/acp/capabilities";
import { isContextClearedMessage, isInterruptedMessage, type Message } from "../workspace/types";
import type { ProjectHost } from "./host";
import type { Workspace } from "../workspace/workspace";

function* parts(m: Message, sizes?: Set<number>) {
  if (
    m.kind !== "agent" ||
    m.status !== "done" ||
    m.localCommand ||
    m.detail === "summary" ||
    isInterruptedMessage(m)
  )
    return;
  if (m.content && (!sizes || sizes.has(m.content.length)))
    yield { text: m.content, key: historyKey(m.content) };
  for (const e of m.events ?? []) {
    if (
      e.kind !== "tool_use" ||
      !e.toolUseId ||
      !e.toolResult ||
      e.toolResultIsError ||
      (sizes && !sizes.has(e.toolResult.length))
    )
      continue;
    yield { text: e.toolResult, key: historyKey(e.toolResult, e.toolUseId) };
  }
}

// Search only the epoch copied into this agent's Pi branch. A later clear in
// the parent cannot move the fork's anchor. A clear in the child severs it.
export function historyReferences(
  host: ProjectHost,
  w: Workspace,
  agentId: string,
  keys: string[],
) {
  if (!keys.length) return {};
  const sizes = new Set(keys.map((key) => Number.parseInt(key, 10)));
  const wanted = new Set(keys);
  const found = new Map<string, string>();
  const advisor = w.aside?.advisors[agentId];
  const origin = advisor?.forkedFrom;
  if (
    w.aside &&
    (advisor?.contextMode !== "fork" ||
      !origin ||
      origin.workspaceId !== w.aside.parentWorkspaceId ||
      origin.messageId !== w.aside.anchorMessageId ||
      w.agents.get(agentId)?.clearCount ||
      w.messages.some((m) => m.agentId === agentId && isContextClearedMessage(m)))
  )
    return {};
  const source = origin ? host.workspace(origin.workspaceId) : w;
  if (!source || source.projectLink?.isolated || !source.projectLink || !host.loadWorkspace(source))
    return {};
  const author = origin?.agentId ?? agentId;
  const anchorId = origin?.messageId;
  const all = source.getMessages();
  const end = anchorId
    ? all.findIndex(
        (m) =>
          m.id === anchorId && m.agentId === author && m.kind === "agent" && m.status === "done",
      ) + 1
    : all.length;
  for (let i = end - 1; i >= 0; i--) {
    const m = all[i];
    if (m.agentId !== author) continue;
    if (isContextClearedMessage(m)) break;
    for (const { key } of parts(m, sizes)) {
      if (!wanted.has(key)) continue;
      found.set(key, found.has(key) ? "" : `${source.id}/${m.id}/${key}`);
    }
  }
  return Object.fromEntries([...found].filter(([, id]) => id));
}

export function readHistoryPart(w: Workspace, messageId: string, key: string) {
  const message = w.findMessage(messageId);
  const matches = message && [...parts(message)].filter((p) => p.key === key);
  if (matches?.length !== 1)
    throw new Error("Original reply or tool output is no longer available");
  return matches[0].text;
}
