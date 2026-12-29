import { Icon, type IconName } from "../ui/Icon";
import { AgentAvatar } from "./avatar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentInfo, UiDialogRequest, Workspace } from "../domain/client";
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
  failureKeys?: readonly string[];
}

// Track stable failure occurrence keys per failing source (root workspace or
// child Aside). A key advances only on a false -> true transition of
// hasTerminalFailure, never when unrelated messages bump lastMessageAt.
function useFailureOccurrences(workspaces: readonly Workspace[], asides: readonly Workspace[]) {
  const prevFailed = useRef(new Set<string>());
  const epochs = useRef(new Map<string, number>());

  const keys = useMemo(() => {
    const nextFailed = new Set<string>();
    const active = new Map<string, string>();
    for (const item of [...workspaces, ...asides]) {
      if (item.archivedAt != null || !item.hasTerminalFailure) continue;
      nextFailed.add(item.id);
      let epoch = epochs.current.get(item.id) ?? 0;
      if (!prevFailed.current.has(item.id)) {
        epoch += 1;
        epochs.current.set(item.id, epoch);
      }
      active.set(item.id, `${item.id}:${epoch}`);
    }
    prevFailed.current = nextFailed;
    return active;
  }, [workspaces, asides]);

  return keys;
}

// Only user actions belong in Needs you. Lead review is a session status,
// even when it coexists with a question or a request for user review.
export function useAttention(activeWsId: string | null) {
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [seenKeys, setSeenKeys] = useState<ReadonlySet<string>>(() => new Set());

  const dismissFailure = useCallback((keys: readonly string[]) => {
    if (!keys.length) return;
    setDismissedKeys((old) => {
      let changed = false;
      const next = new Set(old);
      for (const k of keys) {
        if (!next.has(k)) {
          next.add(k);
          changed = true;
        }
      }
      return changed ? next : old;
    });
  }, []);
  const markFailureSeen = useCallback((keys: readonly string[]) => {
    if (!keys.length) return;
    setSeenKeys((old) => {
      let changed = false;
      const next = new Set(old);
      for (const k of keys) {
        if (!next.has(k)) {
          next.add(k);
          changed = true;
        }
      }
      return changed ? next : old;
    });
  }, []);

  const workspaces = useServerSelector((s) => s.workspaces);
  const asides = useServerSelector((s) => s.asides);
  const projects = useServerSelector((s) => s.projects);
  const pendingDialogs = useServerSelector((s) => s.pendingDialogs);

  const failureKeysBySource = useFailureOccurrences(workspaces, asides);

  const previousActive = useRef<string | null>(activeWsId);
  useEffect(() => {
    // Switching into a failed session clears it from Needs you ("acknowledged")
    // while preserving the sidebar red ring until recovery or explicit Dismiss.
    if (activeWsId && activeWsId !== previousActive.current) {
      const activeKeys: string[] = [];
      const rootKey = failureKeysBySource.get(activeWsId);
      if (rootKey) activeKeys.push(rootKey);
      for (const aside of asides) {
        if (aside.aside?.parentWorkspaceId === activeWsId && aside.archivedAt == null) {
          const asideKey = failureKeysBySource.get(aside.id);
          if (asideKey) activeKeys.push(asideKey);
        }
      }
      if (activeKeys.length) markFailureSeen(activeKeys);
    }
    previousActive.current = activeWsId;
  }, [activeWsId, asides, failureKeysBySource, markFailureSeen]);

  const activeFailureSources = useMemo(() => {
    const active = new Set<string>();
    for (const [sourceId, key] of failureKeysBySource) {
      if (!dismissedKeys.has(key)) active.add(sourceId);
    }
    return active;
  }, [failureKeysBySource, dismissedKeys]);

  const summary = useMemo(() => {
    const items: Need[] = [];
    let unread = 0;
    const owners = new Map(projects.map((p) => [p.id, p]));
    const requests = new Map<string, UiDialogRequest[]>();
    const asidesByParent = new Map<string, Workspace[]>();
    for (const aside of asides) {
      const parentId = aside.aside?.parentWorkspaceId;
      if (!parentId || aside.archivedAt != null) continue;
      const list = asidesByParent.get(parentId);
      if (list) list.push(aside);
      else asidesByParent.set(parentId, [aside]);
    }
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
      const childAsides = asidesByParent.get(ws.id) ?? [];

      const unacknowledgedKeys: string[] = [];
      const rootKey = failureKeysBySource.get(ws.id);
      if (rootKey && !dismissedKeys.has(rootKey) && !seenKeys.has(rootKey)) {
        unacknowledgedKeys.push(rootKey);
      }
      const failedAsides: Workspace[] = [];
      for (const aside of childAsides) {
        const asideKey = failureKeysBySource.get(aside.id);
        if (asideKey && !dismissedKeys.has(asideKey) && !seenKeys.has(asideKey)) {
          unacknowledgedKeys.push(asideKey);
          failedAsides.push(aside);
        }
      }
      const failed = unacknowledgedKeys.length > 0;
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
      for (const aside of failedAsides) {
        const agent = aside.agents.find((a) => a.isDefault) ?? aside.agents[0];
        if (agent) agents.set(`Aside · ${agent.name}`, agent);
      }
      if (!agents.size && ws.agents.length === 1) agents.set(ws.agents[0].name, ws.agents[0]);
      items.push({
        id: ws.id,
        name: ws.name,
        context: [owner?.name ?? "Chats", ...agents.keys()].join(" · "),
        agents: [...agents.values()],
        reasons,
        failureKeys: failed ? unacknowledgedKeys : undefined,
      });
    }
    return { items, unread };
  }, [
    workspaces,
    projects,
    pendingDialogs,
    asides,
    activeWsId,
    failureKeysBySource,
    dismissedKeys,
    seenKeys,
  ]);

  return {
    ...summary,
    dismissFailure,
    markFailureSeen,
    // Source IDs (root workspace or child Aside) whose failure is currently active
    // and has NOT been explicitly dismissed via Needs you ×.
    activeFailureSources,
  };
}

export type Attention = ReturnType<typeof useAttention>;

const reasonIcons = {
  Review: ["eye", "Waiting for your review"],
  Ask: ["question", "Waiting for an answer"],
  Confirm: ["check", "Waiting for confirmation"],
  Select: ["outline", "Choose an option"],
  Input: ["pen", "Enter a response"],
  Missed: ["clock", "Missed schedule"],
  Failed: ["alert", "Run failed"],
} as const satisfies Record<Reason, readonly [IconName, string]>;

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
  return (
    <span className="needs-reasons">
      {reasons.map((reason) => {
        const [icon, description] = reasonIcons[reason];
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
