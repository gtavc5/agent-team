import { telemetryTarget } from "../ui/telemetryEvents";
import { AgentAvatar } from "../workspace/avatar";
import { FilterChip } from "../project/parts";
import { SidebarPopover } from "./SidebarPopover";
import type { QuotaState } from "../../../shared/quota";
import { memo, useState, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { Workspace, Project, SystemStatus, UiDialogRequest } from "../domain/client";
import { archivedFolderLabel, groupWorkspaces, type WorkspaceGroup } from "./groups";
import { workspaceStatus, type GroupStatus } from "./workspaceStatus";
import { Icon } from "../ui/Icon";
import { isSelectionOverlayActive, isSelectionOverlayTarget } from "../ui/selectionOverlay";
import { DEFAULT_BRANCH } from "../workspace/agents";
import { formatRelative } from "../ui/format";
import { RoleTag } from "../workspace/RoleTag";
import { NameInput } from "../project/NameInput";
import { ConfirmDialog } from "../workspace/dialogs";
import { DialogFrame, useDialogKeys } from "../workspace/DialogFrame";
import { createPortal } from "react-dom";
import { QuotaPanel } from "./QuotaPanel";
import { collapsedAttention, sessionAttention } from "./attention";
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

function SessionWait({ workspace }: { workspace: Workspace }) {
  const retry = workspace.agents.find((a) => a.retryLabel)?.retryLabel;
  if (retry) {
    const attempt = retry.match(/\bRetrying (?:in \d+s )?\((\d+)\b/)?.[1];
    return (
      <span className="session-silence tnum" title={retry}>
        <span className="clip">{attempt ? `Retrying (attempt ${attempt})` : "Retrying"}</span>
      </span>
    );
  }
  return <StreamSilence workspace={workspace} />;
}

function SessionCue({
  workspace,
  connected,
  activeWsId,
}: {
  workspace: Workspace;
  connected: boolean;
  activeWsId: string | null;
}) {
  const cue = workspace.id === activeWsId ? undefined : sessionAttention(workspace);
  if (!cue) return connected ? <SessionWait workspace={workspace} /> : null;
  if (cue === "unread") {
    const count = workspace.unread ?? 0;
    return (
      <span
        className="session-attention attention-badge"
        title={`${count} unread result${count === 1 ? "" : "s"}`}
      >
        <span className="clip">{count}</span>
      </span>
    );
  }
  return (
    <span
      className={`session-attention attention-${cue}${cue === "yourTurn" ? " awaits-tag" : ""}`}
    >
      <span className="clip">
        {
          {
            yourTurn: "Your turn",
            missed: "Missed schedule",
            failed: "Failed",
          }[cue]
        }
      </span>
    </span>
  );
}

function statusDotClass(state: GroupStatus): string {
  if (state === "working") return "running";
  if (state === "waiting") return "waiting";
  if (state === "aside") return "aside";
  return "idle";
}

function GroupActions({ label, children }: { label?: string; children: ReactNode }) {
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
      {label && (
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
      )}
      {children}
    </span>
  );
}

export interface SidebarProps {
  workspaces: Workspace[];
  projects?: Project[];
  asideBusyIds?: ReadonlySet<string>;
  activeWsId: string | null;
  connected: boolean;
  sidebarOpen?: boolean;
  committedProjectId: string | null;
  peekWsId: string | null;
  pendingDialogs?: UiDialogRequest[];
  projectOrder?: string[];
  sessionOrder?: Record<string, string[]>;
  systemStatus: SystemStatus | null;
  quota?: QuotaState | null;
  onRefreshQuota?: (force?: boolean) => void;
  now?: number;
  onSelect: (wsId: string) => void;
  onPeek: (wsId: string) => void;
  onOpenPalette: () => void;
  onCreateChat: () => void;
  onPromote: (wsId: string) => void;
  onAttach: (projectId: string, root: string) => void;
  onOrderProjects: (ids: string[]) => void;
  onOrderSessions: (projectId: string, ids: string[]) => void;
  onRestore: (wsId: string) => void;
  onDelete: (wsId: string) => void;
  onDeleteProject?: (projectId: string) => void;
  onCreate: () => void;
  onCreateProject?: () => void;
  onCreateIn: (cwd: string) => void;
  onReplayDemo: () => void;
  onDebugSnapshot: () => void | Promise<unknown>;
  onPurgeArchived: (projectId: string | null) => void;
  onArchiveWorkspace?: (wsId: string) => void;
  onArchiveProject?: (projectId: string) => void;
  onRenameProject?: (projectId: string, name: string) => void;
  onRestoreProject?: (projectId: string) => void;
  onOpenUsage?: () => void;
}

function Avatars({ ws }: { ws: Workspace }) {
  return (
    <span className="ws-avatars">
      {ws.agents.slice(0, 2).map((a) => (
        <AgentAvatar key={a.id} agent={a} size={18} inline />
      ))}
    </span>
  );
}

function NeedsYou({
  sessions,
  onPeek,
  pendingDialogs,
}: { sessions: Workspace[] } & Pick<SidebarProps, "onPeek" | "pendingDialogs">) {
  const [dismissed, setDismissed] = useState<Record<string, number>>({});
  const rows = sessions.map((ws) => {
    const at = ws.lastMessageAt ?? ws.createdAt;
    const reason = Boolean(ws.hasPendingQuestions)
      ? "Ask"
      : ws.schedules?.some((s) => s.status === "missed")
        ? "Missed schedule"
        : Boolean(ws.hasTerminalFailure) && dismissed[ws.id] !== at
          ? "Failed"
          : null;
    if (!reason) return null;
    const question =
      reason === "Ask" &&
      pendingDialogs?.find((d) => d.workspaceId === ws.id && d.method === "questions");
    const waiting = question && ws.agents.find((a) => a.id === question.agentId);
    return (
      <div key={ws.id} className="needs-row">
        <button type="button" onClick={() => onPeek(ws.id)}>
          {waiting ? <AgentAvatar agent={waiting} size={18} inline /> : <Avatars ws={ws} />}
          <span className="clip">{ws.name}</span>
          <span className={reason === "Failed" ? "attention-failed" : "attention-yourTurn"}>
            {reason}
          </span>
        </button>
        {reason === "Failed" && (
          <button
            type="button"
            className="btn-inline icon-btn"
            aria-label={`Dismiss failure in ${ws.name}`}
            title="Dismiss failure"
            onClick={() => setDismissed({ ...dismissed, [ws.id]: at })}
          >
            <Icon name="close" />
          </button>
        )}
      </div>
    );
  });
  return rows.some(Boolean) ? (
    <>
      <h3 className="ws-section">Needs you</h3>
      {rows}
    </>
  ) : null;
}

function ArchiveContents({
  groups,
  archived,
  owners,
  p,
}: ReturnType<typeof groupWorkspaces> & { p: SidebarProps }) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("All");
  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const projects = groups.filter((g) => g.project.archivedAt != null && matches(g.project.name));
  const sessions = archived.filter((ws) =>
    matches(`${ws.name} ${owners.get(ws.projectLink?.projectId ?? "")?.name ?? ""}`),
  );
  const isChat = (ws: Workspace) => !ws.projectLink || !owners.has(ws.projectLink.projectId);
  const chats = sessions.filter(isChat);
  const recent = sessions.filter((w) => !isChat(w)).slice(0, 10);
  const entries =
    tab === "Chats"
      ? chats
      : tab === "Projects"
        ? []
        : tab === "Sessions"
          ? sessions
          : [...chats, ...recent];
  const counts = {
    All: projects.length + chats.length + recent.length,
    Projects: projects.length,
    Sessions: sessions.length,
    Chats: chats.length,
  };
  return (
    <div
      className="archive-content"
      onClick={(e) => {
        if ((e.target as Element).closest("[data-leave-shelf]"))
          e.currentTarget.closest("section")?.hidePopover();
      }}
    >
      <input
        type="search"
        aria-label="Filter archive"
        placeholder="Filter archive"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="archive-tabs">
        {Object.entries(counts).map(([label, count]) => (
          <FilterChip
            key={label}
            label={label}
            count={count}
            pressed={tab === label}
            onClick={() => setTab(label)}
          />
        ))}
      </div>
      <div className="archive-entries">
        {(tab === "All" || tab === "Projects") &&
          projects.map(({ project, lead }) => (
            <div key={project.id}>
              <button
                type="button"
                className="clip"
                data-leave-shelf
                disabled={!lead}
                onClick={() => lead && p.onPeek(lead.id)}
              >
                <Icon name="folder" />
                {project.name}
              </button>
              {project.status !== "sealed" && (
                <button
                  type="button"
                  className="btn-inline"
                  aria-label={`Restore ${project.name}`}
                  onClick={() => p.onRestoreProject?.(project.id)}
                >
                  Restore
                </button>
              )}
            </div>
          ))}
        {entries.map((ws) => {
          const project = owners.get(ws.projectLink?.projectId ?? "");
          return (
            <div key={ws.id}>
              <button
                type="button"
                className="clip"
                data-leave-shelf
                aria-label={`Open archived ${ws.name}`}
                title={ws.cwd}
                onClick={() => p.onPeek(ws.id)}
              >
                {ws.name}
                <small>{project?.name ?? "Chat"}</small>
              </button>
              {project?.status !== "sealed" && (
                <button
                  type="button"
                  className="btn-inline"
                  aria-label={`Restore ${ws.name}`}
                  onClick={() => p.onRestore(ws.id)}
                >
                  Restore
                </button>
              )}
            </div>
          );
        })}
        {!entries.length && (!(tab === "All" || tab === "Projects") || !projects.length) && (
          <p>No matches</p>
        )}
      </div>
      {chats.length > 0 && (tab === "All" || tab === "Chats") && (
        <button
          type="button"
          className="btn-quiet"
          data-leave-shelf
          title="Delete the archived workspaces that belong to no project"
          onClick={() => p.onPurgeArchived(null)}
        >
          Clear archived chats
        </button>
      )}
    </div>
  );
}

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

  const drag = useRef<{ id: string; project?: string } | null>(null);
  function reorder(id: string, group?: WorkspaceGroup) {
    const project = group?.project.id;
    const move = (source: string, delta = 0) => {
      const ids = group
        ? group.items.map((w) => w.id)
        : other.filter((g) => g.project.archivedAt == null).map((g) => g.project.id);
      const destination = ids.indexOf(id) + delta;
      const from = ids.indexOf(source);
      if (from < 0 || destination < 0 || from === destination || destination >= ids.length) return;
      const order = [...ids];
      order.splice(destination, 0, ...order.splice(from, 1));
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
      onDragStart: (e: React.DragEvent) => {
        drag.current = { id, project };
        e.dataTransfer.setData("text/plain", id);
        e.dataTransfer.effectAllowed = "move";
      },
      onDragOver: (e: React.DragEvent) => {
        if (drag.current && drag.current.project === project) e.preventDefault();
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        if (drag.current && drag.current.project === project) move(drag.current.id);
        drag.current = null;
      },
      onDragEnd: () => {
        drag.current = null;
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
        if (e.target === e.currentTarget && e.altKey && ["ArrowUp", "ArrowDown"].includes(e.key)) {
          e.preventDefault();
          move(id, e.key === "ArrowUp" ? -1 : 1);
        } else activate(e);
      },
    };
  }

  const deleteButton = (ws: Workspace) => {
    const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
    if (owner?.status === "sealed") return null;
    const project = ws.projectLink?.role === "lead" ? owner?.id : undefined;
    return (
      <button
        type="button"
        className="task-delete"
        aria-label={project ? "Delete project" : "Delete session"}
        title={project ? "Delete project" : "Delete session"}
        onClick={(e) => {
          e.stopPropagation();
          if (project && p.onDeleteProject) p.onDeleteProject(project);
          else setDeleteId(ws.id);
        }}
      >
        <Icon name="close" />
      </button>
    );
  };
  function sessionRow(ws: Workspace, group?: WorkspaceGroup, peek = false) {
    const archived = ws.archivedAt != null;
    const state = archived ? "idle" : workspaceStatus(ws, p.asideBusyIds);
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
        className={`task-item ${archived ? "task-item-archived " : ""}${ws.id === p.activeWsId ? "active" : ""}`}
        title={ws.cwd}
        onClick={() => (archived || peek ? p.onPeek : p.onSelect)(ws.id)}
      >
        <Avatars ws={ws} />
        {state !== "idle" && (
          <div className={`task-status ${statusDotClass(state)}`} aria-hidden="true" />
        )}
        <div className="task-info">
          <div className="task-name">
            <span className="task-name-text">
              {!archived && <RoleTag link={ws.projectLink} />}
              <span className="clip" title={ws.name}>
                {ws.name}
              </span>
            </span>
            {archived ? (
              <span className="task-time">{time}</span>
            ) : (
              <SessionCue activeWsId={p.activeWsId} workspace={ws} connected={p.connected} />
            )}
          </div>
          {folder && <div className="task-meta">{folder}</div>}
        </div>
        <span className="task-hover">
          {!archived && !ws.projectLink && (
            <button
              type="button"
              className="task-archive"
              title="Promote to project"
              aria-label="Promote to project"
              onClick={(e) => {
                e.stopPropagation();
                p.onPromote(ws.id);
              }}
            >
              <Icon name="up" />
            </button>
          )}
          {canArchive && (
            <button
              type="button"
              className="task-archive"
              title="Archive session"
              aria-label="Archive session"
              onClick={(e) => {
                e.stopPropagation();
                p.onArchiveWorkspace!(ws.id);
              }}
            >
              <Icon name="archive" />
            </button>
          )}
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
    const { project, lead, items, past, live } = group;
    const { id, name } = project;
    const expanded = group === current;
    const peek =
      !expanded &&
      (lead?.id === p.peekWsId ? lead : [...items, ...past].find((w) => w.id === p.peekWsId));
    const attention = !expanded && collapsedAttention(live, p.activeWsId);
    const statuses = (expanded && lead ? [lead] : live).map((w) =>
      workspaceStatus(w, p.asideBusyIds),
    );
    const status = (["working", "waiting", "aside"] as const).find((s) => statuses.includes(s));
    const git = lead?.git;
    const editing = renaming === id;
    const canEdit = project.status !== "sealed" && !project.archivedAt;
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
          onClick={() => {
            if (target && !editing) (project.archivedAt ? p.onPeek : p.onSelect)(target.id);
          }}
        >
          {lead && <Avatars ws={lead} />}
          {peek && <Icon name="eye" />}
          {editing ? (
            <NameInput
              name={name}
              label="Project name"
              className="ws-group-rename"
              onDone={(next) => {
                setRenaming(null);
                if (next) p.onRenameProject?.(id, next);
              }}
            />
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
              {status && (
                <span className={`task-status ${statusDotClass(status)}`} aria-hidden="true" />
              )}
              {attention ? (
                <span
                  className={`ws-group-attention attention-${attention.category}`}
                  role="status"
                  aria-label={`${name}: ${attention.summary}`}
                  title={attention.summary}
                >
                  {attention.label}
                </span>
              ) : (
                lead && (
                  <SessionCue activeWsId={p.activeWsId} workspace={lead} connected={p.connected} />
                )
              )}
              {!expanded && !attention && items.length > 0 && (
                <span className="ws-group-count">{items.length}</span>
              )}
            </span>
          )}
          {!editing && canEdit && (
            <GroupActions label={expanded ? name : undefined}>
              <button
                type="button"
                className="ws-group-add"
                aria-label={project.root ? `New session in ${name}` : "Attach repo"}
                title={project.root ? `New session in ${name}` : "Attach repo"}
                onClick={(e) => {
                  e.stopPropagation();
                  if (project.root) p.onCreateIn(project.root);
                  else setAttach(project);
                }}
              >
                <Icon name={project.root ? "plus" : "folder"} />
              </button>
              <button
                type="button"
                className="task-archive ws-group-archive"
                aria-label={`Archive ${name} with its sessions`}
                title={`Archive ${name} with its sessions`}
                onClick={(e) => {
                  e.stopPropagation();
                  p.onArchiveProject?.(id);
                }}
              >
                <Icon name="archive" />
              </button>
              {lead && deleteButton(lead)}
            </GroupActions>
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
        <div className="task-list" ref={list}>
          <NeedsYou
            pendingDialogs={p.pendingDialogs}
            sessions={groups
              .filter((g) => !g.project.archivedAt)
              .flatMap((g) => g.live)
              .concat(chats)}
            onPeek={p.onPeek}
          />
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
            </>
          }
        >
          {(open) => open && <ArchiveContents {...model} p={p} />}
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
    </>
  );
});
