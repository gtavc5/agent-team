import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Attention } from "../workspace/attention";
import { Sidebar, type SidebarProps } from "../sidebar/Sidebar";
import {
  useConnectionStatus,
  useProjects,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import type { ActiveAdvisor, Peek } from "../sidebar/AgentStack";
import { agentState, isAgentWorking } from "../workspace/agents";
import type { WorkspaceRef } from "../usage/UsageOverview";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { PageFallback } from "./PageFallback";

const loadUsageDashboard = () =>
  import("../usage/UsageDashboard").then((module) => ({ default: module.UsageDashboard }));

// Mounted only while the Usage sheet is open so App does not subscribe
// to the full Aside transcript or snapshot-ready transitions.
export function UsageOverlayHost({
  onClose,
  onSelectWorkspace,
}: {
  onClose: () => void;
  onSelectWorkspace: (id: string) => void;
}) {
  const { snapshotReady } = useConnectionStatus();
  const workspaces = useWorkspaces();
  const asides = useServerSelector((s) => s.asides);
  const liveEntries = useMemo<readonly WorkspaceRef[] | undefined>(
    () =>
      snapshotReady
        ? [
            ...workspaces,
            ...asides.map((a) => ({
              id: a.id,
              name: a.name,
              archivedAt: a.archivedAt,
              targetWorkspaceId: a.aside?.parentWorkspaceId ?? null,
            })),
          ]
        : undefined,
    [snapshotReady, workspaces, asides],
  );
  return (
    <LazyOverlay
      loader={loadUsageDashboard}
      loading={<PageFallback subject="usage" onClose={onClose} />}
      error={(retry) => <PageFallback subject="usage" onClose={onClose} retry={retry} />}
      properties={{
        workspaces: liveEntries,
        onClose,
        onSelectWorkspace: (id: string) => {
          onClose();
          onSelectWorkspace(id);
        },
      }}
    />
  );
}

export interface SidebarPaneProps {
  attention: Attention;
  activeWsId: string | null;
  sidebarOpen: boolean;
  onSelect: SidebarProps["onSelect"];
  onDelete: (id: string) => void;
  onDeleteProject: (projectId: string) => void;
  committedProjectId: string | null;
  peekWsId: string | null;
  onPeek: Peek;
  onOpenPalette: () => void;
  onViewChanges: SidebarProps["onViewChanges"];
  onSearchSession: SidebarProps["onSearchSession"];
  onCopySessionLink: SidebarProps["onCopySessionLink"];
  onOpenUsage: () => void;
  onCreateChat: () => void;
  onCreateIn: SidebarProps["onCreateIn"];
  onCreateProject: () => void;
  onReplayDemo: () => void;
  onPurgeArchived: SidebarProps["onPurgeArchived"];
  onDebugSnapshot: SidebarProps["onDebugSnapshot"];
}

export const SidebarPane = memo(function SidebarPane({
  attention,
  activeWsId,
  sidebarOpen,
  onSelect,
  onDelete,
  onDeleteProject,
  committedProjectId,
  peekWsId,
  onPeek,
  onOpenPalette,
  onViewChanges,
  onSearchSession,
  onCopySessionLink,
  onOpenUsage,
  onCreateChat,
  onCreateIn,
  onCreateProject,
  onReplayDemo,
  onPurgeArchived,
  onDebugSnapshot,
}: SidebarPaneProps) {
  const client = useServerClient();
  const workspaces = useWorkspaces();
  const projects = useProjects();
  const { connected } = useConnectionStatus();
  const projectOrder = useServerSelector((s) => s.uiPrefs?.projectOrder);
  const sessionOrder = useServerSelector((s) => s.uiPrefs?.sessionOrder);
  const quota = useServerSelector((s) => s.quota);
  const systemStatus = useServerSelector((s) => s.systemStatus);
  const asides = useServerSelector((s) => s.asides);
  // Track Asides that finish a live turn while their parent is inactive so
  // historical persisted aside.unread counts never cause false unread avatars.
  const prevBusyAsides = useRef(new Set<string>());
  const [unreadAsideIds, setUnreadAsideIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const busyNow = new Set<string>();
    const newlyDone: string[] = [];
    const seenOnActive: string[] = [];
    for (const aside of asides) {
      const parentId = aside.aside?.parentWorkspaceId;
      if (!parentId || aside.archivedAt != null) continue;
      const isBusy = aside.agents.some((a) => isAgentWorking(a) || agentState(a) === "waiting");
      if (isBusy) {
        busyNow.add(aside.id);
      } else if (prevBusyAsides.current.has(aside.id) && parentId !== activeWsId) {
        newlyDone.push(aside.id);
      }
      if (parentId === activeWsId) seenOnActive.push(aside.id);
    }
    prevBusyAsides.current = busyNow;
    if (newlyDone.length || seenOnActive.length) {
      setUnreadAsideIds((old) => {
        let changed = false;
        const next = new Set(old);
        for (const id of newlyDone) {
          if (!next.has(id)) {
            next.add(id);
            changed = true;
          }
        }
        for (const id of seenOnActive) {
          if (next.delete(id)) changed = true;
        }
        return changed ? next : old;
      });
    }
  }, [asides, activeWsId]);

  const asideActivity = useMemo(() => {
    const parents = new Map<string, ActiveAdvisor[]>();
    for (const aside of asides) {
      const id = aside.aside?.parentWorkspaceId;
      if (!id || aside.archivedAt != null) continue;
      const entries: ActiveAdvisor[] = [];
      const defaultAgent = aside.agents.find((a) => a.isDefault) ?? aside.agents[0];
      const baseAt = aside.lastMessageAt ?? aside.createdAt;
      for (const agent of aside.agents) {
        const retrying = !!agent.retryLabel || !!agent.networkWaiting;
        const working = isAgentWorking(agent) || agentState(agent) === "waiting";
        const failed = !!aside.hasTerminalFailure && agent === defaultAgent;
        const unread = unreadAsideIds.has(aside.id) && id !== activeWsId && agent === defaultAgent;
        if (failed) {
          entries.push({ agent, asideId: aside.id, status: "failed", activityAt: baseAt });
        } else if (retrying) {
          entries.push({
            agent,
            asideId: aside.id,
            status: "retrying",
            activityAt: agent.lastStreamAt ?? baseAt,
          });
        } else if (working) {
          entries.push({
            agent,
            asideId: aside.id,
            status: "working",
            activityAt: agent.lastStreamAt ?? baseAt,
          });
        } else if (unread) {
          entries.push({ agent, asideId: aside.id, status: "unread", activityAt: baseAt });
        }
      }
      if (!entries.length && aside.queued && defaultAgent) {
        entries.push({
          agent: defaultAgent,
          asideId: aside.id,
          status: "queued",
          activityAt: baseAt,
        });
      }
      if (entries.length) parents.set(id, [...(parents.get(id) ?? []), ...entries]);
    }
    return parents;
  }, [asides, unreadAsideIds, activeWsId]);

  const onArchiveProject = useCallback(
    (projectId: string) => client.archiveProject(projectId, true),
    [client],
  );
  const onRestoreProject = useCallback(
    (projectId: string) => client.archiveProject(projectId, false),
    [client],
  );

  return (
    <Sidebar
      workspaces={workspaces}
      projects={projects}
      asideActivity={asideActivity}
      activeWsId={activeWsId}
      connected={connected}
      sidebarOpen={sidebarOpen}
      committedProjectId={committedProjectId}
      peekWsId={peekWsId}
      attention={attention}
      projectOrder={projectOrder}
      sessionOrder={sessionOrder}
      quota={quota}
      onRefreshQuota={client.refreshQuota}
      systemStatus={systemStatus}
      onSelect={onSelect}
      onDelete={onDelete}
      onDeleteProject={onDeleteProject}
      onPeek={onPeek}
      onOpenPalette={onOpenPalette}
      onViewChanges={onViewChanges}
      onSearchSession={onSearchSession}
      onCopySessionLink={onCopySessionLink}
      onSetReporting={client.setReporting}
      onCreateChat={onCreateChat}
      onPromote={client.promoteChat}
      onAttach={client.attachRepo}
      onOrderProjects={client.orderProjects}
      onOrderSessions={client.orderSessions}
      onRestore={client.unarchiveWorkspace}
      onCreateProject={onCreateProject}
      onCreateIn={onCreateIn}
      onReplayDemo={onReplayDemo}
      onPurgeArchived={onPurgeArchived}
      onArchiveWorkspace={client.archiveWorkspace}
      onArchiveProject={onArchiveProject}
      onRenameChat={client.renameChat}
      onRenameProject={client.renameProject}
      onRestoreProject={onRestoreProject}
      onDebugSnapshot={onDebugSnapshot}
      onOpenUsage={onOpenUsage}
    />
  );
});
