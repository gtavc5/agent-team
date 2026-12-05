import type { ComponentProps, ReactNode } from "react";
import type { Project, UiDialogRequest, Workspace } from "../domain/client";
import { uiDialogKey } from "../state/uiDialogs";
import {
  AddAgentDialog,
  CodexSetupDialog,
  ConfirmDialog,
  CreateProjectDialog,
  CreateWorkspaceDialog,
} from "./dialogs";
import { UiDialogModal } from "./UiDialogModal";
import type { WorkspaceModalState } from "./useWorkspaceDialogs";

type AddAgentProps = ComponentProps<typeof AddAgentDialog>;
type CodexSetupProps = ComponentProps<typeof CodexSetupDialog>;
type CreateWorkspaceProps = ComponentProps<typeof CreateWorkspaceDialog>;
type UiDialogProps = ComponentProps<typeof UiDialogModal>;
type ModalConnection = Pick<AddAgentProps, "presets" | "models"> &
  Pick<CodexSetupProps, "codexAuth"> &
  Pick<CreateWorkspaceProps, "hosts" | "dirSuggestions"> & {
    recheckingCodexAuth: CodexSetupProps["rechecking"];
    recheckCodexAuth: CodexSetupProps["onRecheck"];
    listDirs: CreateWorkspaceProps["onListDirs"];
    createWorkspace: CreateWorkspaceProps["onCreate"];
    createProject: ComponentProps<typeof CreateProjectDialog>["onCreate"];
    purgeArchived: (projectId: string | null) => void;
    sealProject: (projectId: string) => void;
    deleteProject: (projectId: string) => void;
    addAgent: (workspaceId: string, ...agent: Parameters<AddAgentProps["onAdd"]>) => void;
    interrupt: (workspaceId: string, agentIds: string[], dialog: UiDialogRequest) => void;
    setUiDialogDraft: UiDialogProps["onDraftChange"];
    respondUiDialog: UiDialogProps["onRespond"];
  };

interface WorkspaceModalsProps {
  dialogs: WorkspaceModalState;
  board?: ReactNode;
  projects: Project[];
  workspaces: Workspace[];
  connection: ModalConnection;
}

export function WorkspaceModals(props: WorkspaceModalsProps) {
  const { dialogs, board, projects, workspaces, connection } = props;
  const { base, closeBase, codexSetupOpen, openCodexSetup, closeCodexSetup } = dialogs;
  const { currentDialog } = dialogs.requests;
  const {
    presets,
    models,
    codexAuth,
    recheckingCodexAuth,
    recheckCodexAuth,
    hosts,
    listDirs,
    dirSuggestions,
    createWorkspace,
    createProject,
    purgeArchived,
    sealProject,
    deleteProject,
    addAgent,
    interrupt,
    setUiDialogDraft,
    respondUiDialog,
  } = connection;

  const projectToDelete =
    base?.kind === "deleteProject" ? projects.find((p) => p.id === base.projectId) : undefined;
  const addAgentWorkspace =
    base?.kind === "addAgent" ? workspaces.find((w) => w.id === base.workspaceId) : undefined;
  const addAgentProjectId = addAgentWorkspace?.projectLink?.projectId;
  const addAgentProjectSealed = projects.some(
    (p) => p.id === addAgentProjectId && p.status === "sealed",
  );

  return (
    <>
      {base?.kind === "createProject" && (
        <CreateProjectDialog
          onClose={closeBase}
          onCreate={createProject}
          hosts={hosts}
          onListDirs={listDirs}
          dirSuggestions={dirSuggestions}
        />
      )}

      {base?.kind === "createSession" && (
        <CreateWorkspaceDialog
          hosts={hosts}
          onClose={closeBase}
          onCreate={createWorkspace}
          onListDirs={listDirs}
          dirSuggestions={dirSuggestions}
          initialPath={base.path}
          projectFolders={[
            ...projects.flatMap((p) => (p.root ? [p.root] : [])),
            ...workspaces.filter((w) => w.projectLink).map((w) => w.cwd),
          ]}
        />
      )}

      {base?.kind === "purge" && (
        <ConfirmDialog
          title="Delete archived sessions"
          body={purgeBody(workspaces, projects, base.projectId)}
          confirmLabel="Delete all"
          danger
          onConfirm={() => purgeArchived(base.projectId)}
          onClose={closeBase}
        />
      )}

      {/* The shell loads the board; its confirmations must mount above it. */}
      {board}

      {base?.kind === "sealProject" && (
        <ConfirmDialog
          title="Seal project"
          body="Sealing stops its sessions and makes its history, board and notes permanently read-only."
          confirmLabel="Seal project"
          danger
          onConfirm={() => sealProject(base.projectId)}
          onClose={closeBase}
        />
      )}

      {projectToDelete && (
        <ConfirmDialog
          title={`Delete project ${projectToDelete.name}`}
          body={deleteProjectBody(workspaces, projectToDelete)}
          confirmLabel="Delete project"
          danger
          onConfirm={() => deleteProject(projectToDelete.id)}
          onClose={closeBase}
        />
      )}

      {currentDialog && (
        <UiDialogModal
          key={uiDialogKey(currentDialog)}
          dialog={currentDialog}
          onDraftChange={setUiDialogDraft}
          onRespond={respondUiDialog}
          onStop={() =>
            interrupt(currentDialog.workspaceId, [currentDialog.agentId], currentDialog)
          }
        />
      )}

      {base?.kind === "addAgent" && addAgentWorkspace && !addAgentProjectSealed && (
        <AddAgentDialog
          presets={presets}
          models={models}
          codexAuth={codexAuth}
          onOpenCodexSetup={openCodexSetup}
          suspended={codexSetupOpen}
          onClose={closeBase}
          onAdd={(...agent) => addAgent(base.workspaceId, ...agent)}
        />
      )}

      {codexSetupOpen && (
        <CodexSetupDialog
          codexAuth={codexAuth}
          rechecking={recheckingCodexAuth}
          onRecheck={recheckCodexAuth}
          onClose={closeCodexSetup}
        />
      )}
    </>
  );
}

export function WorkspaceDialogAlert({
  requests: { otherDialog, otherDialogCount },
  onSelectWorkspace,
}: {
  requests: WorkspaceModalState["requests"];
  onSelectWorkspace: (id: string) => void;
}) {
  if (!otherDialog) return null;
  return (
    <div className="ui-dialog-alert" role="alert">
      <span>
        {otherDialogCount} other session{otherDialogCount === 1 ? "" : "s"} waiting for your
        response
      </span>
      <button type="button" onClick={() => onSelectWorkspace(otherDialog.workspaceId)}>
        Open session
      </button>
    </div>
  );
}

function purgeBody(workspaces: Workspace[], projects: Project[], projectId: string | null): string {
  const known = new Set(projects.map((p) => p.id));
  const project = projects.find((p) => p.id === projectId);
  // A project's lead is never purged: the project goes with it.
  const doomed = workspaces.filter((w) => {
    const link = w.projectLink && known.has(w.projectLink.projectId) ? w.projectLink : null;
    if (w.archivedAt == null || link?.role === "lead") return false;
    return projectId === null ? !link : link?.projectId === projectId;
  });
  const whose = project ? ` of ${project.name}` : " that belong to no project";
  return `Permanently delete the ${doomed.length} archived session(s)${whose}, with their message history and logs.`;
}

function deleteProjectBody(workspaces: Workspace[], project: Project): string {
  const sessions = workspaces.filter(
    (w) => w.projectLink?.projectId === project.id && w.projectLink.role === "worker",
  ).length;
  const body = "Deletes its lead session, objectives and notes.";
  if (sessions === 0) return body;
  if (sessions === 1) return `${body} The session it started stays as a plain workspace.`;
  return `${body} The ${sessions} sessions it started stay as plain workspaces.`;
}
