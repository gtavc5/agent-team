import { SubagentTraceContext } from "./chat/subagentTrace";
import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { recordTelemetry } from "./telemetry";
import { recordTelemetryEvent, telemetryTarget } from "./telemetryEvents";
import { PHONE } from "./viewport/facts";
import {
  AUTO_RELOAD,
  useServer,
  type Message,
  type MessageImage,
  type AgentInfo,
  type IssueModules,
  type MessageOrigin,
  type Project,
  type Workspace,
} from "./state/useServer";
import { groupWorkspaces } from "./sidebar/groups";
import { inactiveTranscriptBytes } from "./state/transcriptRetention";
import { agentQueues, agentState, isAgentActive, pillLabel } from "./workspace/agents";
import { StopControl } from "./composer/StopControl";
import { TargetAgentSelect } from "./composer/TargetAgentSelect";
import {
  clearConflictingMention,
  getDefaultAgent,
  resolveTargetState,
} from "./composer/targetRouting";
import { Icon } from "./panels/Icon";
import { SidePanel } from "./panels/SidePanel";
import { Rail, type RailItem } from "./panels/Rail";
import { AgentsPanel, type AgentsPanelActions } from "./panels/AgentsPanel";
import { SessionStats } from "./panels/SessionStats";
import { workCount } from "./panels/SessionTasks";
import { FilesPanel, type CodeQuote } from "./panels/FilesPanel";
import { fileRoots, scopeSessions, scopeSummary, sessionState, stateSummary } from "./panels/scope";
import { FileOpenContext, splitFileRef, type FileOpenOptions, type FileRef } from "./chat/fileRef";
import { extractImageFiles, installMacCtrlClipboard } from "./chat/clipboard";
import { installMacTextKeys } from "./chat/textKeys";
import { isImeKeyEvent } from "./chat/ime";
import { AgentAvatar } from "./workspace/avatar";
import { formatRelative, shortModel } from "./format";
import {
  MessageItem,
  MessageBoundary,
  canRestoreQueuedDraft,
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
import { selectUiDialogs, uiDialogKey } from "./state/uiDialogs";
import { Sidebar } from "./sidebar/Sidebar";
import { summarizeAttention } from "./sidebar/attention";
import { MobileMenuButton } from "./sidebar/MobileMenuButton";
import { GitBar } from "./workspace/GitBar";
import { ReportSwitch } from "./workspace/ReportSwitch";
import type { SessionInfo } from "./project/BoardPage";
import { ColdHistoryHint, HistoryHint } from "./chat/HistoryHint";
import { DiagramCacheScope } from "./chat/diagramCache";
import { isLatestMessageVisible, shouldShowJumpToLatest } from "./chat/jumpLatest";
import {
  viewportVars,
  fullHeight,
  keyboardOpen,
  isStandalone,
  readSafeTop,
  type ViewportMetrics,
} from "./viewport/viewport";
import {
  ViewportTracker,
  healViewport,
  isAtBottom,
  isTextInput,
  settleScroller,
} from "./viewport/viewportHeal";
import { collectSnapshot, uploadSnapshot } from "./dev/debugSnapshot";
import { t, useT } from "./i18n/chat";
import type { DiscussionRounds } from "../../shared/room-targets";
import {
  readingAnchorElement,
  rememberReadingPosition,
  restoreReadingPosition,
  type ReadingPosition,
} from "./viewport/readingAnchor";
import { useTranscriptWindow } from "./viewport/useTranscriptWindow";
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

function compressToBlob(file: File, maxDim = 1600, quality = 0.85): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const src = URL.createObjectURL(file);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d")!.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(src);
            if (blob) resolve(blob);
            else reject(new Error("toBlob returned null"));
          },
          "image/jpeg",
          quality,
        );
      } catch (e) {
        URL.revokeObjectURL(src);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(src);
      reject(new Error(`Failed to load image: ${file.name}`));
    };
    img.src = src;
  });
}

type PendingImage = {
  file: File | null;
  preview: string;
  uploaded: MessageImage | null;
};

type QuotedComposerMessage = {
  id: string;
  wsId: string;
  agentId: string | null;
  content: string;
  from?: MessageOrigin;
};

type ComposerDraft = {
  text: string;
  quote: QuotedComposerMessage | null;
  images: PendingImage[];
  target: string | null;
};
type VersionedDraft = ComposerDraft & { revision: number };

const EMPTY_DRAFT: ComposerDraft = { text: "", quote: null, images: [], target: null };

function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return (
    a.text === b.text &&
    a.target === b.target &&
    a.quote === b.quote &&
    a.images.length === b.images.length &&
    a.images.every((image, index) => image === b.images[index])
  );
}

export async function uploadImage(file: File): Promise<{ name: string; url: string }> {
  let blob: Blob;
  try {
    blob = await Promise.race([
      compressToBlob(file),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Compression timeout")), 10000),
      ),
    ]);
  } catch {
    blob = file;
  }
  const contentType = blob.type || "image/jpeg";
  const res = await fetch("upload", {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      // Fetch headers require ISO-8859-1; encode non-ASCII names like "截图.png".
      "X-Filename": encodeURIComponent(file.name),
    },
    credentials: "include",
    body: blob,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  return res.json() as Promise<{ name: string; url: string }>;
}

// Paging back to a search hit: the server's maximum page, and how far back
// to go before giving up.
const JUMP_PAGE = 200;
const NO_ISSUES: IssueModules = [];
const NO_MESSAGES: Message[] = [];
const JUMP_MAX_PAGES = 10;

function fitComposer(input: HTMLTextAreaElement) {
  input.style.height = "36px";
  input.style.height = Math.min(input.scrollHeight, 120) + "px";
}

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
  else if (key === "Tab" || key === "Enter") select(options[index].name);
  else {
    const direction = key === "ArrowDown" ? 1 : -1;
    setIndex((i) => (i + direction + options.length) % options.length);
  }
  return true;
}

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
  // The archived sessions a Clear asked to delete: a project's, or (null)
  // those in no project.
  const [purgeScope, setPurgeScope] = useState<{ projectId: string | null } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);
  const takeSnapshot = useCallback(() => {
    const snapshot = collectSnapshot();
    setNotice(t("snapshotSaving"));
    return uploadSnapshot(snapshot).then(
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

  // iOS Safari overlays the keyboard on top of a 100vh layout instead of
  // resizing it, hiding the input row and the newest messages. Track the
  // visual viewport and size the app to it; keep the bottom in view while
  // the composer is focused. In a standalone home-screen app the layout
  // viewport can also stay stuck ~60px short of the screen, which is why the
  // facts below carry the screen height and the top safe-area inset.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    // Safe-area insets only change on rotation, so probe them there rather
    // than on every visual-viewport scroll event.
    let safeTop = readSafeTop();
    const facts = (): ViewportMetrics => ({
      vvHeight: vv.height,
      vvOffsetTop: vv.offsetTop,
      innerHeight: window.innerHeight,
      screenHeight: window.screen.height,
      safeTop,
      standalone: isStandalone(),
    });
    const tracker = new ViewportTracker(Math.max(window.innerHeight, fullHeight(facts()) ?? 0));
    let healTimer: ReturnType<typeof setTimeout> | undefined;
    const heal = () => {
      const f = facts();
      // A focused field means the keyboard is up or animating in, whatever
      // the viewport numbers say at this instant; the focusout heal follows.
      const keyboard = keyboardOpen(f) || isTextInput(document.activeElement);
      if (!tracker.needsHeal(window.innerHeight, keyboard)) return;
      healViewport(appRef.current, messagesContainerRef.current, stuckToBottomRef.current);
    };
    const scheduleHeal = () => {
      clearTimeout(healTimer);
      healTimer = setTimeout(heal, 140);
    };
    const onFocusOut = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT")) scheduleHeal();
    };
    document.addEventListener("focusout", onFocusOut);
    const onWindowResize = () => {
      safeTop = readSafeTop();
      const input = textareaRef.current;
      if (input) fitComposer(input);
      tracker.observe(window.innerHeight);
      scheduleHeal();
    };
    window.addEventListener("resize", onWindowResize);
    let keyboardWasOpen = keyboardOpen(facts());
    const apply = () => {
      // Pin the app to the keyboard-free visible strip: size it to the
      // visual viewport AND follow its pan offset. (Never call scrollTo here
      // — that fights the browser's own scroll-into-view and pushes the
      // composer back under the keyboard.)
      const el = document.documentElement;
      const f = facts();
      const keyboard = keyboardOpen(f);
      const scroller = messagesContainerRef.current;
      const following = stuckToBottomRef.current;
      const focused = document.activeElement === textareaRef.current;
      // Measured before the box changes: whether to stay glued to the end.
      const atBottom = following && scroller && scroller.clientHeight > 0 && isAtBottom(scroller);
      const vars = viewportVars(f);
      if (vars.height) el.style.setProperty("--app-height", vars.height);
      else el.style.removeProperty("--app-height");
      if (vars.offset) el.style.setProperty("--app-offset", vars.offset);
      else el.style.removeProperty("--app-offset");
      if (focused && following && scroller) scroller.scrollTop = scroller.scrollHeight;
      if (keyboard !== keyboardWasOpen) {
        // The scroller's box just changed height: see settleScroller.
        keyboardWasOpen = keyboard;
        requestAnimationFrame(() => settleScroller(scroller, !!atBottom || (following && focused)));
      }
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      window.removeEventListener("resize", onWindowResize);
      document.removeEventListener("focusout", onFocusOut);
      clearTimeout(healTimer);
    };
  }, []);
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

  const [activeWsId, setActiveWsId] = useState<string | null>(() => {
    try {
      return new URL(location.href).searchParams.get("ws") || localStorage.getItem("activeWsId");
    } catch {
      return null;
    }
  });
  const [hasInput, setHasInput] = useState(false);
  const [targetOverride, setTargetOverride] = useState<string | null>(null);
  const draftsRef = useRef(new Map<string, VersionedDraft>());
  const recoveredDraftsRef = useRef(new Map<string, ComposerDraft>());
  const draftRevisionRef = useRef(0);
  // Set when switching to a workspace whose draft should be typed on at once.
  const focusComposerRef = useRef(false);
  const prevWsIdRef = useRef<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [createInPath, setCreateInPath] = useState<string | undefined>(undefined);
  // The workspace the Add Agent dialog is open for.
  const [addAgentFor, setAddAgentFor] = useState<string | null>(null);
  const [showCodexSetup, setShowCodexSetup] = useState(false);
  const openCodexSetup = useCallback(() => setShowCodexSetup(true), []);
  const closeCodexSetup = useCallback(() => setShowCodexSetup(false), []);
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
  const closePanel = useCallback(() => {
    recordTelemetry("panel.close");
    setOpenPanel(null);
    setMaxFor(null);
  }, []);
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
  // The project whose board page is open, whichever workspace is.
  const [boardProjectId, setBoardProjectId] = useState<string | null>(null);
  const closeBoard = useCallback(() => {
    recordTelemetry("panel.close");
    setBoardProjectId(null);
  }, []);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [sealingProjectId, setSealingProjectId] = useState<string | null>(null);
  const closeDeleteProject = useCallback(() => setDeletingProjectId(null), []);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  // A lead whose project has not arrived yet has nothing to delete.
  const askDeleteProject = useCallback((id: string) => {
    if (projectsRef.current.some((p) => p.id === id)) setDeletingProjectId(id);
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
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const appendImages = useCallback((files: File[]) => {
    const previews = files.map((file) => ({
      file,
      preview: URL.createObjectURL(file),
      uploaded: null,
    }));
    setPendingImages((prev) => [...prev, ...previews]);
  }, []);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const compositionEndTsRef = useRef(0);

  const activeWsIdRef = useRef(activeWsId);
  activeWsIdRef.current = activeWsId;
  const [quotedMsg, setQuotedMsg] = useState<QuotedComposerMessage | null>(null);

  const handleQuote = useCallback((msg: Message) => {
    const wsId = activeWsIdRef.current;
    if (wsId) {
      setQuotedMsg({
        wsId,
        id: msg.id,
        agentId: msg.agentId,
        content: msg.content,
        from: msg.from,
      });
    }
  }, []);

  const [searchQuery, setSearchQuery] = useState("");
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  const [latestVisible, setLatestVisible] = useState(true);
  const readingPositions = useRef(new Map<string, ReadingPosition>());
  const readingSession = useRef<string | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const quotedMsgRef = useRef(quotedMsg);
  quotedMsgRef.current = quotedMsg;
  const pendingImagesRef = useRef(pendingImages);
  pendingImagesRef.current = pendingImages;
  const targetOverrideRef = useRef(targetOverride);
  targetOverrideRef.current = targetOverride;

  const currentDraft = useCallback((): ComposerDraft => {
    return {
      text: textareaRef.current?.value ?? "",
      quote: quotedMsgRef.current,
      images: pendingImagesRef.current,
      target: targetOverrideRef.current,
    };
  }, []);
  const storeDraft = useCallback((wsId: string, draft: ComposerDraft): VersionedDraft => {
    const previous = draftsRef.current.get(wsId);
    if (previous && sameDraft(previous, draft)) return previous;
    const stored = { ...draft, revision: ++draftRevisionRef.current };
    draftsRef.current.set(wsId, stored);
    return stored;
  }, []);
  const saveCurrentDraft = useCallback(
    (wsId: string) => storeDraft(wsId, currentDraft()),
    [currentDraft, storeDraft],
  );
  const applyDraft = useCallback((wsId: string, draft: VersionedDraft, focus = false) => {
    if (activeWsIdRef.current !== wsId) return;
    quotedMsgRef.current = draft.quote;
    pendingImagesRef.current = draft.images;
    targetOverrideRef.current = draft.target;
    setQuotedMsg(draft.quote);
    setPendingImages(draft.images);
    setTargetOverride(draft.target);
    setMentionQuery(null);
    setCmdQuery(null);
    const input = textareaRef.current;
    if (input) {
      input.value = draft.text;
      fitComposer(input);
      if (focus) {
        input.focus();
        input.selectionStart = input.selectionEnd = draft.text.length;
      }
    }
    setHasInput(draft.text.trim().length > 0);
    setDraftRouting(draft.text);
    setDiscussionRounds(0);
  }, []);

  useEffect(() => installMacCtrlClipboard(() => textareaRef.current, appendImages), [appendImages]);
  useEffect(() => installMacTextKeys(), []);
  const projectFolders = useMemo(
    () => [
      ...projects.flatMap((p) => (p.root ? [p.root] : [])),
      ...workspaces.filter((w) => w.projectLink).map((w) => w.cwd),
    ],
    [projects, workspaces],
  );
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
  const boardProject = projects.find((p) => p.id === boardProjectId);
  const activeProjectRef = useRef(activeProject);
  activeProjectRef.current = activeProject;
  const projectSealed = activeProject?.status === "sealed";
  const onRenameProject = useCallback(
    (name: string) => {
      if (boardProjectId) renameProject(boardProjectId, name);
    },
    [boardProjectId, renameProject],
  );
  const onDeleteBoardProject = useCallback(() => {
    if (boardProjectId) setDeletingProjectId(boardProjectId);
  }, [boardProjectId]);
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
            telemetry: "panel.board" as const,
            onClick: () => setBoardProjectId(activeProject.id),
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
  const activeWsRef = useRef(activeWs);
  activeWsRef.current = activeWs;

  const traceWorkspaceId = activeWs?.id;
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

  const saveReadingPosition = useCallback(() => {
    const ws = activeWsRef.current;
    const el = messagesContainerRef.current;
    if (!el || !ws?.messagesLoaded || readingSession.current !== ws.id) return;
    const position = rememberReadingPosition(el, stuckToBottomRef.current);
    if (!position.following && position.id) {
      position.timestamp = ws.messages.find((m) => `msg-${m.id}` === position.id)?.timestamp;
    }
    readingPositions.current.set(ws.id, position);
  }, []);
  const selectWorkspace = useCallback(
    (id: string) => {
      if (id !== activeWsRef.current?.id) {
        recordTelemetry("workspace.switch");
        saveReadingPosition();
      }
      setActiveWsId(id);
    },
    [saveReadingPosition],
  );
  const onSelectWorkspace = useCallback(
    (id: string) => {
      selectWorkspace(id);
      setSidebarOpen(false);
    },
    [selectWorkspace],
  );
  // Links to other sessions (message senders, the board, the lead) can
  // outlive the session they point at.
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const openWorkspace = useCallback(
    (id: string) => {
      if (workspacesRef.current.some((w) => w.id === id)) onSelectWorkspace(id);
      else setNotice(t("sessionGone"));
    },
    [onSelectWorkspace],
  );

  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const open = (event: MessageEvent) => {
      const { type, wsId } = (event.data ?? {}) as { type?: unknown; wsId?: unknown };
      if (type !== "yaat.open-workspace" || typeof wsId !== "string" || !wsId) return;
      const url = new URL(location.href);
      url.searchParams.set("ws", wsId);
      history.replaceState(history.state, "", url);
      setBoardProjectId(null);
      setOpenPanel(null);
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
  }, [onSelectWorkspace, connected]);

  const agentActions = useMemo<AgentsPanelActions>(
    () => ({
      onOpen: (id) => {
        // On a phone the panel covers the chat: step aside for the session.
        if (window.matchMedia?.(PHONE).matches) setOpenPanel(null);
        openWorkspace(id);
      },
      onStop: interrupt,
      onArchive: archiveWorkspace,
      onRestore: unarchiveWorkspace,
      onSetReporting: setReporting,
      onAddAgent: (id) => {
        recordTelemetry("dialog.add_agent", "open");
        setAddAgentFor(id);
      },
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
      readingPositions.current.delete(id);
      deleteWorkspace(id);
      setActiveWsId((cur) => (cur === id ? null : cur));
    },
    [deleteWorkspace],
  );
  const onCreateWorkspace = useCallback((cwd?: string) => {
    recordTelemetry("dialog.add_session", "open");
    setCreateInPath(cwd);
    setShowCreate(true);
  }, []);
  const onCreateProject = useCallback(() => {
    recordTelemetry("dialog.add_project", "open");
    setShowCreateProject(true);
  }, []);
  const onReplayDemo = useCallback(() => {
    const wsId = startReplayDemo();
    selectWorkspace(wsId);
    setSidebarOpen(false);
  }, [startReplayDemo, selectWorkspace]);
  const onPurgeArchived = useCallback(
    (projectId: string | null) => setPurgeScope({ projectId }),
    [],
  );
  const closePurge = useCallback(() => setPurgeScope(null), []);
  const onArchiveProject = useCallback(
    (projectId: string) => archiveProject(projectId, true),
    [archiveProject],
  );
  const onRestoreProject = useCallback(
    (projectId: string) => archiveProject(projectId, false),
    [archiveProject],
  );
  const onArchiveBoardProject = useCallback(
    (archived: boolean) => {
      if (boardProjectId) archiveProject(boardProjectId, archived);
    },
    [boardProjectId, archiveProject],
  );
  const onSealBoardProject = useCallback(() => {
    if (boardProjectId) setSealingProjectId(boardProjectId);
  }, [boardProjectId]);

  // Merely having the session open does not read a result below the reader.
  const attended = usePageAttended();
  const activeUnread = activeWs?.unread ?? 0;
  const activeLoaded = activeWs ? !!activeWs.messagesLoaded : true;
  useEffect(() => {
    if (
      activeWsId &&
      activeLoaded &&
      activeUnread > 0 &&
      attended &&
      connected &&
      !boardProjectId &&
      stuckToBottomRef.current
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
    markSeen,
  ]);

  // Search runs server-side over the full message history — the client only
  // holds lazily-loaded windows, so local filtering missed almost everything.
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) return;
    const t = setTimeout(() => searchServer(q), 200);
    return () => clearTimeout(t);
  }, [searchQuery, searchServer]);
  // null = query in flight (debounce or awaiting the server echo).
  const searchHits = searchResults.query === searchQuery.trim() ? searchResults.hits : null;

  // Fetch older pages until the jump target is loaded, keeping history contiguous.
  const [pendingJump, setPendingJump] = useState<{
    wsId: string;
    msgId: string;
    pages: number;
    fromSearch: boolean;
  } | null>(null);
  // Prepending shifts existing rows. Keep the measured, visible anchor
  // through the window selection on the same commit (including on Safari).
  const anchorRef = useRef<{
    wsId: string;
    firstId: string;
    height: number;
    top: number;
    position: ReadingPosition;
  } | null>(null);
  const transcriptMessages = activeWs?.messages ?? NO_MESSAGES;
  const previousPage = anchorRef.current;
  const prependAnchor =
    previousPage &&
    previousPage.wsId === activeWs?.id &&
    previousPage.firstId !== transcriptMessages[0]?.id &&
    previousPage.position.following === false
      ? previousPage.position
      : undefined;
  const repliedInputIds = useMemo(
    () => new Set(transcriptMessages.map((msg) => msg.replyTo)),
    [transcriptMessages],
  );
  const choiceWorkspaceId = activeWs?.id;
  // A workspace switch used to remount and reset every fold.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const transcriptChoices = useMemo((): TranscriptChoices => new Map(), [choiceWorkspaceId]);
  const getReadingPosition = useCallback((id: string) => readingPositions.current.get(id), []);
  const transcript = useTranscriptWindow({
    workspaceId: activeWs?.id,
    messages: activeWs?.messagesLoaded ? transcriptMessages : undefined,
    getReadingPosition,
    prependAnchor,
    jumpId: pendingJump && pendingJump.wsId === activeWsId ? `msg-${pendingJump.msgId}` : undefined,
    scroller: messagesContainerRef,
  });
  const { moveTo: setTranscriptPosition } = transcript;
  const jumpHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearJumpHighlight = useCallback(() => {
    clearTimeout(jumpHighlightTimerRef.current);
  }, []);
  useLayoutEffect(() => {
    setHighlightMsgId(null);
    return clearJumpHighlight;
  }, [activeWsId, clearJumpHighlight]);

  const startJump = useCallback(
    (wsId: string, msgId: string, fromSearch: boolean) => {
      clearJumpHighlight();
      setHighlightMsgId(null);
      setPendingJump({ wsId, msgId, pages: 0, fromSearch });
    },
    [clearJumpHighlight],
  );
  const jumpToMessage = useCallback(
    (wsId: string, msgId: string) => {
      selectWorkspace(wsId);
      setSearchQuery("");
      startJump(wsId, msgId, true);
    },
    [selectWorkspace, startJump],
  );
  const jumpToMessageInActiveWs = useCallback(
    (msgId: string) => {
      const wsId = activeWsIdRef.current;
      if (wsId) startJump(wsId, msgId, false);
    },
    [startJump],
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
    if (!activeWsId && sortedWorkspaces.length > 0) setActiveWsId(sortedWorkspaces[0].id);
    if (activeWsId && workspaces.length > 0 && !workspaces.find((w) => w.id === activeWsId)) {
      setActiveWsId(sortedWorkspaces[0]?.id ?? null);
    }
  }, [sortedWorkspaces, activeWsId, workspaces]);

  useEffect(() => {
    if (prevWsIdRef.current && prevWsIdRef.current !== activeWsId) {
      saveCurrentDraft(prevWsIdRef.current);
    }
    prevWsIdRef.current = activeWsId;
    if (!activeWsId) return;
    const restored = draftsRef.current.get(activeWsId) ?? storeDraft(activeWsId, EMPTY_DRAFT);
    applyDraft(activeWsId, restored, focusComposerRef.current);
    focusComposerRef.current = false;
  }, [activeWsId, applyDraft, saveCurrentDraft, storeDraft]);

  // Text saves eagerly in handleTextareaChange; the other complete-draft
  // fields arrive through React state and are committed here.
  useEffect(() => {
    if (activeWsId && prevWsIdRef.current === activeWsId) saveCurrentDraft(activeWsId);
  }, [activeWsId, pendingImages, quotedMsg, targetOverride, saveCurrentDraft]);

  useLayoutEffect(() => setActiveTranscript(activeWsId), [activeWsId, setActiveTranscript]);
  const [coldPage, setColdPage] = useState<{ id: string; epoch: number; pending: boolean } | null>(
    null,
  );
  const requestNewest = useCallback(
    (id: string) => {
      const ws = activeWsRef.current;
      const sent = loadMessages(id);
      if (ws?.id === id && !ws.messagesLoaded && !ws.messages.length) {
        setColdPage({ id, epoch: connectionEpoch, pending: sent });
      }
    },
    [connectionEpoch, loadMessages],
  );
  // Also on every reconnect: the newest page resyncs in place, without
  // touching the draft or the reader's scroll position.
  useLayoutEffect(() => {
    if (activeWsId && connected && snapshotReady) requestNewest(activeWsId);
  }, [activeWsId, connected, snapshotReady, requestNewest]);
  useLayoutEffect(() => {
    if (!coldPage) return;
    if (activeLoaded || transcriptMessages.length || !connected) setColdPage(null);
    else if (lastError && coldPage.pending) setColdPage({ ...coldPage, pending: false });
  }, [activeLoaded, transcriptMessages.length, connected, lastError, coldPage]);

  // The open workspace dropped its history (archived while in view, e.g. by
  // a project's lead): fetch it again rather than spin until a switch.
  const loadedRef = useRef({ id: activeWsId, loaded: activeLoaded });
  useLayoutEffect(() => {
    const prev = loadedRef.current;
    loadedRef.current = { id: activeWsId, loaded: activeLoaded };
    if (connected && activeWsId && prev.id === activeWsId && prev.loaded && !activeLoaded) {
      requestNewest(activeWsId);
    }
  }, [activeWsId, activeLoaded, connected, requestNewest]);

  const rememberHistoryAnchor = useCallback((wsId: string, firstId: string) => {
    const el = messagesContainerRef.current;
    if (el) {
      anchorRef.current = {
        wsId,
        firstId,
        height: el.scrollHeight,
        top: el.scrollTop,
        position: rememberReadingPosition(el, false),
      };
    }
  }, []);
  const onMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    const ws = activeWsRef.current;
    if (!el || !ws || readingSession.current !== ws.id || ws.loadingOlder) return;
    if (el.scrollTop < 80 && ws.hasMore) {
      const oldest = ws.messages[0];
      if (oldest) {
        rememberHistoryAnchor(ws.id, oldest.id);
        loadMessages(ws.id, oldest.timestamp);
      }
    }
  }, [loadMessages, rememberHistoryAnchor]);

  const prevMsgCountRef = useRef(0);
  // Whether a growing reply keeps the view pinned to its end. Any upward
  // scroll lets go (a finger dragging back to reread moves a few pixels per
  // frame, far less than "scrolled up"); the very bottom takes hold again.
  const stuckToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const jumpScrollTopRef = useRef<number | null>(null);
  const wasStreamingRef = useRef(false);

  const syncLatestVisible = useCallback(() => {
    const ws = activeWsRef.current;
    const el = messagesContainerRef.current;
    if (!el || !ws?.messagesLoaded || ws.messages.length === 0) {
      setLatestVisible(false);
      return;
    }
    const latestId = ws.messages[ws.messages.length - 1]?.id;
    setLatestVisible(isLatestMessageVisible(el, latestId));
  }, []);

  const onMessagesScrollTrack = () => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const anchor = anchorRef.current;
    if (anchor && anchor.wsId === activeWsIdRef.current) {
      // Keep the reader's latest position if they scroll while a page is in flight.
      anchor.height = el.scrollHeight;
      anchor.top = el.scrollTop;
      anchor.position = rememberReadingPosition(el, false);
    }
    syncLatestVisible();
    // A jump is not a request to reattach to the bottom or load another page.
    const jumpTop = jumpScrollTopRef.current;
    jumpScrollTopRef.current = null;
    if (jumpTop === el.scrollTop || readingSession.current !== activeWsIdRef.current) return;
    const moved = el.scrollTop !== lastScrollTopRef.current;
    const wasFollowing = stuckToBottomRef.current;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distFromBottom <= 1) stuckToBottomRef.current = true;
    else if (el.scrollTop < lastScrollTopRef.current || distFromBottom > 150) {
      stuckToBottomRef.current = false;
    }
    lastScrollTopRef.current = el.scrollTop;
    setFollowing(stuckToBottomRef.current);
    // Commit the visible window before reading an anchor from a spacer.
    if (transcript.track(el, stuckToBottomRef.current)) return;
    if (moved || wasFollowing !== stuckToBottomRef.current) saveReadingPosition();
    onMessagesScroll();
  };

  // The composer growing (a long draft, the command list) takes the
  // transcript's room from below: a reader at the end stays there. Keyed on
  // the open workspace's id, not the one asked for: the transcript exists
  // once the workspace does.
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let height = el.clientHeight;
    let range = el.scrollHeight - height;
    const ro = new ResizeObserver(() => {
      const nextHeight = el.clientHeight;
      const nextRange = el.scrollHeight - nextHeight;
      const gap = nextRange - el.scrollTop;
      if (readingSession.current === activeWsIdRef.current) {
        // A collapse or taller viewport can reach the end without a scroll
        // event. Never reattach a historical reader because content grew.
        if (!stuckToBottomRef.current && nextRange < range && gap <= 8) {
          stuckToBottomRef.current = true;
          lastScrollTopRef.current = el.scrollTop;
          setFollowing(true);
          saveReadingPosition();
        } else if (
          stuckToBottomRef.current &&
          nextHeight < height &&
          el.scrollHeight - el.scrollTop - height <= 8 &&
          gap > 1
        ) {
          el.scrollTop = el.scrollHeight;
        } else if (
          !stuckToBottomRef.current &&
          Math.abs(el.scrollTop - lastScrollTopRef.current) < 1
        ) {
          // Safari may not anchor a row when a deferred detail, font, or
          // spacer above it changes height. Don't undo an actual native
          // scroll (including the bottom collapse control's focus jump).
          const saved = readingPositions.current.get(readingSession.current ?? "");
          if (saved?.following === false && readingAnchorElement(el, saved.id)) {
            restoreReadingPosition(el, saved);
            lastScrollTopRef.current = el.scrollTop;
          }
        }
      }
      syncLatestVisible();
      height = nextHeight;
      range = nextRange;
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [activeWs?.id, saveReadingPosition, syncLatestVisible]);

  const followTail = useCallback(
    (el: HTMLElement) => {
      if (!stuckToBottomRef.current) return;
      // Native scrolling changes scrollTop before its scroll event is delivered.
      // An intervening stream commit must not undo the reader's upward move.
      if (el.scrollTop < lastScrollTopRef.current && !isAtBottom(el, 1)) {
        stuckToBottomRef.current = false;
        setFollowing(false);
        saveReadingPosition();
      } else {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      }
    },
    [saveReadingPosition],
  );

  // Follow the conversation while the reader is at the bottom: a new
  // message scrolls into view, a streaming one keeps the end pinned. Only
  // while something streams (or just finished): a reply growing because the
  // reader opened a box must stay where they tapped.
  useLayoutEffect(() => {
    const msgs = transcriptMessages;
    const el = messagesContainerRef.current;
    if (!el || !activeWs || !activeWs.messagesLoaded) {
      readingSession.current = null;
      syncLatestVisible();
      return;
    }
    const saved = readingPositions.current.get(activeWs.id) ?? { following: true };
    const oldest = msgs[0];
    // The newest page can be disjoint even if cached history let us restore first.
    if (
      !saved.following &&
      saved.timestamp != null &&
      activeWs.hasMore &&
      oldest &&
      oldest.timestamp >= saved.timestamp &&
      !transcript.geometry.indexById.has(saved.id ?? "")
    ) {
      readingSession.current = null;
      stuckToBottomRef.current = false;
      setFollowing(false);
      syncLatestVisible();
      if (connected && snapshotReady && !activeWs.loadingOlder)
        loadMessages(activeWs.id, oldest.timestamp, JUMP_PAGE);
      return;
    }
    if (readingSession.current !== activeWs.id) {
      stuckToBottomRef.current = saved.following;
      setFollowing(saved.following);
      readingSession.current = activeWs.id;
      anchorRef.current = null;
      transcript.pendingRestore.current = null;
      prevMsgCountRef.current = msgs.length;
      wasStreamingRef.current = msgs.some((m) => m.status === "streaming");
      restoreReadingPosition(el, saved);
      jumpScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      syncLatestVisible();
      return;
    }
    const pending = transcript.pendingRestore.current;
    if (pending?.workspaceId === activeWs.id) {
      transcript.pendingRestore.current = null;
      restoreReadingPosition(el, pending.position);
      jumpScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      saveReadingPosition();
      syncLatestVisible();
      if (pending.backfill) onMessagesScroll();
    }
    const prevCount = prevMsgCountRef.current;
    prevMsgCountRef.current = msgs.length;
    const streaming = msgs.some((m) => m.status === "streaming");
    const wasStreaming = wasStreamingRef.current;
    wasStreamingRef.current = streaming;
    const anchor = anchorRef.current;
    if (anchor && el && anchor.wsId === activeWs?.id && msgs[0]?.id !== anchor.firstId) {
      anchorRef.current = null;
      const position = anchor.position;
      // Relative coordinates include any compensation performed by the browser.
      if (!position.following && position.id && readingAnchorElement(el, position.id)) {
        restoreReadingPosition(el, position);
        // Replacing estimated spacers with newly measured rows can change
        // the range again. Carry the same measured anchor into that commit.
        setTranscriptPosition(el, position);
      } else {
        el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
      }
      jumpScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      saveReadingPosition();
      syncLatestVisible();
      return;
    }
    if (msgs.length > prevCount || streaming || wasStreaming) followTail(el);
    syncLatestVisible();
  }, [
    activeWs,
    connected,
    followTail,
    loadMessages,
    onMessagesScroll,
    setTranscriptPosition,
    saveReadingPosition,
    snapshotReady,
    syncLatestVisible,
    transcript.geometry,
    transcript.pendingRestore,
    transcriptMessages,
  ]);

  // A starting row can grow the tail without adding a message.
  const onStartingRow = useCallback(
    (row: HTMLDivElement | null) => {
      const el = messagesContainerRef.current;
      if (row && el) followTail(el);
      syncLatestVisible();
    },
    [followTail, syncLatestVisible],
  );

  // A paged lookup may outlive the click. Fresh input belongs to the reader,
  // not to the lookup; let an outstanding page arrive without seeking again.
  useEffect(() => {
    if (!pendingJump) return;
    const cancel = () => setPendingJump(null);
    const inputs = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    for (const type of inputs)
      window.addEventListener(type, cancel, { capture: true, passive: true });
    return () => {
      for (const type of inputs) window.removeEventListener(type, cancel, true);
    };
  }, [pendingJump]);

  const jumpToLatest = () => {
    const el = messagesContainerRef.current;
    if (!el) return;
    setPendingJump(null);
    clearJumpHighlight();
    setHighlightMsgId(null);
    jumpScrollTopRef.current = null;
    anchorRef.current = null;
    stuckToBottomRef.current = true;
    setTranscriptPosition(el, { following: true });
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    if (activeWsId) readingPositions.current.set(activeWsId, { following: true });
    setFollowing(true);
    setLatestVisible(true);
  };

  useLayoutEffect(() => {
    const jump = pendingJump;
    if (!jump) return;
    if (activeWsId !== jump.wsId) {
      // The reader went elsewhere: coming back later must not resume it.
      setPendingJump(null);
      return;
    }
    if (!activeWs || !activeWs.messagesLoaded) return;
    if (transcript.geometry.indexById.has(`msg-${jump.msgId}`)) {
      const target = document.getElementById(`msg-${jump.msgId}`);
      const scroller = messagesContainerRef.current;
      if (!target || !scroller?.contains(target)) return;
      setPendingJump(null);
      setHighlightMsgId(jump.msgId);
      stuckToBottomRef.current = false;
      setFollowing(false);
      const before = scroller.scrollTop;
      if (!jump.fromSearch) target.focus({ preventScroll: true });
      target.scrollIntoView({ behavior: "instant", block: "center" });
      const after = scroller.scrollTop;
      lastScrollTopRef.current = after;
      // Keep the target and its measured alignment when the next window
      // replaces the jump/prepend window. A tall target can be centered deep inside.
      setTranscriptPosition(scroller, {
        following: false,
        id: target.id,
        offset: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        top: after,
      });
      saveReadingPosition();
      if (after !== before) jumpScrollTopRef.current = after;
      syncLatestVisible();
      jumpHighlightTimerRef.current = setTimeout(() => setHighlightMsgId(null), 2000);
      return;
    }
    if (!connected || !snapshotReady || activeWs.loadingOlder) return;
    const oldest = activeWs.messages[0];
    if (activeWs.hasMore && oldest && jump.pages < JUMP_MAX_PAGES) {
      // Keep the viewport anchored in case the target never turns up.
      rememberHistoryAnchor(activeWs.id, oldest.id);
      loadMessages(activeWs.id, oldest.timestamp, JUMP_PAGE);
      setPendingJump({ ...jump, pages: jump.pages + 1 });
    } else {
      setPendingJump(null);
      if (jump.fromSearch) setNotice("That message is no longer in the history.");
    }
  }, [
    pendingJump,
    activeWsId,
    activeWs,
    connected,
    snapshotReady,
    loadMessages,
    rememberHistoryAnchor,
    saveReadingPosition,
    setTranscriptPosition,
    syncLatestVisible,
    transcript.geometry,
  ]);

  const isAnyRunning = activeWs?.agents.some(isAgentActive) ?? false;
  const hasAgents = (activeWs?.agents.length ?? 0) > 0;

  // Per-workspace locked target (frontend-only; never alters backend isDefault).
  const [lockedTargets, setLockedTargets] = useState<Record<string, string>>({});
  const lockedTargetsRef = useRef(lockedTargets);
  lockedTargetsRef.current = lockedTargets;
  const [draftRouting, setDraftRouting] = useState("");
  const [discussionRounds, setDiscussionRounds] = useState<DiscussionRounds>(0);
  const lockedAgentId = activeWs ? (lockedTargets[activeWs.id] ?? targetOverride) : null;
  const targetState = useMemo(
    () => resolveTargetState(activeWs?.agents ?? [], lockedAgentId, draftRouting),
    [activeWs?.agents, lockedAgentId, draftRouting],
  );
  const { effectiveAgent: targetAgent, targetAgents } = targetState;
  const multiTarget = targetAgents.length > 1;
  const targetBusy = targetAgents.length > 0 && targetAgents.every(agentQueues);
  const roomSendLabel = multiTarget
    ? tr("sendTo", { name: targetAgents.map((agent) => agent.name).join(tr("roomNameSeparator")) })
    : undefined;
  useEffect(() => {
    if (!multiTarget) setDiscussionRounds(0);
  }, [multiTarget]);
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

  const filteredCmds = commands.filter((c) => {
    if (cmdQuery === null) return false;
    if (cmdQuery === "") return true;
    return c.name.toLowerCase().startsWith(cmdQuery.toLowerCase());
  });

  const setDivText = useCallback(
    (text: string, target: string | null = null) => {
      const wsId = activeWsIdRef.current;
      if (!wsId) return;
      const stored = storeDraft(wsId, { ...currentDraft(), text, target });
      applyDraft(wsId, stored, true);
    },
    [applyDraft, currentDraft, storeDraft],
  );

  const handleSelectTarget = useCallback(
    (agentId: string | null) => {
      if (activeProjectRef.current?.status === "sealed") return;
      const ws = activeWsRef.current;
      if (!ws) return;
      setLockedTargets((prev) => {
        if (agentId === null) {
          if (!(ws.id in prev)) return prev;
          const next = { ...prev };
          delete next[ws.id];
          return next;
        }
        if (prev[ws.id] === agentId) return prev;
        return { ...prev, [ws.id]: agentId };
      });
      const chosen = agentId
        ? (ws.agents.find((a) => a.id === agentId) ?? null)
        : getDefaultAgent(ws.agents);
      const draft = textareaRef.current?.value ?? "";
      if (chosen && draft) {
        const cleaned = clearConflictingMention(draft, chosen, ws.agents);
        if (cleaned !== draft) setDivText(cleaned);
      }
      textareaRef.current?.focus();
    },
    [setDivText],
  );

  const handleMentionAgent = useCallback(
    (agent: AgentInfo) => {
      const ws = activeWsRef.current;
      const live = ws?.agents.find((a) => a.id === agent.id);
      if (!ws || !live) return;
      const defaultAgent = getDefaultAgent(ws.agents);
      handleSelectTarget(defaultAgent?.id === live.id ? null : live.id);
    },
    [handleSelectTarget],
  );

  const onCancelQueued = useCallback(
    (message: Message) => {
      const ws = activeWsRef.current;
      if (!ws) return;
      const authorized = saveCurrentDraft(ws.id);
      void cancelQueued(ws.id, message.id).then((outcome) => {
        let cancelled: Message | undefined;
        if (outcome.kind === "cancelled") cancelled = outcome.message;
        else if (outcome.kind === "unknown") {
          if (outcome.removed) cancelled = message;
          else {
            showError(t("queueCancelUnconfirmed"));
            return;
          }
        } else return;
        if (!cancelled || !canRestoreQueuedDraft(cancelled)) return;

        const recovered: ComposerDraft = {
          text: cancelled.content,
          quote: cancelled.quote
            ? {
                id: cancelled.quote.messageId,
                wsId: cancelled.quote.workspaceId ?? ws.id,
                agentId: cancelled.quote.agentId,
                content: cancelled.quote.content,
                from: cancelled.quote.from,
              }
            : null,
          images: (cancelled.images ?? []).map((uploaded) => ({
            file: null,
            preview: uploaded.url,
            uploaded,
          })),
          target: cancelled.queuedFor ?? null,
        };
        // A newer draft was never approved for replacement. Keep the
        // recovered draft for the next successful send of that newer one.
        if (draftsRef.current.get(ws.id)?.revision !== authorized.revision) {
          recoveredDraftsRef.current.set(ws.id, recovered);
          setNotice(t("newerDraftKept"));
          return;
        }
        recoveredDraftsRef.current.delete(ws.id);
        const stored = storeDraft(ws.id, recovered);
        applyDraft(ws.id, stored, true);
        for (const image of authorized.images) {
          if (image.file && !recovered.images.includes(image)) URL.revokeObjectURL(image.preview);
        }
      });
    },
    [applyDraft, cancelQueued, saveCurrentDraft, showError, storeDraft],
  );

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
      setDivText(draft.trim() ? `${draft.trimEnd()}\n\n${quote}` : quote);
      if (window.matchMedia?.(PHONE).matches) setOpenPanel(null);
      setMaxFor(null);
    },
    [setDivText],
  );

  // From the board: open the project's lead with the objective named in the
  // composer, ready for the question.
  const askLead = useCallback(
    (objectiveId: string) => {
      const project = projectsRef.current.find((p) => p.id === boardProjectId);
      if (project?.status === "sealed") return;
      const leadId = project?.leadWorkspaceId ?? project?.lead?.workspaceId;
      if (!leadId) return;
      // Added to whatever was being written to the lead, not in its place.
      const onLead = activeWsIdRef.current === leadId;
      const draft = onLead
        ? (textareaRef.current?.value ?? "")
        : (draftsRef.current.get(leadId)?.text ?? "");
      const prefix = t("aboutObjective", { id: objectiveId });
      const text = draft.trim() ? `${draft.trimEnd()}\n${prefix}` : prefix;
      setBoardProjectId(null);
      if (onLead) {
        setDivText(text);
        return;
      }
      const current = draftsRef.current.get(leadId) ?? EMPTY_DRAFT;
      storeDraft(leadId, { ...current, text });
      focusComposerRef.current = true;
      openWorkspace(leadId);
    },
    [boardProjectId, setDivText, openWorkspace, storeDraft],
  );
  const openSessionFromBoard = useCallback(
    (id: string) => {
      setBoardProjectId(null);
      openWorkspace(id);
    },
    [openWorkspace],
  );

  const applyCommand = useCallback(
    (cmdName: string) => {
      setDivText(`/${cmdName} `);
      setCmdQuery(null);
      textareaRef.current?.focus();
    },
    [setDivText],
  );

  const applyMention = useCallback(
    (agentName: string) => {
      const val = textareaRef.current?.value ?? "";
      const atIdx = val.lastIndexOf("@");
      if (atIdx !== -1) {
        setDivText(val.slice(0, atIdx) + `@${agentName} `);
      }
      setMentionQuery(null);
      textareaRef.current?.focus();
    },
    [setDivText],
  );

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    appendImages(Array.from(e.target.files ?? []).filter((f) => f.type.startsWith("image/")));
    e.target.value = "";
  };

  const removePendingImage = useCallback((index: number) => {
    setPendingImages((prev) => {
      if (prev[index].file) URL.revokeObjectURL(prev[index].preview);
      return prev.filter((_, i) => i !== index);
    });
  }, []);

  // Set while a send is in flight (uploading, or waiting on a liveness probe)
  // so a second tap cannot send the same draft twice.
  const [sending, setSending] = useState(false);
  const composerHasDraft = useCallback(() => {
    const draft = currentDraft();
    return !!(draft.text.trim() || draft.quote || draft.images.length);
  }, [currentDraft]);
  const canSend = hasInput || pendingImages.length > 0;
  const showPrimary = !targetBusy || canSend || sending || uploading;
  const primaryLabel = uploading ? tr("uploading") : targetBusy ? tr("queue") : tr("send");
  const sendingRef = useRef(false);
  const handleSend = useCallback(async () => {
    const ws = activeWsRef.current;
    const draft = currentDraft();
    const text = draft.text.trim();
    if (
      (!text && draft.images.length === 0) ||
      !ws ||
      activeProjectRef.current?.status === "sealed" ||
      sendingRef.current
    ) {
      return;
    }
    const submitted = saveCurrentDraft(ws.id);
    sendingRef.current = true;
    setSending(true);
    let outcome: Awaited<ReturnType<typeof sendMessage>>;
    try {
      let images: Array<{ name: string; url: string }> | undefined;
      if (submitted.images.length > 0) {
        setUploading(true);
        try {
          images = await Promise.all(
            submitted.images.map((image) =>
              image.uploaded ? Promise.resolve(image.uploaded) : uploadImage(image.file!),
            ),
          );
        } catch (e) {
          console.error("Image upload failed:", e);
          showError(t("imageUploadFailed", { error: e instanceof Error ? e.message : String(e) }));
          return;
        } finally {
          setUploading(false);
        }
      }
      const { sendTarget, targetAgents } = resolveTargetState(
        ws.agents,
        lockedTargetsRef.current[ws.id] ?? submitted.target ?? null,
        text,
      );
      outcome = await sendMessage(
        ws.id,
        text,
        sendTarget,
        images,
        submitted.quote
          ? {
              messageId: submitted.quote.id,
              agentId: submitted.quote.agentId,
              content: submitted.quote.content,
              workspaceId: submitted.quote.wsId,
              from: submitted.quote.from,
            }
          : undefined,
        "composer",
        targetAgents.length > 1 ? discussionRounds : undefined,
      );
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
    // Retain only a definitively unsent draft. An unknown delivery may
    // already be in the conversation; don't leave it ready for a double-send.
    if (outcome === "not_sent" || outcome === "rejected") return;
    const current = draftsRef.current.get(ws.id);
    for (const image of submitted.images) {
      if (image.file && !current?.images.includes(image)) URL.revokeObjectURL(image.preview);
    }
    // A slow send must not clear a newer or concurrently recovered draft.
    if (current?.revision !== submitted.revision) return;
    const recovered = recoveredDraftsRef.current.get(ws.id);
    recoveredDraftsRef.current.delete(ws.id);
    const next = storeDraft(ws.id, recovered ?? EMPTY_DRAFT);
    applyDraft(ws.id, next);
  }, [
    applyDraft,
    currentDraft,
    discussionRounds,
    saveCurrentDraft,
    sendMessage,
    showError,
    storeDraft,
  ]);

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
      void handleSend();
    }
  };

  const { currentDialog, otherDialog, otherDialogCount } = useMemo(
    () => selectUiDialogs(pendingDialogs, activeWsId),
    [pendingDialogs, activeWsId],
  );

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.target;
    const val = el.value;
    const has = val.trim().length > 0;
    if (has !== hasInput) setHasInput(has);
    setDraftRouting(val);
    if (activeWsId) saveCurrentDraft(activeWsId);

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
      <div
        className="app"
        ref={appRef}
        onClickCapture={recordTelemetryEvent}
        onFocusCapture={recordTelemetryEvent}
      >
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
            groupOverrides={groupOverrides}
            searchQuery={searchQuery}
            searchHits={searchHits}
            quota={quota}
            onRefreshQuota={refreshQuota}
            systemStatus={systemStatus}
            onSelect={onSelectWorkspace}
            onDelete={onDeleteWorkspace}
            onDeleteProject={askDeleteProject}
            onToggleGroup={toggleGroup}
            onSearchChange={setSearchQuery}
            onJump={jumpToMessage}
            onCreate={() => onCreateWorkspace()}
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
                  <span className="panel-title" title={headerTitle(activeWs)}>
                    {headerTitle(activeWs)}
                  </span>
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
                    <span className="agents-chip-label">{chipLabel(activeWs, connected, tr)}</span>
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
                                        msg.pendingDelivery === "starting"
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
                                      onJumpToMessage={jumpToMessageInActiveWs}
                                      onCancelSubagent={onCancelSubagent}
                                      onCancelQueued={onCancelQueued}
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
                </div>
                <div aria-hidden="true" />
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
                    const canJump = quotedMsg.wsId === activeWs.id;
                    const QuotePreview = canJump ? "button" : "div";
                    const qa = workspaces
                      .find((ws) => ws.id === quotedMsg.wsId)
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
                          onClick={() => setQuotedMsg(null)}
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
                      onClick={() => {
                        void handleSend();
                      }}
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
            <SessionStats
              workspaceId={activeWs.id}
              connected={connected}
              agents={activeWs.agents}
            />
          </SidePanel>
        )}
        {activeWs && <Rail className="side-rail" items={railItems} />}

        {showCreateProject && (
          <CreateProjectDialog
            onClose={() => setShowCreateProject(false)}
            onCreate={createProject}
            hosts={hosts}
            onListDirs={listDirs}
            dirSuggestions={dirSuggestions}
          />
        )}

        {showCreate && (
          <CreateWorkspaceDialog
            hosts={hosts}
            onClose={() => setShowCreate(false)}
            onCreate={createWorkspace}
            onListDirs={listDirs}
            dirSuggestions={dirSuggestions}
            initialPath={createInPath}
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
            onClose={() => setSealingProjectId(null)}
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
            onRespond={respondUiDialog}
          />
        )}

        {addAgentFor && !projectSealed && (
          <AddAgentDialog
            presets={presets}
            models={models}
            codexAuth={codexAuth}
            onOpenCodexSetup={openCodexSetup}
            suspended={showCodexSetup}
            onClose={() => setAddAgentFor(null)}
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

type PanelId = "agents" | "files" | "changes" | "stats";
const WORKSPACE_ROOT: FileRef = { path: "." };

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

function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSetting(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice lasts for the session.
  }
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

// The header chip for the open workspace's agents: one agent's own state, or
// the counts for several.
function chipLabel(ws: Workspace, connected: boolean, tr: ReturnType<typeof useT>): string {
  if (ws.agents.length === 0) return tr("noAgents");
  if (ws.agents.length === 1) return pillLabel(ws.agents[0], connected);
  if (!connected) return tr("agentsOffline", { count: ws.agents.length });
  const busy = stateSummary(
    ws.agents.map((a) => {
      const s = agentState(a);
      return s === "working" || s === "waiting" || s === "sleeping" ? s : "idle";
    }),
  );
  return tr("agentsBusy", { count: ws.agents.length, busy });
}

function chipDot(ws: Workspace, connected: boolean): string {
  const s = sessionState(ws);
  if (s === "working") return "busy";
  if (s === "waiting" || s === "sleeping") return s;
  return connected ? "online" : "offline";
}
