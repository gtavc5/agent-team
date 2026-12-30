import { useT } from "../ui/i18n/chat";
import type { ComponentProps, ReactNode } from "react";
import type { ArchivedTarget } from "../../../shared/ws-protocol";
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

export { WorkspaceDialogAlert } from "./WorkspaceDialogAlert";

export type ArchiveDeletion =
  | { kind: "purge"; projectId: string | null }
  | { kind: "deleteMatches"; query: string; projectName?: string; targets: ArchivedTarget[] };

export type BaseModal =
  | { kind: "createSession"; path: string }
  | { kind: "createProject" }
  | { kind: "createChat" }
  | ArchiveDeletion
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
    archiveDeletionUnavailable?: string;
  };

// The view needs a narrow set of actions, independently of catalog updates.
interface ModalActions {
  recheckCodexAuth: CodexSetupProps["onRecheck"];
  listDirs: CreateWorkspaceProps["onListDirs"];
  createWorkspace: CreateWorkspaceProps["onCreate"];
  createChat: AddAgentProps["onAdd"];
  createProject: ComponentProps<typeof CreateProjectDialog>["onCreate"];
  purgeArchived: (projectId: string | null) => void;
  deleteArchivedMatches: (targets: ArchivedTarget[]) => void;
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
  const tr = useT();
  const { dialogs, currentDialog, board, projects, workspaces, actions, catalog } = props;
  const { base, closeBase, codexSetupOpen, openCodexSetup, closeCodexSetup } = dialogs;
  const { presets, models, codexAuth, recheckingCodexAuth, hosts, dirSuggestions } = catalog;
  const targetProject =
    base && "projectId" in base ? projects.find((p) => p.id === base.projectId) : undefined;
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

      {base?.kind === "deleteMatches" && (
        <ConfirmDialog
          {...matchCopy(base)}
          danger
          disabledReason={catalog.archiveDeletionUnavailable}
          onConfirm={() => actions.deleteArchivedMatches(base.targets)}
          onClose={closeBase}
        />
      )}

      {base?.kind === "purge" && (
        <ConfirmDialog
          {...purgeCopy(workspaces, base.projectId, targetProject?.name)}
          danger
          onConfirm={() => actions.purgeArchived(base.projectId)}
          onClose={closeBase}
        />
      )}

      {/* The shell loads the board; its confirmations must mount above it. */}
      {board}

      {base?.kind === "sealProject" && (
        <ConfirmDialog
          title={tr("sealProject")}
          body={tr("sealBody")}
          confirmLabel={tr("sealProject")}
          danger
          onConfirm={() => actions.sealProject(base.projectId)}
          onClose={closeBase}
        />
      )}

      {base?.kind === "deleteProject" && targetProject && (
        <ConfirmDialog
          title={tr("deleteProjectTitle", { name: targetProject.name })}
          body={deleteProjectBody(workspaces, targetProject, tr)}
          confirmLabel={tr("deleteProject")}
          danger
          onConfirm={() => actions.deleteProject(targetProject.id)}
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

function matchCopy({
  targets,
  query,
  projectName,
}: Extract<ArchiveDeletion, { kind: "deleteMatches" }>) {
  const chats = targets.filter((t) => t.projectId === null).length;
  const sessions = targets.length - chats;
  const count = [
    sessions && `${sessions} archived session${sessions === 1 ? "" : "s"}`,
    chats && `${chats} archived chat${chats === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" and ");
  const scope = projectName ? ` in ${projectName}` : sessions ? " across projects" : "";
  return {
    title: `Delete ${count}?`,
    body:
      `Permanently deletes matches for “${query}”${scope}, including messages and Asides.` +
      (chats ? " Unshared YAAT scratch files are also deleted." : ""),
    confirmLabel: `Delete ${targets.length} match${targets.length === 1 ? "" : "es"}`,
  };
}

function purgeCopy(workspaces: Workspace[], projectId: string | null, name?: string) {
  // Only an unfiltered archive offers a scope-wide purge. Leads are excluded.
  const count = workspaces.filter(
    (w) =>
      w.archivedAt != null &&
      w.projectLink?.role !== "lead" &&
      (w.projectLink?.projectId ?? null) === projectId,
  ).length;
  const chats = projectId === null;
  const noun = chats ? "chat" : "session";
  const items = count === 1 ? noun : `${noun}s`;
  const total = count === 1 ? "1" : `all ${count}`;
  return {
    title: chats ? "Delete archived chats?" : `Delete archived sessions in ${name ?? projectId}?`,
    body:
      `Permanently deletes ${total} archived ${items}, including ${count === 1 ? "its" : "their"} messages and Asides.` +
      (chats ? " Unshared YAAT scratch files are also deleted." : ""),
    confirmLabel: `Delete ${count} ${items}`,
  };
}

function deleteProjectBody(
  workspaces: Workspace[],
  project: Project,
  tr: ReturnType<typeof useT>,
): string {
  const sessions = workspaces.filter(
    (w) => w.projectLink?.projectId === project.id && w.projectLink.role === "worker",
  ).length;
  const kept =
    sessions === 0 ? "" : sessions === 1 ? tr("keptOne") : tr("keptMany", { count: sessions });
  return tr("deleteProjectBody", { kept });
}
