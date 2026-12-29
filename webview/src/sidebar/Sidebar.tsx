import { telemetryTarget } from "../ui/telemetryEvents";
import type { ArchiveActions } from "./ArchiveContents";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { SidebarPopover } from "./SidebarPopover";
import type { QuotaState } from "../../../shared/quota";
import {
  memo,
  useCallback,
  useId,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { reviewTagLabel, type Workspace, type Project, type SystemStatus } from "../domain/client";
import { archivedFolderLabel, groupWorkspaces, type WorkspaceGroup } from "./groups";
import { Icon, type IconName } from "../ui/Icon";
import {
  isSelectionOverlayActive,
  isSelectionOverlayTarget,
  useManagedPopover,
} from "../ui/selectionOverlay";
import {
  AgentStack,
  hasActivePortraits,
  hasBusyAside,
  MobilePeekSheet,
  RowPeekButton,
  type ActiveAdvisor,
  type Peek,
} from "./AgentStack";
import { DEFAULT_BRANCH, workspaceStatus } from "../workspace/agents";
import { formatRelative } from "../ui/format";
import { RoleTag } from "../workspace/RoleTag";
import { NameInput } from "../project/NameInput";
import { ConfirmDialog } from "../workspace/ConfirmDialog";
import { DialogFrame, useDialogKeys } from "../workspace/DialogFrame";
import { createPortal } from "react-dom";
import { QuotaPanel } from "./QuotaPanel";
import { NeedsAvatars, NeedReasons, type Attention } from "../workspace/attention";
import { StreamSilence } from "./StreamSilence";
import { SidebarDebug } from "./SidebarDebug";

export function UsageFallback({
  onClose,
  failed = false,
  retry,
}: {
  onClose: () => void;
  failed?: boolean;
  retry?: () => void;
}) {
  const page = useRef<HTMLDivElement>(null);
  useDialogKeys(page, { onEscape: onClose });
  return createPortal(
    <div className="board-overlay" onClick={onClose}>
      <div
        ref={page}
        className="board-page usage-page"
        role="dialog"
        aria-modal="true"
        aria-label="Usage"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="bp-head no-search">
          <span className="bp-name">Usage</span>
          <button
            type="button"
            className="side-panel-btn bp-close"
            aria-label="Close"
            title="Close"
            data-dialog-focus
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="bp-empty">
          <p role={failed ? "alert" : "status"}>
            {failed
              ? "Could not load usage. Check your connection and try again."
              : "Loading usage…"}
          </p>
          {failed && (
            <button type="button" className="btn-secondary" onClick={retry}>
              Retry
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function gitTitle(git: { dirty: number; ahead: number; behind: number }): string {
  const parts: string[] = [];
  if (git.dirty) parts.push(`${git.dirty} changed file${git.dirty === 1 ? "" : "s"}`);
  if (git.ahead) parts.push(`${git.ahead} ahead`);
  if (git.behind) parts.push(`${git.behind} behind`);
  return parts.length ? parts.join(", ") : "clean";
}

function SessionCue({ workspace, connected }: { workspace: Workspace; connected: boolean }) {
  return connected ? <StreamSilence workspace={workspace} /> : null;
}

function GroupActions({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (root.current?.contains(e.target as Node) || isSelectionOverlayTarget(e.target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    <span
      className="ws-group-actions"
      ref={root}
      onBlur={(e) => {
        // WebKit can blur the trigger without focusing the tapped action.
        if (
          e.relatedTarget &&
          !e.currentTarget.contains(e.relatedTarget) &&
          !isSelectionOverlayTarget(e.relatedTarget)
        )
          setOpen(false);
      }}
      onClickCapture={(e) => {
        if (open && !trigger.current?.contains(e.target as Node)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (open && e.key === "Escape" && !isSelectionOverlayActive()) {
          e.preventDefault();
          trigger.current?.focus();
          setOpen(false);
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="ws-actions-toggle"
        aria-label={`Actions for ${label}`}
        title={`Actions for ${label}`}
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          e.currentTarget.focus();
          setOpen(!open);
        }}
      >
        <Icon name="pending" />
      </button>
      {children}
    </span>
  );
}

function PromoteChatButton({
  name,
  agents,
  sidebarOpen,
  onConfirm,
}: {
  name: string;
  agents: Workspace["agents"];
  sidebarOpen: boolean;
  onConfirm: (primaryAgentId?: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLSelectElement>(null);
  const [choice, setChoice] = useState<string>();
  const primaryAgentId =
    agents.length > 1
      ? (
          agents.find((agent) => agent.id === choice) ??
          agents.find((agent) => agent.isDefault) ??
          agents[0]
        ).id
      : undefined;
  const close = useCallback(() => {
    const el = panel.current;
    if (el && typeof el.hidePopover === "function") {
      try {
        if (el.matches(":popover-open")) el.hidePopover();
      } catch {}
    }
    setOpen(false);
  }, []);
  const syncManagedPopover = useManagedPopover(panel, trigger, {
    restoreFocusOnEscape: true,
    onDismiss: () => setOpen(false),
  });

  useLayoutEffect(() => {
    const el = panel.current;
    if (!open) {
      syncManagedPopover(false);
      return;
    }
    if (el && typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {}
    }
    syncManagedPopover(true);
    (pickerRef.current ?? cancelRef.current)?.focus({ preventScroll: true });
  }, [open, syncManagedPopover]);

  useEffect(() => {
    if (!sidebarOpen && open) close();
  }, [sidebarOpen, open, close]);

  useEffect(() => {
    if (!open || !trigger.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) close();
    });
    observer.observe(trigger.current);
    const closeForDialog = () => {
      if (document.activeElement?.closest('[aria-modal="true"]')) close();
    };
    closeForDialog();
    document.addEventListener("focusin", closeForDialog);
    return () => {
      document.removeEventListener("focusin", closeForDialog);
      observer.disconnect();
    };
  }, [open, close]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="task-archive promote-trigger"
        aria-label="Promote to project"
        title="Promote to project"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(e) => {
          e.stopPropagation();
          setChoice(undefined);
          setOpen((prev) => !prev);
        }}
      >
        <Icon name="up" />
      </button>
      {open &&
        createPortal(
          <section
            id={id}
            ref={panel}
            className="promote-popover"
            role="dialog"
            aria-label={`Promote ${name} to project`}
            popover="manual"
            data-popover-surface=""
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onToggle={(event) => {
              if (event.newState === "closed") {
                syncManagedPopover(false);
                setOpen(false);
              }
            }}
          >
            <header>
              <h2>Promote to project?</h2>
              <button
                type="button"
                aria-label="Close promote confirmation"
                title="Close"
                onClick={() => {
                  close();
                  trigger.current?.focus({ preventScroll: true });
                }}
              >
                <Icon name="close" />
              </button>
            </header>
            <p className="promote-body">
              Turn <strong className="promote-target">{name}</strong> into a project lead. You can
              add sessions and attach a repo later; this cannot be undone.
            </p>
            {primaryAgentId !== undefined && (
              <>
                <label className="promote-primary">
                  Primary Lead
                  <Icon name="lead" />
                  <select
                    ref={pickerRef}
                    value={primaryAgentId}
                    onChange={(event) => setChoice(event.target.value)}
                  >
                    {agents.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="promote-body">The other agents stay in this session.</p>
              </>
            )}
            <div className="promote-actions">
              <button
                ref={cancelRef}
                type="button"
                className="btn-secondary"
                onClick={() => {
                  close();
                  trigger.current?.focus({ preventScroll: true });
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  close();
                  onConfirm(primaryAgentId);
                }}
              >
                Promote
              </button>
            </div>
          </section>,
          document.body,
        )}
    </>
  );
}

export interface SidebarProps extends ArchiveActions {
  onPeek: Peek;
  workspaces: Workspace[];
  projects?: Project[];
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeWsId: string | null;
  connected: boolean;
  sidebarOpen?: boolean;
  committedProjectId: string | null;
  peekWsId: string | null;
  attention?: Attention;
  projectOrder?: string[];
  sessionOrder?: Record<string, string[]>;
  systemStatus: SystemStatus | null;
  quota?: QuotaState | null;
  onRefreshQuota?: (force?: boolean) => void;
  now?: number;
  onSelect: (wsId: string, source?: "project" | "session") => void;
  onOpenPalette: () => void;
  onCreateChat: () => void;
  onPromote: (wsId: string, primaryAgentId?: string) => void;
  onAttach: (projectId: string, root: string) => void;
  onOrderProjects: (ids: string[]) => void;
  onOrderSessions: (projectId: string, ids: string[]) => void;
  onDelete: (wsId: string) => void;
  onDeleteProject?: (projectId: string) => void;
  onCreate: () => void;
  onCreateProject?: () => void;
  onCreateIn: (cwd: string) => void;
  onReplayDemo: () => void;
  onDebugSnapshot: () => void | Promise<unknown>;
  onArchiveWorkspace?: (wsId: string) => void;
  onArchiveProject?: (projectId: string) => void;
  onRenameChat?: (workspaceId: string, title: string) => void;
  onRenameProject?: (projectId: string, name: string) => void;
  onOpenUsage?: () => void;
}

function NeedsYou({
  attention,
  sidebarOpen,
  onPeek,
}: Pick<SidebarProps, "attention" | "sidebarOpen" | "onPeek">) {
  if (!attention?.items.length) return null;
  return (
    <SidebarPopover
      label="Needs you"
      hint={`${attention.items.length} pending session${attention.items.length === 1 ? "" : "s"}`}
      sidebarOpen={sidebarOpen ?? true}
      triggerClass="needs-trigger"
      className="needs-popover"
      triggerContent={
        <>
          Needs you
          <span className="attention-badge attention-badge-needs">{attention.items.length}</span>
          <NeedsAvatars agents={attention.items.flatMap((item) => item.agents)} size={18} />
        </>
      }
    >
      {(open) =>
        open &&
        attention.items.map((item) => {
          const { id, name, context, reasons, agents, failureKeys } = item;
          return (
            <div key={id} className="needs-row">
              <button
                type="button"
                onClick={(e) => {
                  e.currentTarget.closest("section")?.hidePopover();
                  if (failureKeys?.length) attention.markFailureSeen(failureKeys);
                  onPeek(id);
                }}
              >
                {agents.length ? (
                  <NeedsAvatars agents={agents} size={26} />
                ) : (
                  <Icon name="agents" />
                )}
                <span className="needs-title">
                  <strong className="clip">{name}</strong>
                  <small className="clip">{context}</small>
                </span>
                <NeedReasons reasons={reasons} />
              </button>
              <button
                type="button"
                className="btn-inline icon-btn"
                aria-label={`Dismiss ${name}`}
                title="Dismiss"
                onClick={() => attention.dismissNeed(item)}
              >
                <Icon name="close" />
              </button>
            </div>
          );
        })
      }
    </SidebarPopover>
  );
}

const loadArchive = () => import("./ArchiveContents");

function activate(e: React.KeyboardEvent<HTMLElement>) {
  if (e.target !== e.currentTarget || !["Enter", " "].includes(e.key)) return;
  e.preventDefault();
  e.currentTarget.click();
}

export const Sidebar = memo(function Sidebar(p: SidebarProps) {
  const now = p.now ?? Date.now();
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [attach, setAttach] = useState<Project | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [archiveId, setArchiveId] = useState<string | null>(null);
  const [mobilePeek, setMobilePeek] = useState<{
    label: string;
    sessionIds: string[];
    mode: "lead" | "worker" | "project" | "chat";
  } | null>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const longPressOrigin = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  useEffect(() => () => clearTimeout(longPressTimer.current), []);
  const clearLongPress = useCallback(() => {
    clearTimeout(longPressTimer.current);
    longPressTimer.current = undefined;
    longPressOrigin.current = null;
  }, []);
  function longPressProps(
    label: string,
    sessions: Workspace[],
    mode: "lead" | "worker" | "project" | "chat",
  ) {
    if (!sessions.length) return {};
    const sessionIds = sessions.map((s) => s.id);
    return {
      onTouchStart: (e: React.TouchEvent<HTMLElement>) => {
        if (e.touches.length !== 1) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("button, input, a")) return;
        const touch = e.touches[0];
        clearLongPress();
        longPressOrigin.current = { x: touch.clientX, y: touch.clientY };
        longPressTimer.current = setTimeout(() => {
          suppressClick.current = true;
          setMobilePeek({ label, sessionIds, mode });
          longPressTimer.current = undefined;
        }, 420);
      },
      onTouchMove: (e: React.TouchEvent<HTMLElement>) => {
        const origin = longPressOrigin.current;
        if (!origin || !e.touches.length) return;
        const touch = e.touches[0];
        if (Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) > 10) clearLongPress();
      },
      onTouchEnd: clearLongPress,
      onTouchCancel: clearLongPress,
      onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
        if (suppressClick.current) e.preventDefault();
      },
    };
  }
  const activeFailureSources = p.attention?.activeFailureSources;
  const deleting = p.workspaces.find((ws) => ws.id === deleteId);
  const model = useMemo(
    () => groupWorkspaces(p.workspaces, p.projects, p.projectOrder, p.sessionOrder),
    [p.workspaces, p.projects, p.projectOrder, p.sessionOrder],
  );
  const { groups, owners, chats } = model;
  const current = groups.find(
    (g) => g.project.id === p.committedProjectId && g.project.archivedAt == null,
  );
  const other = groups.filter(
    (g) =>
      g !== current &&
      (g.project.archivedAt == null ||
        g.live.concat(g.past).some((w) => w.id === p.peekWsId) ||
        g.lead?.id === p.peekWsId),
  );
  const activeArchive = current?.past.find((w) => w.id === p.activeWsId);
  const activeArchiveId = activeArchive?.projectLink?.projectId;
  useLayoutEffect(() => {
    if (activeArchiveId) setArchiveId(activeArchiveId);
  }, [activeArchive?.id, activeArchiveId]);
  const list = useRef<HTMLDivElement>(null);
  const lastPositions = useRef(new Map<string, number>());
  const previous = useRef(p.committedProjectId);
  useLayoutEffect(() => {
    const root = list.current!;
    const next = new Map<string, number>();
    const changed = previous.current !== p.committedProjectId;
    previous.current = p.committedProjectId;
    const scroll = root.scrollTop;
    if (changed) root.scrollTop = 0;
    for (const el of root.querySelectorAll<HTMLElement>("[data-focus-project]")) {
      const id = el.dataset.focusProject!;
      const y = el.offsetTop;
      next.set(id, y);
      const before = lastPositions.current.get(id);
      if (
        !changed ||
        id !== p.committedProjectId ||
        before == null ||
        !el.animate ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        continue;
      el.animate(
        [{ transform: `translateY(${before - scroll - y}px)` }, { transform: "translateY(0)" }],
        {
          duration: 310,
          easing: "ease-out",
        },
      );
      el.querySelectorAll(".ws-group-items > .task-item").forEach((item, i) =>
        item.animate(
          [
            { opacity: 0, transform: "translateY(-5px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 180, delay: i * 28, fill: "backwards" },
        ),
      );
    }
    lastPositions.current = next;
  }, [p.committedProjectId, model, p.peekWsId, archiveId]);

  const dragImage = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ id: string; project?: string } | null>(null);
  function finishDrag() {
    drag.current = null;
    list.current
      ?.querySelectorAll("[data-reorder]")
      .forEach((row) => row.removeAttribute("data-reorder"));
  }
  function reorder(id: string, group?: WorkspaceGroup) {
    const project = group?.project.id;
    function side(e: React.DragEvent<HTMLElement>) {
      const { top, height } = e.currentTarget.getBoundingClientRect();
      return e.clientY < top + height / 2 ? "before" : "after";
    }
    const move = (source: string, placement: "before" | "after" | number) => {
      const ids = group
        ? group.items.map((w) => w.id)
        : other.filter((g) => g.project.archivedAt == null).map((g) => g.project.id);
      const from = ids.indexOf(source);
      const order = ids.filter((item) => item !== source);
      const destination =
        typeof placement === "number"
          ? from + placement
          : order.indexOf(id) + Number(placement === "after");
      if (from < 0 || destination < 0 || from === destination || destination >= ids.length) return;
      order.splice(destination, 0, source);
      if (project) p.onOrderSessions(project, order);
      else {
        // Reinsert the hidden current and archived projects in their manual slots.
        let i = 0;
        p.onOrderProjects(
          groups.map((g) => (ids.includes(g.project.id) ? order[i++] : g.project.id)),
        );
      }
    };
    return {
      draggable: true,
      onDragStart: (e: React.DragEvent<HTMLElement>) => {
        if (e.target !== e.currentTarget) return e.preventDefault();
        drag.current = { id, project };
        e.currentTarget.dataset.reorder = "source";
        // Keep native edge scrolling and Escape, but leave the preview in the list.
        e.dataTransfer.setDragImage(dragImage.current!, 0, 0);
        e.dataTransfer.effectAllowed = "move";
      },
      onDragOver: (e: React.DragEvent<HTMLElement>) => {
        if (!drag.current || drag.current.project !== project || drag.current.id === id) return;
        e.preventDefault();
        e.currentTarget.dataset.reorder = side(e);
      },
      onDragLeave: (e: React.DragEvent<HTMLElement>) => {
        if (
          e.currentTarget.dataset.reorder !== "source" &&
          !e.currentTarget.contains(e.relatedTarget as Node | null)
        )
          delete e.currentTarget.dataset.reorder;
      },
      onDrop: (e: React.DragEvent<HTMLElement>) => {
        e.preventDefault();
        if (drag.current && drag.current.project === project && drag.current.id !== id)
          move(drag.current.id, side(e));
        finishDrag();
      },
      onDragEnd: finishDrag,
      onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
        if (e.target === e.currentTarget && e.altKey && ["ArrowUp", "ArrowDown"].includes(e.key)) {
          e.preventDefault();
          move(id, e.key === "ArrowUp" ? -1 : 1);
        } else activate(e);
      },
    };
  }

  function rowAction(
    icon: IconName,
    label: string,
    action: () => void,
    className = "task-archive",
  ) {
    return (
      <button
        type="button"
        className={className}
        aria-label={label}
        title={label}
        onClick={(e) => {
          e.stopPropagation();
          action();
        }}
      >
        <Icon name={icon} />
      </button>
    );
  }
  function deleteButton(ws: Workspace) {
    const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
    const project = ws.projectLink?.role === "lead" ? owner?.id : undefined;
    if (owner?.status === "sealed" && (!project || !p.onDeleteProject)) return null;
    return rowAction(
      "close",
      project ? "Delete project" : "Delete session",
      () => {
        if (project && p.onDeleteProject) p.onDeleteProject(project);
        else setDeleteId(ws.id);
      },
      "task-delete",
    );
  }
  function renameInput(
    { id, name }: Workspace | Project,
    label: string,
    rename: SidebarProps["onRenameChat"],
  ) {
    return (
      <NameInput
        name={name}
        label={label}
        className="ws-group-rename"
        onDone={(next) => {
          setRenaming(null);
          if (next) rename?.(id, next);
        }}
      />
    );
  }
  function sessionRow(ws: Workspace, group?: WorkspaceGroup, peek = false) {
    const archived = ws.archivedAt != null;
    const canRename = !group && !archived && !ws.projectLink && p.onRenameChat;
    if (canRename && renaming === ws.id)
      return (
        <div key={ws.id} className={`task-item${ws.id === p.activeWsId ? " active" : ""}`}>
          {renameInput(ws, "Chat title", p.onRenameChat)}
        </div>
      );
    const state = archived
      ? "idle"
      : workspaceStatus(ws, hasBusyAside(p.asideActivity?.get(ws.id)));
    const rowMode = group ? "worker" : "chat";
    const rowHasAvatars =
      !archived &&
      hasActivePortraits([ws], {
        activeWsId: p.activeWsId,
        mode: rowMode,
        asideActivity: p.asideActivity,
        activeFailureSources,
      });
    const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
    const canArchive =
      !archived &&
      p.onArchiveWorkspace &&
      ws.projectLink?.role !== "lead" &&
      owner?.status !== "sealed" &&
      state === "idle" &&
      !ws.queued;
    const time = formatRelative(ws.lastMessageAt ?? ws.createdAt, now);
    const folder = archived && owner?.root ? archivedFolderLabel(ws, owner) : null;
    return (
      <div
        key={ws.id}
        role="button"
        tabIndex={0}
        {...(group && !archived && !peek ? reorder(ws.id, group) : { onKeyDown: activate })}
        {...(!archived ? longPressProps(ws.name, [ws], rowMode) : {})}
        className={`task-item ${archived ? "task-item-archived " : ""}${ws.id === p.activeWsId ? "active" : ""}`}
        title={ws.cwd}
        onClick={() => {
          if (suppressClick.current) {
            suppressClick.current = false;
            return;
          }
          (archived || owner?.archivedAt != null ? p.onPeek : p.onSelect)(ws.id);
        }}
      >
        {rowHasAvatars && (
          <AgentStack
            onPeek={p.onPeek}
            activeWsId={p.activeWsId}
            asideActivity={p.asideActivity}
            activeFailureSources={activeFailureSources}
            label={ws.name}
            sessions={[ws]}
            mode={rowMode}
            sidebarOpen={p.sidebarOpen ?? true}
          />
        )}
        <div className="task-info">
          <div className="task-name">
            <span className="task-name-text">
              {!archived && <RoleTag link={ws.projectLink} />}
              <span
                className="clip"
                title={ws.name}
                onDoubleClick={canRename ? () => setRenaming(ws.id) : undefined}
              >
                {ws.name}
              </span>
            </span>
            {!archived &&
              (() => {
                const label = reviewTagLabel(ws);
                return label ? (
                  <span className="review-tag" title={label}>
                    {label}
                  </span>
                ) : null;
              })()}
            {archived ? (
              <span className="task-time">{time}</span>
            ) : (
              <SessionCue workspace={ws} connected={p.connected} />
            )}
          </div>
          {folder && <div className="task-meta">{folder}</div>}
        </div>
        <span className="task-hover">
          {!archived && !rowHasAvatars && (
            <RowPeekButton
              label={ws.name}
              sessions={[ws]}
              activeWsId={p.activeWsId}
              mode={rowMode}
              sidebarOpen={p.sidebarOpen ?? true}
              asideActivity={p.asideActivity}
              activeFailureSources={activeFailureSources}
              onPeek={p.onPeek}
            />
          )}
          {canRename &&
            ws.id === p.activeWsId &&
            rowAction("pen", "Rename chat", () => setRenaming(ws.id))}
          {!archived && !ws.projectLink && (
            <PromoteChatButton
              name={ws.name}
              agents={ws.agents}
              sidebarOpen={p.sidebarOpen ?? true}
              onConfirm={(primaryAgentId) => p.onPromote(ws.id, primaryAgentId)}
            />
          )}
          {canArchive &&
            rowAction("archive", "Archive session", () => p.onArchiveWorkspace!(ws.id))}
          {archived && owner?.status !== "sealed" && (
            <button
              type="button"
              className="btn-inline"
              onClick={(e) => {
                e.stopPropagation();
                p.onRestore(ws.id);
              }}
            >
              Restore
            </button>
          )}
          {deleteButton(ws)}
        </span>
      </div>
    );
  }
  function renderGroup(group: WorkspaceGroup) {
    const { project, lead, items, past } = group;
    const { id, name } = project;
    const expanded = group === current;
    const peek =
      !expanded &&
      (lead?.id === p.peekWsId ? lead : [...items, ...past].find((w) => w.id === p.peekWsId));
    const sessions = (lead ? [lead] : [])
      .concat(expanded ? [] : items)
      .filter((w) => w !== peek && w.archivedAt == null);
    const groupMode = expanded ? "lead" : "project";
    const groupHasAvatars = hasActivePortraits(sessions, {
      activeWsId: p.activeWsId,
      mode: groupMode,
      asideActivity: p.asideActivity,
      activeFailureSources,
    });
    const git = lead?.git;
    const editing = renaming === id;
    const canEdit = project.status !== "sealed" && !project.archivedAt;
    const leadDelete = lead && (canEdit || project.status === "sealed") && deleteButton(lead);
    const hasActions = canEdit || Boolean(leadDelete);
    const open = archiveId === id;
    const target = lead ?? items[0] ?? past[0];
    return (
      <div key={id} className={`ws-group${peek ? " ws-peek" : ""}`} data-focus-project={id}>
        <div
          className={`ws-group-header ws-group-project${lead?.id === p.activeWsId ? " active" : ""}${expanded ? " current" : ""}`}
          title={lead ? `Open the lead of ${name}` : (project.root ?? "No repository")}
          role="button"
          tabIndex={0}
          {...(!expanded && !project.archivedAt && !editing
            ? reorder(id)
            : { onKeyDown: activate })}
          {...(!editing && !project.archivedAt ? longPressProps(name, sessions, groupMode) : {})}
          onClick={() => {
            if (suppressClick.current) {
              suppressClick.current = false;
              return;
            }
            if (!target || editing) return;
            if (project.archivedAt) p.onPeek(target.id);
            else p.onSelect(target.id, "project");
          }}
        >
          {groupHasAvatars && (
            <AgentStack
              onPeek={p.onPeek}
              activeWsId={p.activeWsId}
              asideActivity={p.asideActivity}
              activeFailureSources={activeFailureSources}
              label={name}
              sessions={sessions}
              mode={groupMode}
              sidebarOpen={p.sidebarOpen ?? true}
            />
          )}
          {peek && <Icon name="eye" />}
          {editing ? (
            renameInput(project, "Project name", p.onRenameProject)
          ) : (
            <span className="ws-group-title">
              <span
                className="clip ws-group-label"
                {...(canEdit &&
                  p.onRenameProject && {
                    title: "Double-click to rename",
                    onDoubleClick: (e: React.MouseEvent) => {
                      e.stopPropagation();
                      setRenaming(id);
                    },
                  })}
              >
                {name}
              </span>
              {project.status === "sealed" && (
                <span
                  className="ws-group-sealed sealed-badge sealed-badge-pill"
                  title={project.sealedReason ?? undefined}
                >
                  Sealed
                </span>
              )}
              {git?.branch && !DEFAULT_BRANCH.test(git.branch) && (
                <span className="clip ws-group-branch" title={`${git.branch}: ${gitTitle(git)}`}>
                  {git.branch}
                </span>
              )}
            </span>
          )}
          {!editing && (
            <span className="ws-group-status">
              {lead && <SessionCue workspace={lead} connected={p.connected} />}
              {!expanded && items.length > 0 && (
                <span className="ws-group-count">{items.length}</span>
              )}
            </span>
          )}
          {!editing && hasActions && (
            <GroupActions label={name}>
              {!groupHasAvatars && sessions.length > 0 && (
                <RowPeekButton
                  label={name}
                  sessions={sessions}
                  activeWsId={p.activeWsId}
                  mode={groupMode}
                  sidebarOpen={p.sidebarOpen ?? true}
                  asideActivity={p.asideActivity}
                  activeFailureSources={activeFailureSources}
                  onPeek={p.onPeek}
                />
              )}
              {canEdit &&
                rowAction(
                  project.root ? "plus" : "folder",
                  project.root ? `New session in ${name}` : "Attach repo",
                  () => {
                    if (project.root) p.onCreateIn(project.root);
                    else setAttach(project);
                  },
                  "ws-group-add",
                )}
              {canEdit &&
                rowAction(
                  "archive",
                  `Archive ${name} with its sessions`,
                  () => p.onArchiveProject?.(id),
                  "task-archive ws-group-archive",
                )}
              {leadDelete}
            </GroupActions>
          )}
          {!editing && !hasActions && !groupHasAvatars && sessions.length > 0 && (
            <span className="ws-group-actions">
              <RowPeekButton
                label={name}
                sessions={sessions}
                activeWsId={p.activeWsId}
                mode={groupMode}
                sidebarOpen={p.sidebarOpen ?? true}
                asideActivity={p.asideActivity}
                activeFailureSources={activeFailureSources}
                onPeek={p.onPeek}
              />
            </span>
          )}
        </div>
        {peek && <div className="ws-group-items">{sessionRow(peek, group, true)}</div>}
        {expanded && (items.length > 0 || past.length > 0) && (
          <div className="ws-group-items">
            {items.map((w) => sessionRow(w, group))}
            {past.length > 0 && (
              <>
                <div
                  className="ws-archive-toggle"
                  role="button"
                  tabIndex={0}
                  onKeyDown={activate}
                  aria-expanded={open}
                  {...telemetryTarget("sidebar.archive_toggle")}
                  onClick={() => setArchiveId(open ? null : id)}
                >
                  <span className="events-toggle" aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                  Archived<span className="ws-group-count">{past.length}</span>
                  {open && canEdit && (
                    <button
                      type="button"
                      className="ws-archived-purge"
                      title={`Delete the archived sessions of ${name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        p.onPurgeArchived(id);
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
                {open && past.map((w) => sessionRow(w, group))}
              </>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <>
      <SidebarDebug
        connected={p.connected}
        sidebarOpen={p.sidebarOpen ?? true}
        systemStatus={p.systemStatus}
        onCreate={p.onCreate}
        onCreateProject={p.onCreateProject}
        onUsage={() => p.onOpenUsage?.()}
        onReplayDemo={p.onReplayDemo}
        onDebugSnapshot={p.onDebugSnapshot}
      >
        <button type="button" className="search-bar" onClick={p.onOpenPalette}>
          <Icon name="search" />
          <span className="clip">Sessions, files, code…</span>
          <kbd>⌘K</kbd>
        </button>
        <NeedsYou attention={p.attention} sidebarOpen={p.sidebarOpen} onPeek={p.onPeek} />
        <span ref={dragImage} aria-hidden="true" className="ws-drag-image" />
        <div className="task-list" ref={list} data-offline={!p.connected ? "" : undefined}>
          {current && <h3 className="ws-section">Current project</h3>}
          {current && renderGroup(current)}
          {other.length > 0 && <h3 className="ws-section">Other projects</h3>}
          {other.map(renderGroup)}
          <h3 className="ws-section">
            Chats
            <button
              type="button"
              className="btn-inline icon-btn"
              title="New chat (⌘N)"
              aria-label="New chat"
              onClick={p.onCreateChat}
            >
              <Icon name="plus" />
            </button>
          </h3>
          {chats.map((w) => sessionRow(w))}
        </div>
        <SidebarPopover
          label="Archived"
          sidebarOpen={p.sidebarOpen ?? true}
          triggerClass="archive-trigger"
          className="archive-popover"
          triggerContent={
            <>
              <Icon name="archive" />
              Archived
              <span className="ws-group-count">
                {model.archived.length + groups.filter((g) => g.project.archivedAt != null).length}
              </span>
            </>
          }
        >
          {(open) =>
            open && (
              <LazyOverlay
                loader={loadArchive}
                properties={{ ...model, p, now: p.now }}
                loading={<span role="status">Loading archive…</span>}
                error={(retry) => (
                  <button type="button" className="btn-ghost" onClick={retry}>
                    Retry loading archive
                  </button>
                )}
              />
            )
          }
        </SidebarPopover>
        {p.quota && (
          <QuotaPanel
            sidebarOpen={p.sidebarOpen ?? true}
            quota={p.quota}
            refresh={p.onRefreshQuota}
            now={now}
            connected={p.connected}
          />
        )}
      </SidebarDebug>
      {attach && (
        <DialogFrame
          title={`Attach repo to ${attach.name}`}
          onClose={() => setAttach(null)}
          onSubmit={(e) => {
            e.preventDefault();
            const root = e.currentTarget.querySelector("input")!.value.trim();
            if (root) {
              p.onAttach(attach.id, root);
              setAttach(null);
            }
          }}
        >
          <label>
            Git repository path
            <input required data-dialog-focus name="root" autoComplete="off" />
          </label>
          <div className="dialog-actions">
            <button type="button" className="btn-secondary" onClick={() => setAttach(null)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              Attach repo
            </button>
          </div>
        </DialogFrame>
      )}
      {deleting && (
        <ConfirmDialog
          telemetryAction="confirm.delete_session"
          title={`Delete ${deleting.name}?`}
          body="This session and its message history will be deleted."
          confirmLabel="Delete session"
          danger
          onConfirm={() => p.onDelete(deleting.id)}
          onClose={() => setDeleteId(null)}
        />
      )}
      <MobilePeekSheet
        target={mobilePeek}
        workspaces={p.workspaces}
        activeWsId={p.activeWsId}
        asideActivity={p.asideActivity}
        activeFailureSources={activeFailureSources}
        sidebarOpen={p.sidebarOpen ?? true}
        onPeek={p.onPeek}
        onClose={() => setMobilePeek(null)}
      />
    </>
  );
});
