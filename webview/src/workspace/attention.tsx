import { Icon, type IconName } from "../ui/Icon";
import { tWorkspace, useWorkspaceT, type WorkspaceMessageKey } from "../ui/i18n/workspace";
import { AgentAvatar } from "./avatar";
import { useCallback, useState } from "react";
import type { AgentInfo, UiDialogRequest } from "../domain/client";
import { dialogSessionId } from "../state/uiDialogs";
import { useServerSelector } from "../state/serverContext";

const dialogReasons = {
  questions: "Ask",
  confirm: "Confirm",
  select: "Select",
  input: "Input",
  editor: "Input",
} as const satisfies Record<UiDialogRequest["method"], string>;

export type Reason =
  (typeof dialogReasons)[keyof typeof dialogReasons] | "Failed" | "Missed" | "Review";

interface Need {
  id: string;
  name: string;
  context: string;
  agents: AgentInfo[];
  reasons: Reason[];
  failedAt?: number;
}

// Only user actions belong in Needs you. Lead review is a session status,
// even when it coexists with a question or a request for user review.
export function useAttention(activeWsId: string | null) {
  const [dismissed, setDismissed] = useState<Record<string, number>>({});
  const dismissFailure = useCallback((id: string, at: number) => {
    setDismissed((old) => ({ ...old, [id]: at }));
  }, []);
  const summary = useServerSelector(
    ({ workspaces, projects, pendingDialogs, asides }) => {
      const items: Need[] = [];
      let unread = 0;
      const owners = new Map(projects.map((p) => [p.id, p]));
      const requests = new Map<string, UiDialogRequest[]>();
      for (const dialog of pendingDialogs) {
        const id = dialogSessionId(dialog.workspaceId, asides);
        const group = requests.get(id);
        if (group) group.push(dialog);
        else requests.set(id, [dialog]);
      }
      for (const ws of workspaces) {
        const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
        if (ws.archivedAt != null || owner?.archivedAt != null) continue;
        if (ws.id !== activeWsId && ws.unread) unread++;
        const dialogs = requests.get(ws.id);
        const missed = ws.schedules?.filter((s) => s.status === "missed");
        const at = ws.lastMessageAt ?? ws.createdAt;
        const failed = ws.hasTerminalFailure && dismissed[ws.id] !== at;
        if (!dialogs && !missed?.length && !failed && !ws.needsReview) continue;
        const reasons: Reason[] = [...new Set(dialogs?.map((d) => dialogReasons[d.method]))];
        if (ws.needsReview) reasons.push("Review");
        if (failed) reasons.push("Failed");
        if (missed?.length) reasons.push("Missed");
        const agents = new Map<string, AgentInfo>();
        for (const d of dialogs ?? []) {
          const source = d.workspaceId === ws.id ? ws : asides.find((a) => a.id === d.workspaceId);
          const agent = source?.agents.find((a) => a.id === d.agentId);
          if (agent) agents.set(source?.aside ? `Aside · ${agent.name}` : agent.name, agent);
        }
        for (const schedule of missed ?? []) {
          const agent = schedule.agentId
            ? ws.agents.find((a) => a.id === schedule.agentId)
            : (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
          if (agent) agents.set(agent.name, agent);
        }
        if (!agents.size && ws.agents.length === 1) agents.set(ws.agents[0].name, ws.agents[0]);
        items.push({
          id: ws.id,
          name: ws.name,
          context: [owner?.name ?? tWorkspace("chatsGroup"), ...agents.keys()].join(" · "),
          agents: [...agents.values()],
          reasons,
          failedAt: failed ? at : undefined,
        });
      }
      return { items, unread };
    },
    (a, b) =>
      a.unread === b.unread &&
      a.items.length === b.items.length &&
      a.items.every((item, i) => {
        const other = b.items[i];
        return (
          item.id === other.id &&
          item.name === other.name &&
          item.context === other.context &&
          item.failedAt === other.failedAt &&
          item.agents.length === other.agents.length &&
          item.agents.every(
            (agent, j) =>
              agent.avatar === other.agents[j].avatar &&
              agent.model === other.agents[j].model &&
              agent.color === other.agents[j].color,
          ) &&
          item.reasons.join() === other.reasons.join()
        );
      }),
  );
  return { ...summary, dismissFailure };
}

export type Attention = ReturnType<typeof useAttention>;

const reasonIcons = {
  Review: ["eye", "needReview"],
  Ask: ["question", "needAsk"],
  Confirm: ["check", "needConfirm"],
  Select: ["outline", "needSelect"],
  Input: ["pen", "needInput"],
  Missed: ["clock", "needMissed"],
  Failed: ["alert", "needFailed"],
} as const satisfies Record<Reason, readonly [IconName, WorkspaceMessageKey]>;

export function NeedsAvatars({ agents, size }: { agents: AgentInfo[]; size: number }) {
  const visible = new Map(agents.map((a) => [a.name, a]));
  return (
    <span className="ws-avatars">
      {[...visible.values()].slice(0, 3).map((agent) => (
        <AgentAvatar key={agent.name} agent={agent} size={size} inline />
      ))}
    </span>
  );
}

export function NeedReasons({ reasons }: { reasons: Reason[] }) {
  const tr = useWorkspaceT();
  return (
    <span className="needs-reasons">
      {reasons.map((reason) => {
        const [icon, descriptionKey] = reasonIcons[reason];
        const description = tr(descriptionKey);
        return (
          <span
            key={reason}
            data-reason={reason}
            role="img"
            aria-label={description}
            title={description}
          >
            <Icon name={icon} />
          </span>
        );
      })}
    </span>
  );
}
