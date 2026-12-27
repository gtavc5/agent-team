import { Toast } from "../ui/Toast";
import type { ComponentProps, ReactNode } from "react";
import type { Project, UiDialogRequest, Workspace } from "../domain/client";
import { uiDialogKey, type selectUiDialogs } from "../state/uiDialogs";
import {
  AddAgentDialog,
  CodexSetupDialog,
  ConfirmDialog,
  CreateProjectDialog,
  CreateWorkspaceDialog,
} from "./dialogs";
import { UiDialogModal } from "./UiDialogModal";

export type BaseModal =
  | { kind: "createSession"; path?: string }
  | { kind: "createProject" }
  | { kind: "createChat" }
  | { kind: "purge"; projectId: string | null }
  | { kind: "deleteProject"; projectId: string }
  | { kind: "sealProject"; projectId: string }
  | { kind: "addAgent"; workspaceId: string };

export interface ModalControls {
  base: BaseModal | null;
  closeBase: () => void;
  codexSetupOpen: boolean;
  openCodexSetup: () => void;
  closeCodexSetup: () => void;
}

type AddAgentProps = ComponentProps<typeof AddAgentDialog>;
type CodexSetupProps = ComponentProps<typeof CodexSetupDialog>;
type CreateWorkspaceProps = ComponentProps<typeof CreateWorkspaceDialog>;
type UiDialogProps = ComponentProps<typeof UiDialogModal>;
type ModalCatalog = Pick<AddAgentProps, "presets" | "models"> &
  Pick<CodexSetupProps, "codexAuth"> &
  Pick<CreateWorkspaceProps, "hosts" | "dirSuggestions"> & {
    recheckingCodexAuth: CodexSetupProps["rechecking"];
  };

// The view needs a narrow set of actions, independently of catalog updates.
interface ModalActions {
  recheckCodexAuth: CodexSetupProps["onRecheck"];
  listDirs: CreateWorkspaceProps["onListDirs"];
  createWorkspace: CreateWorkspaceProps["onCreate"];
  createChat: AddAgentProps["onAdd"];
  createProject: ComponentProps<typeof CreateProjectDialog>["onCreate"];
  purgeArchived: (projectId: string | null) => void;
  sealProject: (projectId: string) => void;
  deleteProject: (projectId: string) => void;
  addAgent: (workspaceId: string, ...agent: Parameters<AddAgentProps["onAdd"]>) => void;
  interrupt: (workspaceId: string, agentIds: string[], dialog: UiDialogRequest) => void;
  setUiDialogDraft: UiDialogProps["onDraftChange"];
  respondUiDialog: UiDialogProps["onRespond"];
}

interface WorkspaceModalsProps {
  dialogs: ModalControls;
  currentDialog?: UiDialogRequest;
  board?: ReactNode;
  projects: Project[];
  workspaces: Workspace[];
  catalog: ModalCatalog;
  actions: ModalActions;
}

export function WorkspaceModals(props: WorkspaceModalsProps) {
  const { dialogs, currentDialog, board, projects, workspaces, actions, catalog } = props;
  const { base, closeBase, codexSetupOpen, openCodexSetup, closeCodexSetup } = dialogs;
  const { presets, models, codexAuth, recheckingCodexAuth, hosts, dirSuggestions } = catalog;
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
          onCreate={actions.createProject}
          hosts={hosts}
          onListDirs={actions.listDirs}
          dirSuggestions={dirSuggestions}
        />
      )}

      {base?.kind === "createSession" && (
        <CreateWorkspaceDialog
          hosts={hosts}
          onClose={closeBase}
          onCreate={actions.createWorkspace}
          onListDirs={actions.listDirs}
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
          onConfirm={() => actions.purgeArchived(base.projectId)}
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
          onConfirm={() => actions.sealProject(base.projectId)}
          onClose={closeBase}
        />
      )}

      {projectToDelete && (
        <ConfirmDialog
          title={`Delete project ${projectToDelete.name}`}
          body={deleteProjectBody(workspaces, projectToDelete)}
          confirmLabel="Delete project"
          danger
          onConfirm={() => actions.deleteProject(projectToDelete.id)}
          onClose={closeBase}
        />
      )}

      {currentDialog && (
        <UiDialogModal
          key={uiDialogKey(currentDialog)}
          dialog={currentDialog}
          onDraftChange={actions.setUiDialogDraft}
          onRespond={actions.respondUiDialog}
          onStop={() =>
            actions.interrupt(currentDialog.workspaceId, [currentDialog.agentId], currentDialog)
          }
        />
      )}

      {(base?.kind === "createChat" ||
        (base?.kind === "addAgent" && addAgentWorkspace && !addAgentProjectSealed)) && (
        <AddAgentDialog
          key={base.kind}
          newChat={base.kind === "createChat"}
          presets={presets}
          models={models}
          codexAuth={codexAuth}
          onOpenCodexSetup={openCodexSetup}
          suspended={codexSetupOpen}
          onClose={closeBase}
          onAdd={
            base.kind === "createChat"
              ? actions.createChat
              : (...agent) => actions.addAgent(base.workspaceId, ...agent)
          }
        />
      )}

      {codexSetupOpen && (
        <CodexSetupDialog
          codexAuth={codexAuth}
          rechecking={recheckingCodexAuth}
          onRecheck={actions.recheckCodexAuth}
          onClose={closeCodexSetup}
        />
      )}
    </>
  );
}

export function WorkspaceDialogAlert({
  requests: { currentDialog, otherDialog, otherDialogCount },
  onSelectWorkspace,
}: {
  requests: ReturnType<typeof selectUiDialogs>;
  onSelectWorkspace: (id: string) => void;
}) {
  if (currentDialog || !otherDialog) return null;
  return (
    <Toast
      role="alert"
      tone="warning"
      title={
        otherDialogCount === 1 ? "1 session needs you" : `${otherDialogCount} sessions need you`
      }
    >
      <button
        type="button"
        className="btn-inline btn-quiet"
        onClick={() => onSelectWorkspace(otherDialog.workspaceId)}
      >
        Open session
      </button>
    </Toast>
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
