import { useT } from "../ui/i18n/chat";
import { lazy, memo, Suspense, useMemo, useRef } from "react";
import type { IssueModules, UiDialogRequest } from "../domain/client";
import type { BoardTarget } from "../project/board";
import type { SessionInfo } from "../project/BoardPage";
import {
  shallowEqual,
  useSessionDialogs,
  useProjects,
  useServerClient,
  useServerSelector,
  useWorkspaces,
} from "../state/serverContext";
import { dialogSessionId, uiDialogKey } from "../state/uiDialogs";
import { Icon } from "../ui/Icon";
import { recordTelemetry } from "../ui/telemetry";
import { useDialogKeys } from "../workspace/DialogFrame";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { UiDialogModal } from "../workspace/UiDialogModal";
import { WorkspaceDialogAlert } from "../workspace/WorkspaceDialogAlert";
import type { ModalControls } from "../workspace/WorkspaceModals";
import { isAgentActive } from "../workspace/agents";

const loadBoardPage = () =>
  import("../project/BoardPage").then((module) => ({ default: module.BoardPage }));
const LazyWorkspaceModals = lazy(() =>
  import("../workspace/WorkspaceModals").then((module) => ({ default: module.WorkspaceModals })),
);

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
            title={tr("close")}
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
  const client = useServerClient();
  const requests = useSessionDialogs(activeWsId);
  return (
    <WorkspaceDialogAlert
      requests={requests}
      onSelectWorkspace={(id) => onSelectWorkspace(dialogSessionId(id, client.getState().asides))}
    />
  );
});

export interface WorkspaceModalsHostProps extends ModalControls {
  activeWsId: string | null;
  boardProjectId: string | null;
  boardTarget?: BoardTarget;
  jumpToMessage: (id: string, message: string, query: string) => void;
  leaveBoard: () => void;
  openWorkspace: (
    id: string,
    action?: "workspace.switch" | "workspace.sidebar_switch" | null,
  ) => boolean;
  askDeleteProject: (projectId: string) => void;
  askSealProject: (projectId: string) => void;
}

function WorkspaceModalsOpen(
  props: WorkspaceModalsHostProps & { currentDialog?: UiDialogRequest },
) {
  const {
    activeWsId,
    boardProjectId,
    boardTarget,
    jumpToMessage,
    leaveBoard,
    openWorkspace,
    askDeleteProject,
    askSealProject,
    currentDialog,
    ...dialogs
  } = props;
  const client = useServerClient();
  const projects = useProjects();
  const workspaces = useWorkspaces();
  const issues = useServerSelector((s) => s.issues);
  const epoch = useServerSelector((s) => s.connectionEpoch);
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
    .filter((w) => w.projectLink?.projectId === boardProjectId)
    .map((w) => {
      const state =
        w.archivedAt != null ? "archived" : w.agents.some(isAgentActive) ? "working" : "idle";
      return `${w.id}\u0000${w.name}\u0000${state}\u0000${w.projectLink?.unreported ? "own" : ""}`;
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
  const closeBoard = () => {
    recordTelemetry("panel.close");
    leaveBoard();
  };
  const board = boardProject ? (
    <LazyOverlay
      loader={loadBoardPage}
      loading={<BoardFallback projectName={boardProject.name} onClose={closeBoard} />}
      error={(retry) => (
        <BoardFallback projectName={boardProject.name} onClose={closeBoard} failed retry={retry} />
      )}
      properties={{
        project: boardProject,
        target: boardTarget,
        sessionId: activeWsId,
        issues: issues[boardProject.id] ?? NO_ISSUES,
        sessions: boardSessions,
        onClose: closeBoard,
        epoch,
        onOpenSession: (id, messageId) => {
          leaveBoard();
          if (messageId) jumpToMessage(id, messageId, "");
          else openWorkspace(id);
        },
        onRename: (name) => client.renameProject(boardProject.id, name),
        onArchive:
          boardProject.status === "sealed"
            ? undefined
            : (archived) => client.archiveProject(boardProject.id, archived),
        onSeal:
          boardProject.status === "sealed" ? undefined : () => askSealProject(boardProject.id),
        onDelete: () => askDeleteProject(boardProject.id),
      }}
    />
  ) : null;
  const hasBaseDialog = dialogs.base !== null || dialogs.codexSetupOpen;
  return (
    <>
      {board}
      {currentDialog && (
        <UiDialogModal
          key={uiDialogKey(currentDialog)}
          dialog={currentDialog}
          onDraftChange={client.setUiDialogDraft}
          onRespond={client.respondUiDialog}
          onStop={() =>
            client.interrupt(currentDialog.workspaceId, [currentDialog.agentId], currentDialog)
          }
        />
      )}
      {hasBaseDialog && (
        <Suspense fallback={null}>
          <LazyWorkspaceModals
            dialogs={dialogs}
            catalog={catalog}
            actions={client}
            projects={projects}
            workspaces={workspaces}
          />
        </Suspense>
      )}
    </>
  );
}

export const WorkspaceModalsHost = memo(function WorkspaceModalsHost(
  props: WorkspaceModalsHostProps,
) {
  const { currentDialog } = useSessionDialogs(props.activeWsId);
  const hasOverlay =
    props.base !== null ||
    props.codexSetupOpen ||
    props.boardProjectId !== null ||
    currentDialog !== undefined;
  if (!hasOverlay) return null;
  return <WorkspaceModalsOpen {...props} currentDialog={currentDialog} />;
});
