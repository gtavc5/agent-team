import { useCallback, useMemo, useRef, useState } from "react";
import type { Project, UiDialogRequest } from "../domain/client";
import { selectUiDialogs } from "../state/uiDialogs";
import { recordTelemetry } from "../ui/telemetry";

export type BaseModal =
  | { kind: "createSession"; path?: string }
  | { kind: "createProject" }
  | { kind: "purge"; projectId: string | null }
  | { kind: "deleteProject"; projectId: string }
  | { kind: "sealProject"; projectId: string }
  | { kind: "addAgent"; workspaceId: string };

export function useWorkspaceDialogs({
  activeWsId,
  projects,
  pendingDialogs,
}: {
  activeWsId: string | null;
  projects: Project[];
  pendingDialogs: readonly UiDialogRequest[];
}) {
  const [base, setBase] = useState<BaseModal | null>(null);
  const closeBase = useCallback(() => setBase(null), []);
  // Setup can sit above Add Agent; keep its draft mounted while sign-in runs.
  const [codexSetupOpen, setCodexSetupOpen] = useState(false);
  const openCodexSetup = useCallback(() => setCodexSetupOpen(true), []);
  const closeCodexSetup = useCallback(() => setCodexSetupOpen(false), []);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const askDeleteProject = useCallback((projectId: string) => {
    // A lead whose project has not arrived yet has nothing to delete.
    if (projectsRef.current.some((p) => p.id === projectId))
      setBase({ kind: "deleteProject", projectId });
  }, []);
  const askSealProject = useCallback(
    (projectId: string) => setBase({ kind: "sealProject", projectId }),
    [],
  );
  const onCreateWorkspace = useCallback((path?: string) => {
    recordTelemetry("dialog.add_session", "open");
    setBase({ kind: "createSession", path: typeof path === "string" ? path : undefined });
  }, []);
  const onCreateProject = useCallback(() => {
    recordTelemetry("dialog.add_project", "open");
    setBase({ kind: "createProject" });
  }, []);
  const onPurgeArchived = useCallback(
    (projectId: string | null) => setBase({ kind: "purge", projectId }),
    [],
  );
  const openAddAgent = useCallback((workspaceId: string) => {
    recordTelemetry("dialog.add_agent", "open");
    setBase({ kind: "addAgent", workspaceId });
  }, []);
  const requests = useMemo(
    () => selectUiDialogs(pendingDialogs, activeWsId),
    [pendingDialogs, activeWsId],
  );

  return {
    base,
    closeBase,
    codexSetupOpen,
    openCodexSetup,
    closeCodexSetup,
    requests,
    onCreateWorkspace,
    onCreateProject,
    onPurgeArchived,
    askDeleteProject,
    askSealProject,
    openAddAgent,
  };
}

type WorkspaceDialogs = ReturnType<typeof useWorkspaceDialogs>;
export type WorkspaceModalState = Pick<
  WorkspaceDialogs,
  "base" | "closeBase" | "codexSetupOpen" | "openCodexSetup" | "closeCodexSetup" | "requests"
>;
