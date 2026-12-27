import { memo, useCallback, useMemo, useState } from "react";
import type { Attention } from "../workspace/attention";
import { Sidebar, type SidebarProps, UsageFallback } from "../sidebar/Sidebar";
import {
  useConnectionStatus,
  useProjects,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import type { ActiveAdvisor, Peek } from "../sidebar/AgentStack";
import { isAgentWorking } from "../workspace/agents";
import { recordTelemetry } from "../ui/telemetry";
import type { WorkspaceRef } from "../usage/UsageOverview";
import { LazyOverlay } from "../workspace/LazyOverlay";

const loadUsageDashboard = () =>
  import("../usage/UsageDashboard").then((module) => ({ default: module.UsageDashboard }));

// Mounted only while the Usage sheet is open so SidebarPane does not subscribe
// to the full Aside transcript or snapshot-ready transitions.
function UsageOverlayHost({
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
      loading={<UsageFallback onClose={onClose} />}
      error={(retry) => <UsageFallback onClose={onClose} failed retry={retry} />}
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
  onCreateChat: () => void;
  onCreate: (path?: string) => void;
  onCreateProject: () => void;
  onReplayDemo: () => void;
  onPurgeArchived: (projectId: string | null) => void;
  onDebugSnapshot: () => Promise<string>;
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
  onCreateChat,
  onCreate,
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
  const asideActivity = useServerSelector(
    (s) => {
      // A queued Aside keeps its parent busy for archive purposes but has no working portrait.
      const parents = new Map<string, ActiveAdvisor[]>();
      for (const aside of s.asides) {
        const id = aside.aside?.parentWorkspaceId;
        if (!id || aside.archivedAt != null) continue;
        const active = aside.agents
          .filter(isAgentWorking)
          .map((agent) => ({ agent, asideId: aside.id }));
        if (active.length || aside.queued) parents.set(id, [...(parents.get(id) ?? []), ...active]);
      }
      return parents;
    },
    (prev, next) => {
      if (prev.size !== next.size) return false;
      for (const [id, agents] of next) {
        const old = prev.get(id);
        if (
          old?.length !== agents.length ||
          agents.some((a, i) => old[i].agent !== a.agent || old[i].asideId !== a.asideId)
        )
          return false;
      }
      return true;
    },
  );

  const [showUsage, setShowUsage] = useState(false);
  const onOpenUsage = useCallback(() => {
    setShowUsage((open) => {
      if (open) return true;
      recordTelemetry("usage.open", "open");
      return true;
    });
  }, []);
  const onCloseUsage = useCallback(() => setShowUsage(false), []);

  const onArchiveProject = useCallback(
    (projectId: string) => client.archiveProject(projectId, true),
    [client],
  );
  const onRestoreProject = useCallback(
    (projectId: string) => client.archiveProject(projectId, false),
    [client],
  );

  return (
    <>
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
        onCreateChat={onCreateChat}
        onPromote={client.promoteChat}
        onAttach={client.attachRepo}
        onOrderProjects={client.orderProjects}
        onOrderSessions={client.orderSessions}
        onRestore={client.unarchiveWorkspace}
        onCreate={onCreate}
        onCreateProject={onCreateProject}
        onCreateIn={onCreate}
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
      {showUsage && <UsageOverlayHost onClose={onCloseUsage} onSelectWorkspace={onSelect} />}
    </>
  );
});
