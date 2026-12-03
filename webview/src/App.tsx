import { SubagentTraceContext } from "./chat/subagentTrace";
import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { recordTelemetry } from "./telemetry";
import { recordTelemetryEvent, telemetryTarget } from "./telemetryEvents";
import { PHONE } from "./viewport/facts";
import {
  AUTO_RELOAD,
  useServer,
  type AgentInfo,
  type CommandInfo,
  type IssueModules,
  type Project,
  type Workspace,
} from "./state/useServer";
import { groupWorkspaces } from "./sidebar/groups";
import { inactiveTranscriptBytes } from "./state/transcriptRetention";
import { agentQueues, agentState, isAgentActive, pillLabel } from "./workspace/agents";
import { fitComposer, useComposerDraft } from "./composer/useComposerDraft";
import { StopControl } from "./composer/StopControl";
import { TargetAgentSelect } from "./composer/TargetAgentSelect";
import { ScheduleDialog } from "./composer/ScheduleDialog";
import { SchedulePopover } from "./composer/SchedulePopover";
import { formatScheduleTime } from "./composer/scheduleTime";
import { Icon } from "./panels/Icon";
import { SidePanel } from "./panels/SidePanel";
import { Rail } from "./panels/Rail";
import { AgentsPanel, type AgentsPanelActions } from "./panels/AgentsPanel";
import { tPanel } from "./i18n/panels";
import { FilesPanel, type CodeQuote } from "./panels/FilesPanel";
import { scopeSummary, sessionState, stateSummary } from "./panels/scope";
import { FileOpenContext } from "./chat/fileRef";
import { extractImageFiles, installMacCtrlClipboard } from "./chat/clipboard";
import { installMacTextKeys } from "./chat/textKeys";
import { isImeKeyEvent } from "./chat/ime";
import { AgentAvatar } from "./workspace/avatar";
import { formatRelative, shortModel } from "./format";
import {
  MessageItem,
  MessageBoundary,
  originLabel,
  SessionLinkContext,
  workerReportPrefix,
} from "./chat/messages";
import { LocalDayProvider } from "./chat/localDay";
import {
  AddAgentDialog,
  CodexSetupDialog,
  CreateProjectDialog,
  CreateWorkspaceDialog,
  ConfirmDialog,
} from "./workspace/dialogs";
import { ExtensionUi } from "./workspace/ExtensionUi";
import { UiDialogModal } from "./workspace/UiDialogModal";
import { useDialogKeys } from "./workspace/DialogFrame";
import { LazyOverlay } from "./workspace/LazyOverlay";
import { useWorkspaceDialogs } from "./workspace/useWorkspaceDialogs";
import { useWorkspacePanels } from "./workspace/useWorkspacePanels";
import { writeSetting } from "./workspace/viewSettings";
import { uiDialogKey } from "./state/uiDialogs";
import { Sidebar } from "./sidebar/Sidebar";
import { summarizeAttention } from "./sidebar/attention";
import { MobileMenuButton } from "./sidebar/MobileMenuButton";
import { GitBar } from "./workspace/GitBar";
import { ReportSwitch } from "./workspace/ReportSwitch";
import type { SessionInfo } from "./project/BoardPage";
import { ColdHistoryHint, HistoryHint } from "./chat/HistoryHint";
import { DiagramCacheScope } from "./chat/diagramCache";
import { shouldShowJumpToLatest } from "./chat/jumpLatest";
import { useTranscriptReading } from "./viewport/useTranscriptReading";
import { t, useT } from "./i18n/chat";
import { TranscriptChoiceScope, type TranscriptChoices } from "./chat/transcriptChoices";

// Re-exported for tests and for anyone importing the old single-file layout.
export { GitBar } from "./workspace/GitBar";
export { EventItem, SubAgentItem, StepGroup, MessageItem, BannerItem } from "./chat/messages";
export {
  AddAgentDialog,
  CodexSetupDialog,
  CreateProjectDialog,
  CreateWorkspaceDialog,
  ConfirmDialog,
} from "./workspace/dialogs";
export { UiDialogModal } from "./workspace/UiDialogModal";
export { Sidebar } from "./sidebar/Sidebar";

const loadSessionStats = () =>
  import("./panels/SessionStats").then(({ SessionStats }) => ({ default: SessionStats }));

const loadBoardPage = () =>
  import("./project/BoardPage").then((module) => ({ default: module.BoardPage }));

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

export { uploadImage } from "./composer/uploadImage";

const NO_ISSUES: IssueModules = [];
type SwitchAction = "workspace.switch" | "workspace.sidebar_switch" | null;
const SCHEDULE_COMMAND: CommandInfo = {
  name: "schedule",
  description: "Schedule a message for later",
  argumentHint: "",
  source: "panel",
};

function chooseSuggestion(
  event: React.KeyboardEvent,
  options: readonly { name: string }[],
  index: number,
  setIndex: (update: (index: number) => number) => void,
  select: (name: string) => void,
  dismiss: () => void,
): boolean {
  if (!options.length) return false;
  const { key } = event;
  if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(key)) return false;
  event.preventDefault();
  if (key === "Escape") dismiss();
  else if (key === "Tab" || key === "Enter") select((options[index] ?? options[0]).name);
  else {
    const direction = key === "ArrowDown" ? 1 : -1;
    setIndex((i) => (i + direction + options.length) % options.length);
  }
  return true;
}

export function App() {
  const tr = useT();
  const {
    workspaces,
    projects,
    issues,
    connected,
    snapshotReady,
    connectionEpoch,
    setActiveTranscript,
    user,
    presets,
    models,
    codexAuth,
    recheckingCodexAuth,
    recheckCodexAuth,
    commands,
    extensionUi,
    dismissNotice,
    pendingDialogs,
    selectCommandAgent,
    respondUiDialog,
    setUiDialogDraft,
    hosts,
    systemStatus,
    quota,
    refreshQuota,
    createWorkspace,
    createProject,
    renameProject,
    sealProject,
    deleteProject,
    deleteWorkspace,
    addAgent,
    removeAgent,
    sendMessage,
    abort,
    interrupt,
    cancelWakeup,
    markSeen,
    clearContext,
    loadMessages,
    loadMessageDetails,
    requestSubagentTrace,
    cancelSubagent,
    cancelQueued,
    steerQueued,
    isSteerPending,
    createSchedule,
    actOnSchedule,
    startReplayDemo,
    lastError,
    showError,
    clearError,
    searchServer,
    searchResults,
    listDirs,
    dirSuggestions,
    archiveWorkspace,
    unarchiveWorkspace,
    setReporting,
    purgeArchived,
    archiveProject,
    archiveAfterDays,
  } = useServer();
  // Sessions and projects named in the chat, by their names as they are now;
  // recomputed only when one of those names changes.
  const namesKey = [...workspaces, ...projects].map((x) => `${x.id}\t${x.name}`).join("\n");
  const sessionLinks = useMemo(() => {
    const names = new Map(namesKey.split("\n").map((l) => l.split("\t") as [string, string]));
    return { nameOf: (id: string) => names.get(id) };
  }, [namesKey]);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);
  const takeSnapshot = useCallback(() => {
    setNotice(t("snapshotSaving"));
    return import("./dev/debugSnapshot")
      .then(({ collectSnapshot, uploadSnapshot }) => uploadSnapshot(collectSnapshot()))
      .then(
        (p) => {
          setNotice(t("snapshotSaved", { path: p }));
          return p;
        },
        (e) => {
          setNotice(t("snapshotFailed", { error: e instanceof Error ? e.message : String(e) }));
          throw e;
        },
      );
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

  // Server errors (busy agent, cancel failures...) were previously only
  // logged to the console; surface them as a dismissible toast.
  useEffect(() => {
    if (!lastError) return;
    const t = setTimeout(clearError, 6000);
    return () => clearTimeout(t);
  }, [lastError, clearError]);

  const appRef = useRef<HTMLDivElement>(null);
  // The side panels' heads are as tall as the chat header (styles.css).
  const headerRef = useCallback((el: HTMLDivElement | null) => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() =>
      appRef.current?.style.setProperty("--chat-header-height", `${el.offsetHeight}px`),
    );
    observer.observe(el, { box: "border-box" });
    return () => observer.disconnect();
  }, []);

  const [activeWsId, setRenderedWsId] = useState<string | null>(() => {
    try {
      return new URL(location.href).searchParams.get("ws") || localStorage.getItem("activeWsId");
    } catch {
      return null;
    }
  });
  // A receipt can settle after a switch is requested but before React shows it.
  const selectedWsId = useRef(activeWsId);
  const [scheduleDialog, setScheduleDialog] = useState<{
    workspaceId: string;
    agentId: string;
  } | null>(null);
  const setActiveWsId = useCallback((id: string | null) => {
    if (selectedWsId.current !== id) setScheduleDialog(null);
    selectedWsId.current = id;
    setRenderedWsId(id);
  }, []);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [cmdQuery, setCmdQuery] = useState<string | null>(null);
  const [cmdIdx, setCmdIdx] = useState(0);
  const [sidebarWidth, setSidebarWidth] = useState(260);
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const compositionEndTsRef = useRef(0);

  const draggingRef = useRef(false);

  const sortedWorkspaces = useMemo(
    () =>
      [...workspaces].sort((a, b) => {
        const aTime = a.lastMessageAt ?? a.createdAt;
        const bTime = b.lastMessageAt ?? b.createdAt;
        return bTime - aTime;
      }),
    [workspaces],
  );
  const activeWs = workspaces.find((w) => w.id === activeWsId);
  const activeProject = activeWs?.projectLink
    ? projects.find((p) => p.id === activeWs.projectLink!.projectId)
    : undefined;
  const projectSealed = activeProject?.status === "sealed";
  const dismissSuggestions = useCallback(() => {
    setMentionQuery(null);
    setCmdQuery(null);
  }, []);
  const {
    textareaRef,
    recordTextEdit,
    replaceComposerText,
    appendTextForWorkspace,
    handleQuote,
    removeQuote,
    appendImages,
    removePendingImage,
    composerHasDraft,
    onCancelQueued,
    handleSend,
    sending,
    uploading,
    quotedMsg,
    pendingImages,
    targetState,
    discussionRounds,
    setDiscussionRounds,
    handleSelectTarget,
    handleMentionAgent,
    hasInput,
  } = useComposerDraft({
    workspaceId: activeWsId,
    selectedWsId,
    agents: activeWs?.agents,
    hasComposer: !!activeWs,
    sealed: projectSealed,
    sendMessage,
    cancelQueued,
    showError,
    setNotice,
    dismissSuggestions,
  });
  useEffect(
    () => installMacCtrlClipboard(() => textareaRef.current, appendImages),
    [textareaRef, appendImages],
  );
  useEffect(() => installMacTextKeys(), []);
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

  const workspaceIds = useMemo(() => new Set(workspaces.map((w) => w.id)), [workspaces]);
  // Sidebar folder groups; explicit expand/collapse choices persist.
  const wsGroups = useMemo(() => groupWorkspaces(workspaces, projects), [workspaces, projects]);
  const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("wsGroupOverrides") ?? "{}") as Record<
        string,
        boolean
      >;
    } catch {
      return {};
    }
  });
  const toggleGroup = useCallback((key: string, expanded: boolean, onlyCollapsed = false) => {
    setGroupOverrides((prev) => {
      if (onlyCollapsed && prev[key] !== false) return prev;
      const next = { ...prev, [key]: expanded };
      writeSetting("wsGroupOverrides", JSON.stringify(next));
      return next;
    });
  }, []);

  // Switching into a workspace whose group was explicitly collapsed clears
  // that override once (e.g. jumping there from search), after which the
  // group can be collapsed again freely.
  useEffect(() => {
    if (!activeWsId) return;
    const g = wsGroups.find((grp) => grp.workspaces.some((w) => w.id === activeWsId));
    if (g) toggleGroup(g.key, true, true);
    // Deliberately keyed on the active workspace only: re-running on every
    // wsGroups identity change would instantly undo a manual collapse.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWsId]);
  const {
    activeLoaded,
    coldPage,
    messagesContainerRef,
    transcriptMessages,
    transcript,
    following,
    isFollowingTail,
    latestVisible,
    highlightMsgId,
    onStartingRow,
    onMessagesScrollTrack,
    startJump,
    jumpToMessageInActiveWs,
    jumpToLatest,
    saveReadingPosition,
    forgetReadingPosition,
  } = useTranscriptReading({
    appRef,
    textareaRef,
    activeWsId,
    activeWs,
    connected,
    snapshotReady,
    connectionEpoch,
    setActiveTranscript,
    lastError,
    loadMessages,
    setNotice,
  });
  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;

  const traceWorkspaceId = activeWs ? (activeWsId ?? undefined) : undefined;
  const traceEpoch =
    traceWorkspaceId === "replay-demo" ? 0 : connected && snapshotReady ? connectionEpoch : null;
  const traceConnection = useMemo(
    () =>
      traceWorkspaceId
        ? { workspaceId: traceWorkspaceId, epoch: traceEpoch, requestPage: requestSubagentTrace }
        : null,
    [traceWorkspaceId, traceEpoch, requestSubagentTrace],
  );
  // Message props must keep their identity across stream frames, or every
  // memoized MessageItem re-renders on each one. Handlers read the active
  // workspace at call time; settled messages get an agents list that only
  // changes when an agent's name, look or model does, not with its
  // activity, which ticks every second while a tool runs.
  const onCancelSubagent = useCallback(
    (agentId: string, taskId: string) => {
      const ws = activeWsRef.current;
      if (ws) cancelSubagent(ws.id, agentId, taskId);
    },
    [cancelSubagent],
  );
  const onLoadDetails = useCallback(
    (messageId: string) => {
      const ws = activeWsRef.current;
      if (ws) loadMessageDetails(ws.id, messageId);
    },
    [loadMessageDetails],
  );
  const agentsLook = (activeWs?.agents ?? [])
    .map((a) => [a.id, a.name, a.avatar, a.color, a.model].join("\u0000"))
    .join("\n");
  const settledAgents = useMemo<AgentInfo[]>(
    () => activeWs?.agents ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on how the agents look; see above
    [agentsLook],
  );
  const workerAgentCache = useRef(new Map<string, { look: string; agent: AgentInfo }>());
  const nextWorkerAgentCache = new Map<string, { look: string; agent: AgentInfo }>();
  const workerAgents = new Map<string, AgentInfo>();
  for (const w of workspaces) {
    const source = w.agents.find((a) => a.isDefault) ?? w.agents[0];
    if (!source) continue;
    const look = [source.id, source.name, source.model, source.avatar, source.color].join("\u0000");
    const cached = workerAgentCache.current.get(w.id);
    // Keep the display-only identity still through runtime updates here and
    // unrelated workspace changes; only visible sender fields reach the row.
    const agent: AgentInfo =
      cached?.look === look
        ? cached.agent
        : {
            id: source.id,
            name: source.name,
            model: source.model,
            avatar: source.avatar,
            color: source.color,
            isDefault: source.isDefault,
          };
    nextWorkerAgentCache.set(w.id, { look, agent });
    workerAgents.set(w.id, agent);
  }
  workerAgentCache.current = nextWorkerAgentCache;

  const selectWorkspace = useCallback(
    (id: string, action: SwitchAction = "workspace.switch") => {
      if (id === selectedWsId.current) return false;
      if (action) recordTelemetry(action);
      saveReadingPosition();
      setActiveWsId(id);
      return true;
    },
    [saveReadingPosition, setActiveWsId],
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
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const openWorkspace = useCallback(
    (id: string, action?: SwitchAction) => {
      if (workspacesRef.current.some((w) => w.id === id)) return onSelectWorkspace(id, action);
      setNotice(t("sessionGone"));
      return false;
    },
    [onSelectWorkspace],
  );

  const {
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
  } = useWorkspaceDialogs({
    activeWsId,
    projects,
    workspaces,
    pendingDialogs,
    archiveProject,
    renameProject,
    openWorkspace,
    appendTextForWorkspace,
  });
  const {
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
  } = useWorkspacePanels({
    activeWsId,
    activeWs,
    activeProject,
    workspaces,
    sidebarWidth,
    boardProjectId,
    openBoard,
  });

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
      hidePanel();
      onSelectWorkspace(wsId);
      // Keep an existing draft on a network outage; only login requires a navigation.
      if (!connected)
        void fetch("api/push/public-key")
          .then((r) => {
            if (r.status === 401) location.assign(url);
          })
          .catch(() => {});
    };
    sw.addEventListener("message", open);
    return () => sw.removeEventListener("message", open);
  }, [onSelectWorkspace, connected, leaveBoard, hidePanel]);

  const agentActions = useMemo<AgentsPanelActions>(
    () => ({
      onOpen: (id) => {
        // On a phone the panel covers the chat: step aside for the session.
        hidePanelOnPhone();
        openWorkspace(id);
      },
      onStop: interrupt,
      onArchive: archiveWorkspace,
      onRestore: unarchiveWorkspace,
      onSetReporting: setReporting,
      onAddAgent: openAddAgent,
      onClearContext: clearContext,
      onRemoveAgent: removeAgent,
      // Through the chat, so the switch shows where it happened.
      onSetModel: (id, agentId, model) => void sendMessage(id, `/model ${model}`, agentId),
      onSetEffort: (id, agentId, effort) => void sendMessage(id, `/effort ${effort}`, agentId),
      onStopTask: cancelSubagent,
      onCancelWake: cancelWakeup,
      onStopAll: abort,
    }),
    [
      openWorkspace,
      hidePanelOnPhone,
      openAddAgent,
      interrupt,
      archiveWorkspace,
      unarchiveWorkspace,
      setReporting,
      clearContext,
      removeAgent,
      sendMessage,
      cancelSubagent,
      cancelWakeup,
      abort,
    ],
  );

  const onDeleteWorkspace = useCallback(
    (id: string) => {
      forgetReadingPosition(id);
      deleteWorkspace(id);
      if (selectedWsId.current === id) setActiveWsId(null);
    },
    [deleteWorkspace, forgetReadingPosition, setActiveWsId],
  );
  const onReplayDemo = useCallback(() => {
    const wsId = startReplayDemo();
    selectWorkspace(wsId);
    setSidebarOpen(false);
  }, [startReplayDemo, selectWorkspace]);
  const onArchiveProject = useCallback(
    (projectId: string) => archiveProject(projectId, true),
    [archiveProject],
  );
  const onRestoreProject = useCallback(
    (projectId: string) => archiveProject(projectId, false),
    [archiveProject],
  );
  // Merely having the session open does not read a result below the reader.
  const attended = usePageAttended();
  const activeUnread = activeWs?.unread ?? 0;
  useEffect(() => {
    if (
      activeWsId &&
      activeLoaded &&
      activeUnread > 0 &&
      attended &&
      connected &&
      !boardProjectId &&
      isFollowingTail()
    ) {
      markSeen(activeWsId);
    }
  }, [
    activeWsId,
    activeLoaded,
    activeUnread,
    attended,
    connected,
    boardProjectId,
    following,
    isFollowingTail,
    markSeen,
  ]);

  const repliedInputIds = useMemo(
    () => new Set(transcriptMessages.map((msg) => msg.replyTo)),
    [transcriptMessages],
  );
  const choiceWorkspaceId = activeWs?.id;
  // A workspace switch used to remount and reset every fold.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const transcriptChoices = useMemo((): TranscriptChoices => new Map(), [choiceWorkspaceId]);
  const jumpToWorkspaceMessage = useCallback(
    (wsId: string, msgId: string) => {
      const changed = selectWorkspace(wsId, null);
      // Both cross-workspace paths keep the notice if the target is gone.
      startJump(wsId, msgId, true);
      return changed;
    },
    [selectWorkspace, startJump],
  );
  const jumpFromSearch = useCallback(
    (wsId: string, msgId: string) => {
      const changed = jumpToWorkspaceMessage(wsId, msgId);
      recordTelemetry("search.jump", changed ? "switched" : "stayed");
    },
    [jumpToWorkspaceMessage],
  );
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

  useEffect(() => {
    if (selectedWsId.current !== activeWsId) return;
    if (!activeWsId && sortedWorkspaces.length > 0) setActiveWsId(sortedWorkspaces[0].id);
    if (activeWsId && workspaces.length > 0 && !workspaces.find((w) => w.id === activeWsId)) {
      setActiveWsId(sortedWorkspaces[0]?.id ?? null);
    }
  }, [sortedWorkspaces, activeWsId, workspaces, setActiveWsId]);

  const isAnyRunning = activeWs?.agents.some(isAgentActive) ?? false;
  const hasAgents = (activeWs?.agents.length ?? 0) > 0;

  const { effectiveAgent: targetAgent, targetAgents } = targetState;
  const multiTarget = targetAgents.length > 1;
  const targetBusy = targetAgents.length > 0 && targetAgents.every(agentQueues);
  const roomSendLabel = multiTarget
    ? tr("sendTo", { name: targetAgents.map((agent) => agent.name).join(tr("roomNameSeparator")) })
    : undefined;
  const stoppableAgents = connected
    ? (activeWs?.agents.filter(
        (a) =>
          a.networkWaiting ||
          a.retryPending ||
          agentQueues(a) ||
          (a.busy && a.lastStreamAt != null),
      ) ?? [])
    : [];

  useEffect(() => {
    selectCommandAgent(activeWs?.id ?? null, targetAgent?.id ?? null);
  }, [activeWs?.id, targetAgent?.id, selectCommandAgent]);

  const onResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      draggingRef.current = true;
      const startX = e.clientX;
      const startW = sidebarWidth;

      const onMove = (ev: MouseEvent) => {
        if (!draggingRef.current) return;
        const w = Math.max(150, Math.min(500, startW + ev.clientX - startX));
        setSidebarWidth(w);
      };

      const onUp = () => {
        draggingRef.current = false;
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };

      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    [sidebarWidth],
  );

  const mentionAgents =
    activeWs?.agents.filter((a) => {
      if (mentionQuery === null) return false;
      if (mentionQuery === "") return true;
      return a.name.toLowerCase().startsWith(mentionQuery.toLowerCase());
    }) ?? [];

  const scheduleAvailable =
    !!activeWs && activeWs.archivedAt == null && !!targetAgent && !projectSealed;
  const visibleSchedules = activeWs?.schedules?.filter(
    ({ status }) => status === "scheduled" || status === "due_waiting" || status === "missed",
  );
  const composerCommands = scheduleAvailable
    ? [...commands.filter((command) => command.name !== SCHEDULE_COMMAND.name), SCHEDULE_COMMAND]
    : commands;
  const filteredCmds = composerCommands.filter((c) => {
    if (cmdQuery === null) return false;
    if (cmdQuery === "") return true;
    return c.name.toLowerCase().startsWith(cmdQuery.toLowerCase());
  });

  // Lines picked in the Files panel, quoted into the composer under their
  // path (relative to the session's folder when inside it; in backticks, so
  // an absolute one does not open the message as a slash command), ready for
  // the question. A panel covering the composer (a phone's, a maximised
  // one) steps aside.
  const askAbout = useCallback(
    (q: CodeQuote) => {
      const cwd = activeWsRef.current?.cwd;
      const path = cwd && q.path.startsWith(`${cwd}/`) ? q.path.slice(cwd.length + 1) : q.path;
      const where = `\`${path}:${q.to > q.from ? `${q.from}-${q.to}` : q.from}\``;
      const longest = Math.max(0, ...(q.text.match(/`{3,}/g) ?? []).map((m) => m.length));
      const fence = "`".repeat(Math.max(3, longest + 1));
      const quote = `${where}\n${fence}${q.lang ?? ""}\n${q.text}\n${fence}\n`;
      const draft = textareaRef.current?.value ?? "";
      replaceComposerText(draft.trim() ? `${draft.trimEnd()}\n\n${quote}` : quote);
      recordTelemetry("files.ask");
      revealComposer();
    },
    [replaceComposerText, revealComposer, textareaRef],
  );

  const openSchedule = () => {
    if (!scheduleAvailable || !activeWs || !targetAgent) return false;
    replaceComposerText("");
    dismissSuggestions();
    setScheduleDialog({ workspaceId: activeWs.id, agentId: targetAgent.id });
    return true;
  };

  const applyCommand = (cmdName: string) => {
    if (cmdName === SCHEDULE_COMMAND.name && openSchedule()) return;
    replaceComposerText(`/${cmdName} `);
  };

  const sendFromComposer = () => {
    if (textareaRef.current?.value.trim() === `/${SCHEDULE_COMMAND.name}` && openSchedule()) return;
    void handleSend();
  };

  const applyMention = useCallback(
    (agentName: string) => {
      const val = textareaRef.current?.value ?? "";
      const atIdx = val.lastIndexOf("@");
      if (atIdx !== -1) {
        replaceComposerText(val.slice(0, atIdx) + `@${agentName} `);
      }
      setMentionQuery(null);
      textareaRef.current?.focus();
    },
    [replaceComposerText, textareaRef],
  );

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    appendImages(Array.from(e.target.files ?? []).filter((f) => f.type.startsWith("image/")));
    e.target.value = "";
  };

  const canSend = hasInput || pendingImages.length > 0;
  const showPrimary = !targetBusy || canSend || sending || uploading;
  const primaryLabel = uploading ? tr("uploading") : targetBusy ? tr("queue") : tr("send");

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isImeKeyEvent(e, composingRef.current, compositionEndTsRef.current)) return;
    if (chooseSuggestion(e, filteredCmds, cmdIdx, setCmdIdx, applyCommand, () => setCmdQuery(null)))
      return;
    if (
      chooseSuggestion(e, mentionAgents, mentionIdx, setMentionIdx, applyMention, () =>
        setMentionQuery(null),
      )
    )
      return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendFromComposer();
    }
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.target;
    const val = el.value;
    recordTextEdit(val);

    fitComposer(el);

    const before = val.slice(0, el.selectionStart);

    const atMatch = before.match(/@(\w*)$/);
    if (atMatch) {
      setMentionQuery(atMatch[1]);
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
    }

    const cmdMatch = val.match(/^\/([\w-]*)$/);
    if (cmdMatch) {
      setCmdQuery(cmdMatch[1]);
      setCmdIdx(0);
    } else {
      setCmdQuery(null);
    }
  };

  const backgroundAttention = summarizeAttention(workspaces, activeWsId, projects);
  const inactiveBytes = useMemo(
    () => inactiveTranscriptBytes(workspaces, activeWsId),
    [workspaces, activeWsId],
  );

  const toasts = (notice || lastError) && (
    <div className="toasts">
      {notice && (
        <div
          className="info-toast"
          role="status"
          onClick={() => setNotice(null)}
          title={tr("dismiss")}
        >
          {notice}
        </div>
      )}
      {lastError && (
        <div className="error-toast" onClick={clearError} title={tr("dismiss")}>
          ⚠ {lastError}
        </div>
      )}
    </div>
  );

  return (
    <SessionLinkContext.Provider value={sessionLinks}>
      <div className="app" ref={appRef} onClickCapture={recordTelemetryEvent}>
        {!activeWs && toasts}
        {otherDialog && (
          <div className="ui-dialog-alert" role="alert">
            <span>
              {tr("otherSessionsWaiting", {
                count: otherDialogCount,
                plural: otherDialogCount === 1 ? "" : "s",
              })}
            </span>
            <button type="button" onClick={() => onSelectWorkspace(otherDialog.workspaceId)}>
              {tr("openSession")}
            </button>
          </div>
        )}
        {(sidebarOpen || sidebarShield) && (
          <div
            className={`sidebar-overlay${sidebarOpen ? "" : " closing"}`}
            onClick={() => setSidebarOpen(false)}
          />
        )}
        <div
          className={`sidebar${sidebarOpen ? " sidebar-open" : ""}`}
          style={{ width: sidebarWidth }}
        >
          <Sidebar
            workspaces={workspaces}
            projects={projects}
            activeWsId={activeWsId}
            connected={connected}
            snapshotReady={snapshotReady}
            sidebarOpen={sidebarOpen}
            connectionEpoch={connectionEpoch}
            groupOverrides={groupOverrides}
            searchResults={searchResults}
            quota={quota}
            onRefreshQuota={refreshQuota}
            systemStatus={systemStatus}
            onSelect={onSelectSidebar}
            onDelete={onDeleteWorkspace}
            onDeleteProject={askDeleteProject}
            onToggleGroup={toggleGroup}
            onSearch={searchServer}
            onJump={jumpFromSearch}
            onCreate={onCreateWorkspace}
            onCreateProject={onCreateProject}
            onCreateIn={onCreateWorkspace}
            onReplayDemo={onReplayDemo}
            onPurgeArchived={onPurgeArchived}
            onArchiveWorkspace={archiveWorkspace}
            onArchiveProject={onArchiveProject}
            onRenameProject={renameProject}
            onRestoreProject={onRestoreProject}
            onDebugSnapshot={takeSnapshot}
          />
        </div>

        <div className="resize-handle" onMouseDown={onResizeStart} />

        <div className="main-panel">
          {activeWs ? (
            <>
              <div className="panel-header" ref={headerRef}>
                <div className="panel-header-top">
                  <MobileMenuButton
                    attention={backgroundAttention}
                    onClick={() => setSidebarOpen(true)}
                  />
                  {(() => {
                    const isLead = activeWs.projectLink?.role === "lead" && !!activeProject;
                    const titleText = isLead ? activeProject.name : headerTitle(activeWs);
                    return (
                      <span
                        className="panel-title"
                        title={isLead ? tr("headerLead", { name: activeProject.name }) : titleText}
                      >
                        <span className="clip">{titleText}</span>
                        {isLead && (
                          <>
                            {" "}
                            <span className="task-role-tag">{tr("leadTag")}</span>
                          </>
                        )}
                      </span>
                    );
                  })()}
                  <button
                    className="agents-chip"
                    aria-pressed={openPanel === "agents"}
                    title={tr("agentsAndSessions")}
                    {...telemetryTarget(openPanel === "agents" ? "panel.close" : "panel.agents")}
                    onClick={() => togglePanel("agents")}
                  >
                    <span className="agents-chip-avatars">
                      {activeWs.agents.slice(0, 3).map((a) => (
                        <AgentAvatar key={a.id} agent={a} size={20} />
                      ))}
                    </span>
                    <span
                      className={`agent-status-dot agent-status-${chipDot(activeWs, connected)}`}
                    />
                    <span className="agents-chip-label">
                      {activeWs.agents.length > 1 ? (
                        <>
                          <span>{tr("agentCount", { count: activeWs.agents.length })}</span>{" "}
                          <span className="agents-chip-status">
                            {chipStatus(activeWs, connected)}
                          </span>
                        </>
                      ) : (
                        chipLabel(activeWs, connected)
                      )}
                    </span>
                  </button>
                </div>
                <div className="workspace-info-bar">
                  <span className="ws-info-item" title={activeWs.cwd}>
                    <Icon name="folder" />
                    <span className="ws-info-path">
                      <bdi>{activeWs.cwd}</bdi>
                    </span>
                  </span>
                  <GitBar git={activeWs.git ?? null} pr={activeWs.pr ?? null} />
                  {projectSealed && (
                    <span className="sealed-badge" title={activeProject?.sealedReason ?? undefined}>
                      {tr("sealedReadOnly")}
                    </span>
                  )}
                  <span className="ws-info-spacer" />
                  {/* Phones: the panels' rail shares the branch's line. */}
                  <Rail className="header-rail" items={railItems} />
                  {!projectSealed && (
                    <ReportSwitch
                      link={activeWs.projectLink}
                      onSet={(reports) => setReporting(activeWs.id, reports)}
                    />
                  )}
                  {/* A lead goes with its project. */}
                  {!projectSealed &&
                  activeWs.archivedAt == null &&
                  activeWs.projectLink?.role !== "lead" ? (
                    <button
                      className="btn-ghost ws-archive-btn"
                      title={tr("archiveTitle")}
                      disabled={isAnyRunning}
                      onClick={() => archiveWorkspace(activeWs.id)}
                    >
                      {tr("archive")}
                    </button>
                  ) : null}
                </div>
                {projectSealed && (
                  <div className="sealed-banner" role="status">
                    {tr("sealedBanner")}
                    {activeProject?.sealedReason
                      ? tr("reason", { reason: activeProject.sealedReason })
                      : ""}
                  </div>
                )}
                {activeWs.archivedAt != null && (
                  <div className="archived-banner">
                    <span>
                      {archiveAfterDays > 0
                        ? tr("archivedNoticeIdle", {
                            time: formatRelative(activeWs.archivedAt),
                            days: archiveAfterDays,
                          })
                        : tr("archivedNotice", { time: formatRelative(activeWs.archivedAt) })}
                    </span>
                    {!projectSealed && (
                      <button
                        className="btn-inline"
                        onClick={() => unarchiveWorkspace(activeWs.id)}
                      >
                        {tr("restore")}
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div
                className="messages"
                ref={messagesContainerRef}
                onScroll={onMessagesScrollTrack}
                onKeyDown={transcript.tabAcrossWindow}
              >
                <div
                  className="messages-content"
                  ref={transcript.content}
                  data-inactive-transcript-bytes={inactiveBytes}
                  data-loaded-messages={
                    activeWs.messagesLoaded ? transcriptMessages.length : undefined
                  }
                >
                  <SubagentTraceContext.Provider value={traceConnection}>
                    <FileOpenContext.Provider value={fileOpener(activeWs.id)}>
                      <LocalDayProvider>
                        {(() => {
                          const msgs = activeWs.messages;
                          const total = msgs.length;
                          if (!activeWs.messagesLoaded) {
                            if (total === 0 && connected && snapshotReady && !lastError) {
                              // Do not mount an eager hint before the request's layout effect.
                              if (
                                coldPage?.id !== activeWs.id ||
                                coldPage.epoch !== connectionEpoch
                              )
                                return null;
                              if (coldPage.pending)
                                return (
                                  <ColdHistoryHint key={`${activeWs.id}:${connectionEpoch}`} />
                                );
                            }
                            return (
                              <HistoryHint
                                hasMore={false}
                                loading={false}
                                loaded={false}
                                count={0}
                              />
                            );
                          }
                          if (total === 0) {
                            return (
                              <div className="empty-state">
                                {activeWs.agents.length === 0
                                  ? tr("addAgentStart")
                                  : tr("sendMessageStart")}
                              </div>
                            );
                          }
                          let next = 0;
                          const spacer = (before: number, after: number) =>
                            before < after ? (
                              <div
                                key={`space-${before}`}
                                aria-hidden="true"
                                style={{
                                  height:
                                    transcript.geometry.offsets[after] -
                                    transcript.geometry.offsets[before],
                                  overflowAnchor: "none",
                                }}
                              />
                            ) : null;
                          return (
                            <>
                              <HistoryHint
                                hasMore={!!activeWs.hasMore}
                                loading={!!activeWs.loadingOlder}
                                loaded
                                count={total}
                              />
                              <DiagramCacheScope workspaceId={activeWs.id}>
                                {transcript.indices.flatMap((i) => {
                                  const gap = spacer(next, i);
                                  next = i + 1;
                                  const msg = msgs[i];
                                  const prev = i > 0 ? msgs[i - 1] : null;
                                  const compact =
                                    !!prev &&
                                    msg.kind === "agent" &&
                                    prev.kind === "agent" &&
                                    !!msg.turnId &&
                                    msg.turnId === prev.turnId;
                                  const nextMsg = msgs[i + 1];
                                  const isTurnTail = !(
                                    nextMsg &&
                                    msg.kind === "agent" &&
                                    nextMsg.kind === "agent" &&
                                    msg.turnId &&
                                    nextMsg.turnId === msg.turnId
                                  );
                                  const item = (
                                    <MessageItem
                                      user={user}
                                      msg={msg}
                                      agents={
                                        msg.status === "streaming" ||
                                        msg.pendingDelivery === "starting" ||
                                        (msg.status === "queued" && msg.canPromote === true)
                                          ? activeWs.agents
                                          : settledAgents
                                      }
                                      workerAgent={
                                        msg.kind === "user" &&
                                        msg.from?.role === "worker" &&
                                        workerReportPrefix(msg.content)
                                          ? workerAgents.get(msg.from.workspaceId)
                                          : undefined
                                      }
                                      compact={compact}
                                      highlight={msg.id === highlightMsgId}
                                      hasReply={repliedInputIds.has(msg.id)}
                                      onStartingRow={onStartingRow}
                                      onQuote={handleQuote}
                                      workspaceId={activeWs.id}
                                      onJumpToMessage={jumpToMessageInActiveWs}
                                      onJumpToWorkspaceMessage={
                                        workspaceIds.has(msg.forwardRef?.workspaceId ?? "")
                                          ? jumpToWorkspaceMessage
                                          : undefined
                                      }
                                      onCancelSubagent={onCancelSubagent}
                                      onCancelQueued={onCancelQueued}
                                      onSteerQueued={
                                        msg.status === "queued" && connected && snapshotReady
                                          ? steerQueued
                                          : undefined
                                      }
                                      steerPending={
                                        msg.status === "queued" &&
                                        isSteerPending(activeWs.id, msg.id)
                                      }
                                      composerHasDraft={composerHasDraft}
                                      onLoadDetails={onLoadDetails}
                                      onOpenWorkspace={openWorkspace}
                                      onMentionAgent={
                                        projectSealed ? undefined : handleMentionAgent
                                      }
                                      isTurnTail={isTurnTail}
                                    />
                                  );
                                  const from = msg.from?.workspaceId;
                                  return [
                                    gap,
                                    <div
                                      key={`${activeWs.id}/${msg.id}`}
                                      data-transcript-row={`msg-${msg.id}`}
                                      data-window-first={i === transcript.range.start || undefined}
                                      data-window-last={i === transcript.range.end - 1 || undefined}
                                      style={{ display: "flow-root" }}
                                    >
                                      <TranscriptChoiceScope
                                        id={msg.id}
                                        choices={transcriptChoices}
                                      >
                                        <MessageBoundary messageId={msg.id}>
                                          {from &&
                                          from !== activeWs.id &&
                                          workspaceIds.has(from) ? (
                                            <FileOpenContext.Provider value={fileOpener(from)}>
                                              {item}
                                            </FileOpenContext.Provider>
                                          ) : (
                                            item
                                          )}
                                        </MessageBoundary>
                                      </TranscriptChoiceScope>
                                    </div>,
                                  ];
                                })}
                                {spacer(next, total)}
                              </DiagramCacheScope>
                            </>
                          );
                        })()}
                      </LocalDayProvider>
                    </FileOpenContext.Provider>
                  </SubagentTraceContext.Provider>
                  <div aria-hidden="true" style={{ overflowAnchor: "none" }} />
                </div>
              </div>

              <div className="input-area">
                <div className="composer-overlays">
                  {toasts}
                  {shouldShowJumpToLatest({
                    following,
                    messagesLoaded: activeWs.messagesLoaded,
                    messageCount: activeWs.messages.length,
                    latestVisible,
                  }) && (
                    <button
                      type="button"
                      className="jump-latest"
                      {...telemetryTarget("chat.jump_latest")}
                      onClick={jumpToLatest}
                    >
                      {tr("jumpToLatest")}
                    </button>
                  )}
                </div>
                {quotedMsg &&
                  (() => {
                    const quoteWsId = quotedMsg.wsId ?? activeWs.id;
                    const canJump = quoteWsId === activeWs.id;
                    const QuotePreview = canJump ? "button" : "div";
                    const qa = workspaces
                      .find((ws) => ws.id === quoteWsId)
                      ?.agents.find((a) => a.id === quotedMsg.agentId);
                    const author =
                      qa?.name ??
                      (quotedMsg.from ? originLabel(quotedMsg.from) : tr("userFallback"));
                    const preview =
                      quotedMsg.content.slice(0, 100) +
                      (quotedMsg.content.length > 100 ? "..." : "");
                    return (
                      <div className="quote-bar">
                        <QuotePreview
                          className="quote-bar-content"
                          {...(canJump && {
                            type: "button" as const,
                            title: tr("jumpQuoted"),
                            ...telemetryTarget("chat.quote_jump"),
                            "aria-label": tr("jumpQuotedFrom", { author, preview }),
                            onClick: () => jumpToMessageInActiveWs(quotedMsg.id),
                          })}
                        >
                          <span className="quote-bar-agent">
                            {qa ? (
                              <AgentAvatar agent={qa} size={16} />
                            ) : quotedMsg.from ? (
                              "◆"
                            ) : (
                              <Icon name="agents" />
                            )}{" "}
                            {author}
                          </span>
                          <span className="quote-bar-preview">{preview}</span>
                        </QuotePreview>
                        <button
                          type="button"
                          className="quote-bar-close"
                          title={tr("removeQuote")}
                          onClick={removeQuote}
                        >
                          ✕
                        </button>
                      </div>
                    );
                  })()}
                {cmdQuery !== null && filteredCmds.length > 0 && (
                  <div className="command-popup">
                    {filteredCmds.map((cmd, i) => (
                      <div
                        key={`${cmd.source ?? "unknown"}:${cmd.name}:${i}`}
                        className={`command-item ${i === cmdIdx ? "active" : ""}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyCommand(cmd.name);
                        }}
                      >
                        <span className="command-name">/{cmd.name}</span>
                        {cmd.source && <span className="command-source">{cmd.source}</span>}
                        {cmd.argumentHint && (
                          <span className="command-hint">{cmd.argumentHint}</span>
                        )}
                        <span className="command-desc">{cmd.description}</span>
                      </div>
                    ))}
                  </div>
                )}
                {mentionQuery !== null && mentionAgents.length > 0 && (
                  <div className="mention-popup">
                    {mentionAgents.map((a, i) => (
                      <div
                        key={a.id}
                        className={`mention-item ${i === mentionIdx ? "active" : ""}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyMention(a.name);
                        }}
                      >
                        <AgentAvatar agent={a} size={20} />
                        <span className="mention-name">{a.name}</span>
                        <span className="mention-model">{shortModel(a.model)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {pendingImages.length > 0 && (
                  <div className="image-preview-strip">
                    {pendingImages.map((img, i) => (
                      <div key={i} className="image-preview-item">
                        <img src={img.preview} alt={img.uploaded?.name ?? img.file?.name ?? ""} />
                        <button
                          className="image-preview-remove"
                          onClick={() => removePendingImage(i)}
                        >
                          &times;
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <ExtensionUi
                  workspace={activeWs}
                  ui={extensionUi}
                  placement="aboveEditor"
                  dismiss={dismissNotice}
                />
                {roomSendLabel && (
                  <div className="room-composer-meta">
                    <span title={roomSendLabel}>{roomSendLabel}</span>
                    <button
                      type="button"
                      className="btn-inline"
                      disabled={projectSealed}
                      onClick={() =>
                        setDiscussionRounds(
                          discussionRounds === 0 ? 1 : discussionRounds === 1 ? 2 : 0,
                        )
                      }
                    >
                      {tr(
                        discussionRounds === 0
                          ? "noCrossReview"
                          : discussionRounds === 1
                            ? "crossReviewOne"
                            : "crossReviewTwo",
                      )}
                    </button>
                  </div>
                )}
                <div className="input-row">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    hidden
                    onChange={handleFileSelect}
                  />
                  <button
                    className="btn-attach"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={!hasAgents || projectSealed}
                    title={tr("attachImage")}
                    aria-label={tr("attachImage")}
                  >
                    <Icon name="attach" />
                  </button>
                  <TargetAgentSelect
                    key={`target-${activeWs.id}`}
                    agents={activeWs.agents}
                    effectiveAgent={targetState.effectiveAgent}
                    lockedAgent={targetState.lockedAgent}
                    isMentionOverride={targetState.isMentionOverride}
                    disabled={!hasAgents || projectSealed}
                    onSelectTarget={handleSelectTarget}
                  />
                  <textarea
                    ref={textareaRef}
                    className="chat-input"
                    name="chat-message"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    onChange={handleTextareaChange}
                    onKeyDown={handleKeyDown}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={(e) => {
                      composingRef.current = false;
                      compositionEndTsRef.current = e.timeStamp;
                    }}
                    onPaste={(e) => {
                      const imgs = extractImageFiles(e.clipboardData);
                      if (imgs.length === 0) return;
                      e.preventDefault();
                      appendImages(imgs);
                    }}
                    disabled={!hasAgents || projectSealed}
                    placeholder={
                      projectSealed
                        ? tr("projectSealed")
                        : window.matchMedia?.(PHONE).matches
                          ? activeWs.agents.length > 1
                            ? tr("messageOrMention")
                            : tr("messageOrCommands")
                          : activeWs.agents.length > 1
                            ? tr("typeCommandsMention")
                            : tr("typeCommandsSend")
                    }
                    rows={1}
                  />
                  {!!visibleSchedules?.length && (
                    <SchedulePopover
                      key={`schedules:${activeWs.id}`}
                      schedules={visibleSchedules}
                      agents={activeWs.agents}
                      disabled={!connected || projectSealed}
                      onAction={(type, id) => {
                        if (!actOnSchedule(type, activeWs.id, id)) {
                          showError("Not connected. Reconnect and try again.");
                        }
                      }}
                    />
                  )}
                  {!projectSealed && (
                    <StopControl
                      key={activeWs.id}
                      busyAgents={stoppableAgents}
                      onStop={(agentIds) => interrupt(activeWs.id, agentIds)}
                    />
                  )}
                  {showPrimary && (
                    <button
                      className="btn-primary-slot"
                      onClick={sendFromComposer}
                      disabled={!canSend || !hasAgents || sending || uploading || projectSealed}
                      aria-busy={sending || uploading || undefined}
                      aria-label={primaryLabel}
                      title={
                        roomSendLabel ??
                        (targetBusy && targetAgent
                          ? tr("busyNext", { name: targetAgent.name })
                          : targetAgent && activeWs.agents.length > 1
                            ? tr("sendTo", { name: targetAgent.name })
                            : tr("send"))
                      }
                    >
                      <span className="btn-text">{primaryLabel}</span>
                      <span className="btn-icon" aria-hidden="true">
                        <Icon name={uploading ? "pending" : targetBusy ? "queue" : "up"} />
                      </span>
                    </button>
                  )}
                </div>
                <ExtensionUi
                  workspace={activeWs}
                  ui={extensionUi}
                  placement="belowEditor"
                  dismiss={dismissNotice}
                />
              </div>
            </>
          ) : (
            <>
              <div className="empty-header mobile-only">
                <MobileMenuButton
                  attention={backgroundAttention}
                  onClick={() => setSidebarOpen(true)}
                />
                <span>Agent Team</span>
              </div>
              <div className="empty-state">
                {workspaces.length === 0 ? tr("noWorkspaces") : tr("selectWorkspace")}
              </div>
            </>
          )}
        </div>

        {activeWs && openPanel === "agents" && (
          <SidePanel
            title={tr("agents")}
            subtitle={scopeSummary(panelSessions, overview ? activeProject : undefined)}
            {...listChrome}
          >
            <AgentsPanel
              sessions={panelSessions}
              project={activeProject}
              activeWsId={activeWsId}
              connected={connected}
              models={models}
              codexAuth={codexAuth}
              onOpenCodexSetup={openCodexSetup}
              actions={agentActions}
              overview={overview}
            />
          </SidePanel>
        )}
        {files && openPanel === "files" && (
          <SidePanel
            title={tr("files")}
            subtitle={activeProject?.name ?? activeWs?.name}
            {...filesChrome}
          >
            <FilesPanel
              key={`${files.wsId}:${files.seq}`}
              wsId={files.wsId}
              target={files.ref}
              roots={roots}
              onAsk={askAbout}
              onOpen={keepFile}
            />
          </SidePanel>
        )}
        {activeWs && openPanel === "changes" && (
          <SidePanel title={tr("changes")} subtitle={activeWs.name} {...filesChrome}>
            <FilesPanel
              key={activeWs.id}
              wsId={activeWs.id}
              target={{ path: activeWs.cwd }}
              roots={roots}
              onAsk={askAbout}
              changesOnly
              openFile={(path) => {
                recordTelemetry("panel.files");
                showFile(activeWs.id, { path }, fileScope);
              }}
            />
          </SidePanel>
        )}
        {activeWs && openPanel === "stats" && (
          <SidePanel
            key={activeWs.id}
            title={tr("sessionStats")}
            subtitle={activeWs.name}
            {...listChrome}
          >
            <LazyOverlay
              loader={loadSessionStats}
              properties={{ workspaceId: activeWs.id, connected, agents: activeWs.agents }}
              loading={<p role="status">{tPanel("statsLoading")}</p>}
              error={(retry) => (
                <p role="alert">
                  {tPanel("statsLoadFailed")}{" "}
                  <button className="btn-inline" onClick={retry}>
                    {tr("retry")}
                  </button>
                </p>
              )}
            />
          </SidePanel>
        )}
        {activeWs && <Rail className="side-rail" items={railItems} />}

        {scheduleDialog && activeWs?.id === scheduleDialog.workspaceId && scheduleAvailable && (
          <ScheduleDialog
            agents={activeWs.agents}
            defaultAgentId={scheduleDialog.agentId}
            connected={connected}
            onClose={() =>
              setScheduleDialog((current) => (current === scheduleDialog ? null : current))
            }
            onCreate={async (text, runAt, agentId) => {
              const result = await createSchedule(activeWs.id, text, runAt, agentId);
              if (result.kind === "created") {
                setNotice(`Message scheduled for ${formatScheduleTime(result.runAt)}.`);
              }
              return result;
            }}
          />
        )}

        {showCreateProject && (
          <CreateProjectDialog
            onClose={closeCreateProject}
            onCreate={createProject}
            hosts={hosts}
            onListDirs={listDirs}
            dirSuggestions={dirSuggestions}
          />
        )}

        {createSession && (
          <CreateWorkspaceDialog
            hosts={hosts}
            onClose={closeCreateWorkspace}
            onCreate={createWorkspace}
            onListDirs={listDirs}
            dirSuggestions={dirSuggestions}
            initialPath={createSession.path}
            projectFolders={projectFolders}
          />
        )}

        {purgeScope && (
          <ConfirmDialog
            title={tr("deleteArchived")}
            body={purgeBody(workspaces, projects, purgeScope.projectId, tr)}
            confirmLabel={tr("deleteAll")}
            danger
            onConfirm={() => purgeArchived(purgeScope.projectId)}
            onClose={closePurge}
          />
        )}

        {boardProject && (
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
              onOpenSession: openSessionFromBoard,
              onAskLead:
                boardProject.status !== "sealed" &&
                (boardProject.leadWorkspaceId ?? boardProject.lead?.workspaceId) &&
                workspaces.some(
                  (w) => w.id === (boardProject.leadWorkspaceId ?? boardProject.lead?.workspaceId),
                )
                  ? askLead
                  : null,
              onRename: onRenameProject,
              onArchive: boardProject.status === "sealed" ? undefined : onArchiveBoardProject,
              onSeal: boardProject.status === "sealed" ? undefined : onSealBoardProject,
              onDelete: onDeleteBoardProject,
            }}
          />
        )}

        {sealingProjectId && (
          <ConfirmDialog
            title={tr("sealProject")}
            body={tr("sealBody")}
            confirmLabel={tr("sealProject")}
            danger
            onConfirm={() => sealProject(sealingProjectId)}
            onClose={closeSealProject}
          />
        )}

        {deletingProjectId &&
          (() => {
            const project = projects.find((p) => p.id === deletingProjectId);
            if (!project) return null;
            const sessions = workspaces.filter(
              (w) => w.projectLink?.projectId === project.id && w.projectLink.role === "worker",
            ).length;
            const kept =
              sessions === 0
                ? ""
                : sessions === 1
                  ? tr("keptOne")
                  : tr("keptMany", { count: sessions });
            return (
              <ConfirmDialog
                title={tr("deleteProjectTitle", { name: project.name })}
                body={tr("deleteProjectBody", { kept })}
                confirmLabel={tr("deleteProject")}
                danger
                onConfirm={() => deleteProject(project.id)}
                onClose={closeDeleteProject}
              />
            );
          })()}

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

        {addAgentFor && !projectSealed && (
          <AddAgentDialog
            presets={presets}
            models={models}
            codexAuth={codexAuth}
            onOpenCodexSetup={openCodexSetup}
            suspended={showCodexSetup}
            onClose={closeAddAgent}
            onAdd={(name, model, avatar, color, effort) =>
              addAgent(addAgentFor, name, model, avatar, color, effort)
            }
          />
        )}

        {showCodexSetup && (
          <CodexSetupDialog
            codexAuth={codexAuth}
            rechecking={recheckingCodexAuth}
            onRecheck={recheckCodexAuth}
            onClose={closeCodexSetup}
          />
        )}
      </div>
    </SessionLinkContext.Provider>
  );
}

// Project leads survive a purge (server: purge_archived).
// "name — folder", unless the name already starts with the folder's
// ("clice · lead" of the project clice).
function headerTitle(ws: Workspace): string {
  return ws.name === ws.project || ws.name.startsWith(`${ws.project} `)
    ? ws.name
    : `${ws.name} — ${ws.project}`;
}

function purgeBody(
  workspaces: Workspace[],
  projects: Project[],
  projectId: string | null,
  tr: ReturnType<typeof useT>,
): string {
  const known = new Set(projects.map((p) => p.id));
  const project = projects.find((p) => p.id === projectId);
  // A project's lead is never purged: the project goes with it.
  const doomed = workspaces.filter((w) => {
    const link = w.projectLink && known.has(w.projectLink.projectId) ? w.projectLink : null;
    if (w.archivedAt == null || link?.role === "lead") return false;
    return projectId === null ? !link : link?.projectId === projectId;
  });
  return project
    ? tr("purgeBodyProject", { count: doomed.length, name: project.name })
    : tr("purgeBodyNoProject", { count: doomed.length });
}

// The page is in front of the user: visible, focused, and touched in the
// last few minutes (a desktop left on reads nothing for the phone).
const IDLE_MS = 5 * 60_000;
const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
function usePageAttended(): boolean {
  const [present, setPresent] = useState(
    () => document.visibilityState === "visible" && document.hasFocus(),
  );
  // A page that reloaded itself waits for a touch.
  const [reloaded] = useState(() => {
    try {
      const yes = sessionStorage.getItem(AUTO_RELOAD) !== null;
      sessionStorage.removeItem(AUTO_RELOAD);
      return yes;
    } catch {
      return false;
    }
  });
  const [active, setActive] = useState(!reloaded);
  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    const touched = () => {
      // Pointer moves come many a second; the timer restarts at most every 10s.
      if (Date.now() - last < 10_000 && idle) return;
      last = Date.now();
      setActive(true);
      clearTimeout(idle);
      idle = setTimeout(() => setActive(false), IDLE_MS);
    };
    const update = () => {
      const now = document.visibilityState === "visible" && document.hasFocus();
      setPresent(now);
      if (now) touched();
    };
    if (!reloaded) touched();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    for (const e of INPUT_EVENTS) window.addEventListener(e, touched, { passive: true });
    return () => {
      clearTimeout(idle);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      for (const e of INPUT_EVENTS) window.removeEventListener(e, touched);
    };
  }, [reloaded]);
  return present && active;
}

function chipLabel(ws: Workspace, connected: boolean): string {
  if (ws.agents.length === 0) return t("noAgents");
  return pillLabel(ws.agents[0], connected);
}

function chipStatus(ws: Workspace, connected: boolean): string {
  if (!connected) return t("offline");
  return stateSummary(
    ws.agents.map((a) => {
      const s = agentState(a);
      return s === "working" || s === "waiting" || s === "sleeping" ? s : "idle";
    }),
  );
}

function chipDot(ws: Workspace, connected: boolean): string {
  const s = sessionState(ws);
  if (s === "working") return "busy";
  if (s === "waiting" || s === "sleeping") return s;
  return connected ? "online" : "offline";
}
