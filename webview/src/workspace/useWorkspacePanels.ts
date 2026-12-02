import { useT } from "../i18n/chat";
import { useCallback, useMemo, useRef, useState } from "react";
import { splitFileRef, type FileOpenOptions, type FileRef } from "../chat/fileRef";
import type { RailItem } from "../panels/Rail";
import { workCount } from "../panels/SessionTasks";
import { fileRoots, scopeSessions, sessionState } from "../panels/scope";
import type { Project, Workspace } from "../state/useServer";
import { recordTelemetry } from "../telemetry";
import { PHONE } from "../viewport/facts";
import { readSetting, writeSetting } from "./viewSettings";

type PanelId = "agents" | "files" | "changes" | "stats";
const WORKSPACE_ROOT: FileRef = { path: "." };

function createFileOpeners(
  show: (workspace: string, ref: FileRef, scope: string) => void,
  active: { current: string | null },
) {
  const openers = new Map<string, (ref: string, options?: FileOpenOptions) => void>();
  return (workspace: string) => {
    let open = openers.get(workspace);
    if (!open) {
      open = (ref, options) => {
        recordTelemetry("chat.file_link");
        show(
          workspace,
          options?.literalPath ? { path: ref, literalPath: true } : splitFileRef(ref),
          active.current ?? workspace,
        );
      };
      openers.set(workspace, open);
    }
    return open;
  };
}

// A panel width the user dragged to, saved; null for the automatic one.
function useSavedWidth(key: string): [number | null, (width: number | null) => void] {
  const [width, setWidth] = useState(() => Number(readSetting(key)) || null);
  const save = useCallback(
    (w: number | null) => {
      setWidth(w);
      writeSetting(key, w === null ? null : String(w));
    },
    [key],
  );
  return [width, save];
}

export function useWorkspacePanels({
  activeWsId,
  activeWs,
  activeProject,
  workspaces,
  sidebarWidth,
  boardProjectId,
  openBoard,
}: {
  activeWsId: string | null;
  activeWs: Workspace | undefined;
  activeProject: Project | undefined;
  workspaces: Workspace[];
  sidebarWidth: number;
  boardProjectId: string | null;
  openBoard: (id: string) => void;
}) {
  const tr = useT();
  const activeWsIdRef = useRef(activeWsId);
  activeWsIdRef.current = activeWsId;
  // The side panel open beside the chat: pinned (the chat makes room),
  // floating over it, or maximised over the chat area until it closes.
  // Pinning persists, and so does a width once dragged; code needs more
  // room than the lists, so the Files panel has its own.
  const [openPanel, setOpenPanel] = useState<PanelId | null>(null);
  // Pinned unless chosen otherwise: floating over the chat, a panel cuts its
  // lines mid-word and covers Send (its width always leaves the chat room).
  const [panelPinned, setPanelPinned] = useState(() => readSetting("panelDock") !== "0");
  // Maximised for the workspace it was maximised in: opening another one
  // shows its chat.
  const [maxFor, setMaxFor] = useState<string | null>(null);
  const panelMax = maxFor !== null && maxFor === activeWsId;
  const [listWidth, setListWidth] = useSavedWidth("listPanelWidth");
  const [filesWidth, setFilesWidth] = useSavedWidth("filesPanelWidth");
  const togglePanel = useCallback(
    (id: PanelId) => {
      setOpenPanel(openPanel === id ? null : id);
      setMaxFor(null);
    },
    [openPanel],
  );
  const hidePanel = useCallback(() => setOpenPanel(null), []);
  const hidePanelOnPhone = useCallback(() => {
    if (window.matchMedia?.(PHONE).matches) hidePanel();
  }, [hidePanel]);
  const revealComposer = useCallback(() => {
    hidePanelOnPhone();
    setMaxFor(null);
  }, [hidePanelOnPhone]);
  const closePanel = useCallback(() => {
    recordTelemetry("panel.close");
    hidePanel();
    setMaxFor(null);
  }, [hidePanel]);
  const toggleMax = useCallback(
    () => setMaxFor((m) => (m === activeWsId ? null : activeWsId)),
    [activeWsId],
  );
  // What the Files panel shows for each session: the last path named in its
  // chat (relative to the workspace it was named in), or else the session's
  // own folder. `seq` starts the panel over for each file opened.
  const [fileTargets, setFileTargets] = useState<
    Record<string, { wsId: string; ref: FileRef; seq: number }>
  >({});
  const fileSeq = useRef(0);
  const showFile = useCallback((wsId: string, ref: FileRef, session: string) => {
    const seq = ++fileSeq.current;
    setFileTargets((t) => ({ ...t, [session]: { wsId, ref, seq } }));
    setOpenPanel("files");
  }, []);
  const togglePin = useCallback(() => {
    writeSetting("panelDock", panelPinned ? "0" : "1");
    setPanelPinned(!panelPinned);
  }, [panelPinned]);
  // What the side panels cover: the project's sessions, or this workspace.
  const scope = useMemo(
    () => scopeSessions(activeWs, workspaces, activeProject),
    [activeWs, workspaces, activeProject],
  );
  // From a project's lead, the Agents panel is the project's overview; from
  // any other session, that session alone.
  const overview = activeWs?.projectLink?.role === "lead";
  const panelSessions = useMemo(
    () => (overview ? scope : activeWs ? [activeWs] : []),
    [overview, scope, activeWs],
  );
  function panelItem(
    id: PanelId,
    label: string,
    extra?: Pick<RailItem, "badge" | "quiet">,
  ): RailItem {
    return {
      id,
      label,
      icon: id,
      active: openPanel === id,
      telemetry: openPanel === id ? "panel.close" : id === "changes" ? "panel.diff" : `panel.${id}`,
      onClick: () => togglePanel(id),
      ...extra,
    };
  }
  const railItems: RailItem[] = [
    ...(activeProject
      ? [
          {
            id: "board",
            label: tr("objectivesOf", { name: activeProject.name }),
            icon: "board" as const,
            page: true,
            active: boardProjectId === activeProject.id,
            onClick: () => openBoard(activeProject.id),
          },
        ]
      : []),
    panelItem("agents", tr("agentsAndSessions"), {
      badge:
        panelSessions.filter((w) => sessionState(w) === "working").length +
        workCount(panelSessions),
    }),
    panelItem("files", tr("files")),
    panelItem("changes", tr("changes"), { quiet: true }),
    panelItem("stats", tr("sessionStats")),
  ];
  const fileScope = activeWsId ?? "";
  const files =
    fileTargets[fileScope] ?? (activeWs && { wsId: activeWs.id, ref: WORKSPACE_ROOT, seq: 0 });
  // Where the reader went in the panel, kept for the session without
  // starting the panel over.
  const keepFile = (ref: FileRef) =>
    files && setFileTargets((t) => ({ ...t, [fileScope]: { ...files, ref } }));
  const roots = useMemo(() => fileRoots(scope), [scope]);
  // Opens a file named in the chat, relative to a workspace's folder: a
  // message delivered from another session names paths in that session's.
  const fileOpener = useMemo(() => createFileOpeners(showFile, activeWsIdRef), [showFile]);
  const panelChrome = {
    pinned: panelPinned,
    maximized: panelMax,
    inset: sidebarWidth,
    onPin: togglePin,
    onMaximize: toggleMax,
    onClose: closePanel,
  };
  const listChrome = { ...panelChrome, width: listWidth, onWidth: setListWidth };
  const filesChrome = {
    ...panelChrome,
    kind: "wide" as const,
    flush: true,
    width: filesWidth,
    onWidth: setFilesWidth,
  };

  return {
    openPanel,
    togglePanel,
    hidePanel,
    hidePanelOnPhone,
    revealComposer,
    overview,
    panelSessions,
    railItems,
    fileScope,
    files,
    roots,
    showFile,
    keepFile,
    fileOpener,
    listChrome,
    filesChrome,
  };
}
