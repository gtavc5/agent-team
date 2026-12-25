import { t, useT } from "./ui/i18n/chat";
import { exitPopup } from "./ui/useExitMotion";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { SessionLinkContext } from "./chat/messages";
import { MobileMenuButton } from "./sidebar/MobileMenuButton";
import { SidebarPane } from "./shell/SidebarPane";
import {
  BoardFallback,
  WorkspaceDialogAlertHost,
  WorkspaceModalsHost,
} from "./shell/WorkspaceModalsHost";
import {
  WorkspaceView,
  type SwitchAction,
  type WorkspaceShellActions,
} from "./shell/WorkspaceView";
import type { ServerClient } from "./state/serverClient";
import {
  ServerProvider,
  useLastError,
  useProject,
  useServerClient,
  useServerSelector,
} from "./state/serverContext";
import { UiBuildProvider } from "./state/uiBuilds";
import { recordTelemetry } from "./ui/telemetry";
import { recordTelemetryEvent } from "./ui/telemetryEvents";
import { useMedia } from "./ui/useMedia";
import { PHONE } from "./ui/viewportFacts";
import type { BaseModal } from "./workspace/useWorkspaceDialogs";

export { BoardFallback };

const SIDEBAR_DEFAULT = 256;
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 500;
const SIDEBAR_SNAP = 132;

function SessionLinksProvider({ children }: { children: ReactNode }) {
  // Sessions and projects named in the chat, by their names as they are now;
  // recomputed only when one of those names changes.
  const namesKey = useServerSelector((s) =>
    [...s.workspaces, ...s.projects].map((x) => `${x.id}\t${x.name}`).join("\n"),
  );
  const sessionLinks = useMemo(() => {
    const names = new Map(namesKey.split("\n").map((l) => l.split("\t") as [string, string]));
    return { nameOf: (id: string) => names.get(id) };
  }, [namesKey]);
  return <SessionLinkContext.Provider value={sessionLinks}>{children}</SessionLinkContext.Provider>;
}

// Server errors (busy agent, cancel failures...) were previously only
// logged to the console; surface them as a dismissible toast.
function ErrorAutoClear() {
  const client = useServerClient();
  const lastError = useLastError();
  useEffect(() => {
    if (!lastError) return;
    const t = setTimeout(client.clearError, 6000);
    return () => clearTimeout(t);
  }, [lastError, client]);
  return null;
}

const ToastHost = memo(function ToastHost({
  notice,
  onClearNotice,
}: {
  notice: string | null;
  onClearNotice: () => void;
}) {
  const client = useServerClient();
  const lastError = useLastError();
  const tr = useT();
  if (!notice && !lastError) return null;
  return (
    <div className="toasts">
      {notice && (
        <div
          ref={exitPopup}
          className="info-toast"
          role="status"
          onClick={onClearNotice}
          title={tr("dismiss")}
        >
          {notice}
        </div>
      )}
      {lastError && (
        <div
          ref={exitPopup}
          className="error-toast"
          onClick={client.clearError}
          title={tr("dismiss")}
        >
          ⚠ {lastError}
        </div>
      )}
    </div>
  );
});

const NOOP_SHELL_ACTIONS: WorkspaceShellActions = {
  pendingWork: () => null,
  reading: () => false,
  saveReadingPosition: () => {},
  forgetReadingPosition: () => {},
  searchJump: () => {},
  dismissSearch: () => {},
  hidePanel: () => {},
  hidePanelOnPhone: () => {},
};

function AppShell() {
  const tr = useT();
  const client = useServerClient();
  const [notice, setNotice] = useState<string | null>(null);
  const clearNotice = useCallback(() => setNotice(null), []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  const snapshotInflight = useRef<Promise<string> | null>(null);
  const takeSnapshot = useCallback(() => {
    if (snapshotInflight.current) return snapshotInflight.current;
    // Load the dev snapshot/audit bundle on demand so it stays out of the initial entry chunk.
    const pending = import("./dev/debugSnapshot")
      .then(({ collectSnapshot, uploadSnapshot }) => {
        const snapshot = collectSnapshot();
        setNotice(t("snapshotSaving"));
        return uploadSnapshot(snapshot);
      })
      .then(
        (p) => {
          setNotice(t("snapshotSaved", { path: p }));
          return p;
        },
        (e) => {
          setNotice(t("snapshotFailed", { error: e instanceof Error ? e.message : String(e) }));
          throw e;
        },
      )
      .finally(() => {
        if (snapshotInflight.current === pending) snapshotInflight.current = null;
      });
    snapshotInflight.current = pending;
    return pending;
  }, []);

  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.repeat ||
        !e.altKey ||
        !e.shiftKey ||
        e.ctrlKey ||
        e.metaKey ||
        (e.code !== "KeyS" && e.key.toLowerCase() !== "s")
      ) {
        return;
      }
      e.preventDefault();
      // takeSnapshot already reports upload failure in the App toast.
      void takeSnapshot().catch(() => {});
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [takeSnapshot]);

  const appRef = useRef<HTMLDivElement>(null);
  const dragOrigin = useRef(0);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const shellActionsRef = useRef<WorkspaceShellActions>(NOOP_SHELL_ACTIONS);

  const [activeWsId, setRenderedWsId] = useState<string | null>(() => {
    try {
      return new URL(location.href).searchParams.get("ws") || localStorage.getItem("activeWsId");
    } catch {
      return null;
    }
  });
  // A receipt can settle after a switch is requested but before React shows it.
  const selectedWsId = useRef(activeWsId);
  const setActiveWsId = useCallback((id: string | null) => {
    selectedWsId.current = id;
    setRenderedWsId(id);
  }, []);

  const [desktopSidebar, setDesktopSidebar] = useState({
    width: SIDEBAR_DEFAULT,
    collapsed: false,
  });
  const sidebarWidth = desktopSidebar.collapsed ? 0 : desktopSidebar.width;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The drawer's overlay outlives it a moment: the second tap of a double
  // tap on a session lands on it, not on whatever the drawer just uncovered.
  const [sidebarShield, setSidebarShield] = useState(false);
  useEffect(() => {
    if (sidebarOpen) {
      setSidebarShield(true);
      return;
    }
    const t = setTimeout(() => setSidebarShield(false), 400);
    return () => clearTimeout(t);
  }, [sidebarOpen]);

  const [baseModal, setBaseModal] = useState<BaseModal | null>(null);
  const closeBaseModal = useCallback(() => setBaseModal(null), []);
  // Setup can sit above Add Agent; keep its draft mounted while sign-in runs.
  const [codexSetupOpen, setCodexSetupOpen] = useState(false);
  const openCodexSetup = useCallback(() => setCodexSetupOpen(true), []);
  const closeCodexSetup = useCallback(() => setCodexSetupOpen(false), []);
  const askDeleteProject = useCallback(
    (projectId: string) => {
      // A lead whose project has not arrived yet has nothing to delete.
      if (client.getState().projects.some((p) => p.id === projectId)) {
        setSidebarOpen(false);
        setBaseModal({ kind: "deleteProject", projectId });
      }
    },
    [client],
  );
  const askSealProject = useCallback(
    (projectId: string) => setBaseModal({ kind: "sealProject", projectId }),
    [],
  );
  const onCreateWorkspace = useCallback((path?: string) => {
    recordTelemetry("dialog.add_session", "open");
    setSidebarOpen(false);
    setBaseModal({ kind: "createSession", path: typeof path === "string" ? path : undefined });
  }, []);
  const onCreateProject = useCallback(() => {
    recordTelemetry("dialog.add_project", "open");
    setSidebarOpen(false);
    setBaseModal({ kind: "createProject" });
  }, []);
  const onPurgeArchived = useCallback((projectId: string | null) => {
    setSidebarOpen(false);
    setBaseModal({ kind: "purge", projectId });
  }, []);
  const openAddAgent = useCallback((workspaceId: string) => {
    recordTelemetry("dialog.add_agent", "open");
    setBaseModal({ kind: "addAgent", workspaceId });
  }, []);

  const [requestedBoardId, setBoardProjectId] = useState<string | null>(null);
  const boardProjectId = useProject(requestedBoardId ?? undefined)?.id ?? null;
  useEffect(() => {
    if (requestedBoardId && !boardProjectId) {
      setBoardProjectId((current) => (current === requestedBoardId ? null : current));
    }
  }, [requestedBoardId, boardProjectId]);
  const openBoard = useCallback((id: string) => {
    setSidebarOpen(false);
    shellActionsRef.current.hidePanelOnPhone?.();
    setBoardProjectId((current) => {
      if (current === id) return current;
      recordTelemetry("panel.board", "open");
      return id;
    });
  }, []);
  const leaveBoard = useCallback(() => setBoardProjectId(null), []);

  const selectWorkspace = useCallback(
    (id: string, action: SwitchAction = "workspace.switch") => {
      if (id === selectedWsId.current) return false;
      if (action) recordTelemetry(action);
      shellActionsRef.current.saveReadingPosition();
      setActiveWsId(id);
      return true;
    },
    [setActiveWsId],
  );
  const onSelectWorkspace = useCallback(
    (id: string, action?: SwitchAction) => {
      const changed = selectWorkspace(id, action);
      if (changed || action !== null) setSidebarOpen(false);
      return changed;
    },
    [selectWorkspace],
  );
  const onSelectSidebar = useCallback(
    (id: string) => onSelectWorkspace(id, "workspace.sidebar_switch"),
    [onSelectWorkspace],
  );
  // Links to other sessions (message senders, the board, the lead) can
  // outlive the session they point at.
  const openWorkspace = useCallback(
    (id: string, action?: SwitchAction) => {
      if (client.getState().workspaceIds.has(id)) return onSelectWorkspace(id, action);
      setNotice(t("sessionGone"));
      return false;
    },
    [client, onSelectWorkspace],
  );

  const onDeleteWorkspace = useCallback(
    (id: string) => {
      shellActionsRef.current.forgetReadingPosition(id);
      client.deleteWorkspace(id);
      if (selectedWsId.current === id) setActiveWsId(null);
    },
    [client, setActiveWsId],
  );
  const onReplayDemo = useCallback(() => {
    const wsId = client.startReplayDemo();
    selectWorkspace(wsId);
    setSidebarOpen(false);
  }, [client, selectWorkspace]);

  const clearSearch = useCallback(() => shellActionsRef.current.dismissSearch(), []);
  const jumpFromSearch = useCallback((wsId: string, msgId: string, query: string) => {
    setSidebarOpen(false);
    shellActionsRef.current.hidePanelOnPhone?.();
    const changed = shellActionsRef.current.searchJump(wsId, msgId, query);
    recordTelemetry("search.jump", changed ? "switched" : "stayed");
  }, []);

  const phone = useMedia(PHONE);
  const toggleWorkspaceMenu = useCallback(() => {
    if (phone) setSidebarOpen((open) => !open);
    else {
      flushSync(() =>
        setDesktopSidebar((sidebar) => ({ ...sidebar, collapsed: !sidebar.collapsed })),
      );
      if (!desktopSidebar.collapsed) return;
      sidebarRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    }
  }, [phone, desktopSidebar.collapsed]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== "b" ||
        document.querySelector('[aria-modal="true"], dialog[open]')
      )
        return;
      event.preventDefault();
      if (!event.repeat) toggleWorkspaceMenu();
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [toggleWorkspaceMenu]);

  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const open = (event: MessageEvent) => {
      const { type, wsId } = (event.data ?? {}) as { type?: unknown; wsId?: unknown };
      if (type !== "yaat.open-workspace" || typeof wsId !== "string" || !wsId) return;
      const url = new URL(location.href);
      url.searchParams.set("ws", wsId);
      history.replaceState(history.state, "", url);
      leaveBoard();
      shellActionsRef.current.hidePanel();
      onSelectWorkspace(wsId);
      // Keep an existing draft on a network outage; only login requires a navigation.
      if (!client.getState().connected) {
        void fetch("api/push/public-key")
          .then((r) => {
            if (r.status === 401) location.assign(url);
          })
          .catch(() => {});
      }
    };
    sw.addEventListener("message", open);
    return () => sw.removeEventListener("message", open);
  }, [client, onSelectWorkspace, leaveBoard]);

  useEffect(() => {
    if (activeWsId) {
      try {
        const url = new URL(location.href);
        if (url.searchParams.has("ws") && url.searchParams.get("ws") !== activeWsId) {
          url.searchParams.set("ws", activeWsId);
          history.replaceState(history.state, "", url);
        }
        localStorage.setItem("activeWsId", activeWsId);
      } catch {}
    }
  }, [activeWsId]);

  const hasActiveWs = useServerSelector((s) => !!activeWsId && s.workspaceIds.has(activeWsId));
  const fallbackWsId = useServerSelector((s) => {
    if (s.workspaces.length === 0) return activeWsId;
    if (activeWsId && s.workspaceIds.has(activeWsId)) return activeWsId;
    let best = s.workspaces[0];
    let bestTime = best.lastMessageAt ?? best.createdAt;
    for (let i = 1; i < s.workspaces.length; i++) {
      const w = s.workspaces[i];
      const t = w.lastMessageAt ?? w.createdAt;
      if (t > bestTime) {
        best = w;
        bestTime = t;
      }
    }
    return best.id;
  });
  useEffect(() => {
    if (selectedWsId.current !== activeWsId) return;
    if (fallbackWsId !== activeWsId) setActiveWsId(fallbackWsId);
  }, [fallbackWsId, activeWsId, setActiveWsId]);

  const toasts = <ToastHost notice={notice} onClearNotice={clearNotice} />;

  const shell = (
    <SessionLinksProvider>
      <ErrorAutoClear />
      <div
        className={desktopSidebar.collapsed ? "app sidebar-collapsed" : "app"}
        ref={appRef}
        style={{ "--sidebar-preferred": desktopSidebar.width + "px" } as CSSProperties}
        onClickCapture={recordTelemetryEvent}
      >
        {!hasActiveWs && toasts}
        <WorkspaceDialogAlertHost activeWsId={activeWsId} onSelectWorkspace={onSelectWorkspace} />
        <MobileMenuButton
          activeWsId={activeWsId}
          expanded={phone ? sidebarOpen : !desktopSidebar.collapsed}
          compact={!phone && desktopSidebar.width < 252}
          onClick={toggleWorkspaceMenu}
        />
        {(sidebarOpen || sidebarShield) && (
          <div
            data-ui-busy="overlay"
            className={`sidebar-overlay${sidebarOpen ? "" : " closing"}`}
            onClick={() => setSidebarOpen(false)}
          />
        )}
        <div
          className={`sidebar${sidebarOpen ? " sidebar-open" : ""}`}
          ref={sidebarRef}
          id="workspace-sidebar"
        >
          <SidebarPane
            activeWsId={activeWsId}
            sidebarOpen={sidebarOpen}
            onSelect={onSelectSidebar}
            onDelete={onDeleteWorkspace}
            onDeleteProject={askDeleteProject}
            onJump={jumpFromSearch}
            onSearchClear={clearSearch}
            onCreate={onCreateWorkspace}
            onCreateProject={onCreateProject}
            onReplayDemo={onReplayDemo}
            onPurgeArchived={onPurgeArchived}
            onDebugSnapshot={takeSnapshot}
          />
        </div>

        <div
          className="resize-handle"
          role="separator"
          aria-label={tr("sidebarName")}
          aria-orientation="vertical"
          aria-valuemin={0}
          title={tr("sidebarResize")}
          aria-controls="workspace-sidebar"
          aria-valuetext={
            desktopSidebar.collapsed
              ? tr("sidebarCollapsed")
              : tr("sidebarPixels", { count: sidebarWidth })
          }
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onFocus={(event) => {
            if (event.currentTarget.matches(":focus-visible")) {
              event.currentTarget.style.removeProperty("--resize-y");
            }
          }}
          onPointerEnter={(event) => {
            event.currentTarget.style.setProperty(
              "--resize-y",
              `${event.clientY - event.currentTarget.getBoundingClientRect().top}px`,
            );
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            // Snapping the sidebar shut removes its box while the handle keeps capture.
            const handle = event.currentTarget;
            handle.style.setProperty(
              "--resize-y",
              `${event.clientY - handle.getBoundingClientRect().top}px`,
            );
            dragOrigin.current =
              handle.getBoundingClientRect().left +
              handle.offsetWidth / 2 -
              (sidebarRef.current?.offsetWidth ?? 0);
            handle.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const handle = event.currentTarget;
            handle.style.setProperty(
              "--resize-y",
              `${event.clientY - handle.getBoundingClientRect().top}px`,
            );
            if (!handle.hasPointerCapture(event.pointerId)) return;
            const rawWidth = Math.round(event.clientX - dragOrigin.current);
            setDesktopSidebar((sidebar) =>
              rawWidth < SIDEBAR_SNAP
                ? { ...sidebar, collapsed: true }
                : {
                    width: Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, rawWidth)),
                    collapsed: false,
                  },
            );
          }}
          onDoubleClick={() => setDesktopSidebar({ width: SIDEBAR_DEFAULT, collapsed: false })}
          onKeyDown={(event) => {
            if (!["Enter", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
            event.preventDefault();
            setDesktopSidebar((sidebar) => ({
              ...sidebar,
              collapsed: event.key === "Enter" ? !sidebar.collapsed : event.key === "ArrowLeft",
            }));
          }}
        />

        <WorkspaceView
          appRef={appRef}
          activeWsId={activeWsId}
          selectedWsId={selectedWsId}
          boardProjectId={boardProjectId}
          openBoard={openBoard}
          openWorkspace={openWorkspace}
          selectWorkspace={selectWorkspace}
          openAddAgent={openAddAgent}
          openCodexSetup={openCodexSetup}
          onCreateWorkspace={onCreateWorkspace}
          setNotice={setNotice}
          toasts={toasts}
          shellActionsRef={shellActionsRef}
        />

        <WorkspaceModalsHost
          activeWsId={activeWsId}
          base={baseModal}
          closeBase={closeBaseModal}
          codexSetupOpen={codexSetupOpen}
          openCodexSetup={openCodexSetup}
          closeCodexSetup={closeCodexSetup}
          boardProjectId={boardProjectId}
          leaveBoard={leaveBoard}
          openWorkspace={openWorkspace}
          askDeleteProject={askDeleteProject}
          askSealProject={askSealProject}
        />
      </div>
    </SessionLinksProvider>
  );
  return import.meta.env.DEV ? (
    shell
  ) : (
    <UiBuildProvider work={shellActionsRef} workspace={activeWsId}>
      {shell}
    </UiBuildProvider>
  );
}

export function App({ client }: { client?: ServerClient } = {}) {
  return (
    <ServerProvider client={client}>
      <AppShell />
    </ServerProvider>
  );
}
