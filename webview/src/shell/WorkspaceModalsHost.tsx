import { t, useT } from "../ui/i18n/chat";
import { memo, useMemo, useRef } from "react";
import type { IssueModules } from "../domain/client";
import type { SessionInfo } from "../project/BoardPage";
import {
  shallowEqual,
  usePendingDialogs,
  useProjects,
  useServerClient,
  useServerSelector,
  useWorkspaceIds,
  useWorkspaces,
} from "../state/serverContext";
import { selectUiDialogs } from "../state/uiDialogs";
import { Icon } from "../ui/Icon";
import { recordTelemetry } from "../ui/telemetry";
import { useDialogKeys } from "../workspace/DialogFrame";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { WorkspaceDialogAlert, WorkspaceModals } from "../workspace/WorkspaceModals";
import { isAgentActive } from "../workspace/agents";
import type { BaseModal } from "../workspace/useWorkspaceDialogs";

const loadBoardPage = () =>
  import("../project/BoardPage").then((module) => ({ default: module.BoardPage }));

const NO_ISSUES: IssueModules = [];

export function BoardFallback({
  projectName,
  onClose,
  failed = false,
  retry,
}: {
  projectName: string;
  onClose: () => void;
  failed?: boolean;
  retry?: () => void;
}) {
  const tr = useT();
  const page = useRef<HTMLDivElement>(null);
  useDialogKeys(page, { onEscape: onClose });
  return (
    <div className="board-overlay" onClick={onClose}>
      <div
        ref={page}
        className="board-page"
        role="dialog"
        aria-modal="true"
        aria-label={tr("objectivesAria", { name: projectName })}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="bp-head no-search">
          <span className="bp-name">{projectName}</span>
          <button
            type="button"
            className="side-panel-btn bp-close"
            aria-label={tr("close")}
            data-dialog-focus
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="bp-empty">
          <p role={failed ? "alert" : "status"}>
            {failed ? tr("objectivesLoadFailed") : tr("loadingObjectives")}
          </p>
          {failed && (
            <button type="button" className="btn-secondary" onClick={retry}>
              {tr("retry")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export const WorkspaceDialogAlertHost = memo(function WorkspaceDialogAlertHost({
  activeWsId,
  onSelectWorkspace,
}: {
  activeWsId: string | null;
  onSelectWorkspace: (id: string) => void;
}) {
  const pendingDialogs = usePendingDialogs();
  const requests = useMemo(
    () => selectUiDialogs(pendingDialogs, activeWsId),
    [pendingDialogs, activeWsId],
  );
  return <WorkspaceDialogAlert requests={requests} onSelectWorkspace={onSelectWorkspace} />;
});

export interface WorkspaceModalsHostProps {
  activeWsId: string | null;
  base: BaseModal | null;
  closeBase: () => void;
  codexSetupOpen: boolean;
  openCodexSetup: () => void;
  closeCodexSetup: () => void;
  boardProjectId: string | null;
  leaveBoard: () => void;
  openWorkspace: (
    id: string,
    action?: "workspace.switch" | "workspace.sidebar_switch" | null,
  ) => boolean;
  appendTextForWorkspace: (wsId: string, append: (text: string) => string) => void;
  askDeleteProject: (projectId: string) => void;
  askSealProject: (projectId: string) => void;
}

function WorkspaceModalsOpen({
  base,
  closeBase,
  codexSetupOpen,
  openCodexSetup,
  closeCodexSetup,
  boardProjectId,
  leaveBoard,
  openWorkspace,
  appendTextForWorkspace,
  askDeleteProject,
  askSealProject,
  requests,
}: WorkspaceModalsHostProps & { requests: ReturnType<typeof selectUiDialogs> }) {
  const client = useServerClient();
  const projects = useProjects();
  const workspaces = useWorkspaces();
  const workspaceIds = useWorkspaceIds();
  const issues = useServerSelector((s) => s.issues);
  const catalog = useServerSelector(
    (s) => ({
      presets: s.presets,
      models: s.models,
      codexAuth: s.codexAuth,
      recheckingCodexAuth: s.recheckingCodexAuth,
      hosts: s.hosts,
      dirSuggestions: s.dirSuggestions,
    }),
    shallowEqual,
  );

  // Sessions as the board shows them, stable across stream frames.
  const sessionsKey = workspaces
    .map((w) => {
      const state =
        w.archivedAt != null ? "archived" : w.agents.some(isAgentActive) ? "working" : "idle";
      return `${w.id}\u0000${w.name}\u0000${state}`;
    })
    .join("\u0001");
  const boardSessions = useMemo(
    () =>
      new Map(
        sessionsKey
          .split("\u0001")
          .filter(Boolean)
          .map((e) => {
            const [id, name, state] = e.split("\u0000");
            return [id, { name, state } as SessionInfo];
          }),
      ),
    [sessionsKey],
  );

  const boardProject = projects.find((project) => project.id === boardProjectId);
  const leadId = boardProject?.leadWorkspaceId ?? boardProject?.lead?.workspaceId;
  const closeBoard = () => {
    recordTelemetry("panel.close");
    leaveBoard();
  };
  const askLead = (objectiveId: string) => {
    if (!leadId) return;
    // Add the objective to the lead's draft without replacing it.
    leaveBoard();
    appendTextForWorkspace(
      leadId,
      (draft) =>
        `${draft.trim() ? `${draft.trimEnd()}\n` : ""}${t("aboutObjective", { id: objectiveId })}`,
    );
    const changed = openWorkspace(leadId, null);
    recordTelemetry("board.ask_lead", changed ? "switched" : "stayed");
  };

  const connection = useMemo(
    () => ({
      ...catalog,
      recheckCodexAuth: client.recheckCodexAuth,
      listDirs: client.listDirs,
      createWorkspace: client.createWorkspace,
      createProject: client.createProject,
      purgeArchived: client.purgeArchived,
      sealProject: client.sealProject,
      deleteProject: client.deleteProject,
      addAgent: client.addAgent,
      interrupt: client.interrupt,
      setUiDialogDraft: client.setUiDialogDraft,
      respondUiDialog: client.respondUiDialog,
    }),
    [catalog, client],
  );

  const dialogs = useMemo(
    () => ({
      base,
      closeBase,
      codexSetupOpen,
      openCodexSetup,
      closeCodexSetup,
      requests,
    }),
    [base, closeBase, codexSetupOpen, openCodexSetup, closeCodexSetup, requests],
  );

  return (
    <WorkspaceModals
      dialogs={dialogs}
      connection={connection}
      projects={projects}
      workspaces={workspaces}
      board={
        boardProject && (
          <LazyOverlay
            loader={loadBoardPage}
            loading={<BoardFallback projectName={boardProject.name} onClose={closeBoard} />}
            error={(retry) => (
              <BoardFallback
                projectName={boardProject.name}
                onClose={closeBoard}
                failed
                retry={retry}
              />
            )}
            properties={{
              project: boardProject,
              issues: issues[boardProject.id] ?? NO_ISSUES,
              sessions: boardSessions,
              onClose: closeBoard,
              onOpenSession: (id) => {
                leaveBoard();
                openWorkspace(id);
              },
              onAskLead:
                boardProject.status !== "sealed" && leadId && workspaceIds.has(leadId)
                  ? askLead
                  : null,
              onRename: (name) => client.renameProject(boardProject.id, name),
              onArchive:
                boardProject.status === "sealed"
                  ? undefined
                  : (archived) => client.archiveProject(boardProject.id, archived),
              onSeal:
                boardProject.status === "sealed"
                  ? undefined
                  : () => askSealProject(boardProject.id),
              onDelete: () => askDeleteProject(boardProject.id),
            }}
          />
        )
      }
    />
  );
}

export const WorkspaceModalsHost = memo(function WorkspaceModalsHost(
  props: WorkspaceModalsHostProps,
) {
  const pendingDialogs = usePendingDialogs();
  const requests = useMemo(
    () => selectUiDialogs(pendingDialogs, props.activeWsId),
    [pendingDialogs, props.activeWsId],
  );
  const hasOverlay =
    props.base !== null ||
    props.codexSetupOpen ||
    props.boardProjectId !== null ||
    requests.currentDialog !== undefined;
  if (!hasOverlay) return null;
  return <WorkspaceModalsOpen {...props} requests={requests} />;
});
