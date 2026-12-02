import { t } from "../i18n/chat";
import { useCallback, useMemo, useRef, useState } from "react";
import { selectUiDialogs } from "../state/uiDialogs";
import type { Project, Workspace, useServer } from "../state/useServer";
import { recordTelemetry } from "../telemetry";

type DialogConnection = Pick<
  ReturnType<typeof useServer>,
  "pendingDialogs" | "archiveProject" | "renameProject"
>;

export function useWorkspaceDialogs({
  activeWsId,
  projects,
  workspaces,
  pendingDialogs,
  archiveProject,
  renameProject,
  openWorkspace,
  appendTextForWorkspace,
}: DialogConnection & {
  activeWsId: string | null;
  projects: Project[];
  workspaces: Workspace[];
  openWorkspace: (id: string, action?: null) => boolean;
  appendTextForWorkspace: (id: string, append: (text: string) => string) => void;
}) {
  // The project whose board page is open, whichever workspace is.
  const [boardProjectId, setBoardProjectId] = useState<string | null>(null);
  const openBoard = useCallback(
    (id: string) => {
      if (boardProjectId === id) return;
      recordTelemetry("panel.board", "open");
      setBoardProjectId(id);
    },
    [boardProjectId],
  );
  const closeBoard = useCallback(() => {
    recordTelemetry("panel.close");
    setBoardProjectId(null);
  }, []);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [sealingProjectId, setSealingProjectId] = useState<string | null>(null);
  const closeDeleteProject = useCallback(() => setDeletingProjectId(null), []);
  const boardProject = projects.find((p) => p.id === boardProjectId);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  // A lead whose project has not arrived yet has nothing to delete.
  const askDeleteProject = useCallback((id: string) => {
    if (projectsRef.current.some((p) => p.id === id)) setDeletingProjectId(id);
  }, []);
  const onRenameProject = useCallback(
    (name: string) => {
      if (boardProjectId) renameProject(boardProjectId, name);
    },
    [boardProjectId, renameProject],
  );
  const onDeleteBoardProject = useCallback(() => {
    if (boardProjectId) setDeletingProjectId(boardProjectId);
  }, [boardProjectId]);
  const onArchiveBoardProject = useCallback(
    (archived: boolean) => {
      if (boardProjectId) archiveProject(boardProjectId, archived);
    },
    [boardProjectId, archiveProject],
  );
  const onSealBoardProject = useCallback(() => {
    if (boardProjectId) setSealingProjectId(boardProjectId);
  }, [boardProjectId]);

  // From the board: open the project's lead with the objective named in the
  // composer, ready for the question.
  const askLead = useCallback(
    (objectiveId: string) => {
      const project = projectsRef.current.find((p) => p.id === boardProjectId);
      if (project?.status === "sealed") return;
      const leadId = project?.leadWorkspaceId ?? project?.lead?.workspaceId;
      if (!leadId || !workspacesRef.current.some((w) => w.id === leadId)) return;
      // Added to whatever was being written to the lead, not in its place.
      setBoardProjectId(null);
      appendTextForWorkspace(
        leadId,
        (draft) =>
          `${draft.trim() ? `${draft.trimEnd()}\n` : ""}${t("aboutObjective", { id: objectiveId })}`,
      );
      const changed = openWorkspace(leadId, null);
      recordTelemetry("board.ask_lead", changed ? "switched" : "stayed");
    },
    [boardProjectId, appendTextForWorkspace, openWorkspace],
  );
  const leaveBoard = useCallback(() => setBoardProjectId(null), []);
  const openSessionFromBoard = useCallback(
    (id: string) => {
      setBoardProjectId(null);
      openWorkspace(id);
    },
    [openWorkspace],
  );

  const [createSession, setCreateSession] = useState<{ path?: string } | null>(null);
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [purgeScope, setPurgeScope] = useState<{ projectId: string | null } | null>(null);
  // The workspace the Add Agent dialog is open for.
  const [addAgentFor, setAddAgentFor] = useState<string | null>(null);
  const [showCodexSetup, setShowCodexSetup] = useState(false);
  const openCodexSetup = useCallback(() => setShowCodexSetup(true), []);
  const closeCodexSetup = useCallback(() => setShowCodexSetup(false), []);
  const onCreateWorkspace = useCallback((cwd?: string) => {
    recordTelemetry("dialog.add_session", "open");
    setCreateSession({ path: cwd });
  }, []);
  const onCreateProject = useCallback(() => {
    recordTelemetry("dialog.add_project", "open");
    setShowCreateProject(true);
  }, []);
  const onPurgeArchived = useCallback(
    (projectId: string | null) => setPurgeScope({ projectId }),
    [],
  );
  const closePurge = useCallback(() => setPurgeScope(null), []);
  const closeCreateWorkspace = useCallback(() => setCreateSession(null), []);
  const closeCreateProject = useCallback(() => setShowCreateProject(false), []);
  const closeAddAgent = useCallback(() => setAddAgentFor(null), []);
  const closeSealProject = useCallback(() => setSealingProjectId(null), []);
  const openAddAgent = useCallback((id: string) => {
    recordTelemetry("dialog.add_agent", "open");
    setAddAgentFor(id);
  }, []);
  const { currentDialog, otherDialog, otherDialogCount } = useMemo(
    () => selectUiDialogs(pendingDialogs, activeWsId),
    [pendingDialogs, activeWsId],
  );

  const projectFolders = useMemo(
    () => [
      ...projects.flatMap((p) => (p.root ? [p.root] : [])),
      ...workspaces.filter((w) => w.projectLink).map((w) => w.cwd),
    ],
    [projects, workspaces],
  );
  return {
    boardProject,
    boardProjectId,
    openBoard,
    leaveBoard,
    closeBoard,
    onRenameProject,
    onDeleteBoardProject,
    onArchiveBoardProject,
    onSealBoardProject,
    askLead,
    openSessionFromBoard,
    askDeleteProject,
    deletingProjectId,
    closeDeleteProject,
    sealingProjectId,
    closeSealProject,
    currentDialog,
    otherDialog,
    otherDialogCount,
    createSession,
    showCreateProject,
    projectFolders,
    onCreateWorkspace,
    onCreateProject,
    closeCreateWorkspace,
    closeCreateProject,
    purgeScope,
    onPurgeArchived,
    closePurge,
    addAgentFor,
    openAddAgent,
    closeAddAgent,
    showCodexSetup,
    openCodexSetup,
    closeCodexSetup,
  };
}
