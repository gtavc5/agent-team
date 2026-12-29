import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  summarizeLastExchange,
  summarizeLastPreview,
  summarizeTurnProgress,
} from "../../../shared/peek-summary";
import type { AgentTurnProgress } from "../../../shared/workspace-types";
import { clipAsidePreview, type AgentInfo, type Workspace } from "../domain/client";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
import { visibleAsideReplies } from "../viewport/jumpLatest";
import { agentState, isAgentWorking } from "../workspace/agents";
import { AgentAvatar } from "../workspace/avatar";
import { sameLogicalModel, shortModel } from "../workspace/models";
import { SidebarPopover } from "./SidebarPopover";

const SUBAGENT_TOOL_NAMES = new Set([
  "subagent",
  "pi_subagent",
  "invoke_subagent",
  "subagent_workflow",
  "agent",
  "task",
]);

function isSubagentToolName(name: string | undefined): boolean {
  return !!name && SUBAGENT_TOOL_NAMES.has(name.toLowerCase());
}

export type PortraitRing = "error" | "warn" | "working" | "subagent" | "unread" | "idle";

const RING_RANK: Record<PortraitRing, number> = {
  error: 5,
  warn: 4,
  working: 3,
  subagent: 2,
  unread: 1,
  idle: 0,
};

export interface ActiveAdvisor {
  agent: AgentInfo;
  asideId: string;
  status?: "working" | "retrying" | "failed" | "unread" | "queued";
  activityAt?: number;
}

export function hasBusyAside(advisors?: readonly ActiveAdvisor[]): boolean {
  return !!advisors?.some(
    (a) =>
      a.status === undefined ||
      a.status === "working" ||
      a.status === "retrying" ||
      a.status === "queued",
  );
}

interface RowDetail {
  session: Workspace;
  agent: AgentInfo;
  ring: PortraitRing;
  working: boolean;
  waiting: boolean;
  unreadCount: number;
  failed: boolean;
  missedLabel?: string;
  activityAt: number;
  // Non-redundant session/role label shown only when multiple sessions are aggregated.
  context?: string;
  advisor?: ActiveAdvisor;
}

interface Portrait {
  sessionId: string;
  agent: AgentInfo;
  ring: PortraitRing;
  working: boolean;
  activityAt: number;
  details: RowDetail[];
}

export type Peek = (id: string, aside?: { id: string; agentId: string }) => void;

function liveStatusText(agent: AgentInfo, missedLabel?: string): string | undefined {
  if (agent.retryLabel) return agent.retryLabel;
  if (agent.networkWaiting) return "Waiting for network";
  if (agent.compacting) return "Compacting…";
  if (missedLabel) return missedLabel;
  if (agent.activity && agent.activity.toLowerCase() !== "working") return agent.activity;
  return undefined;
}

// Only derive live summaries from messages that belong to the current live tail
// (never from stale pre-reconnect caches or detached historical slices).
function hasCurrentTailMessages(session: Workspace | undefined, epoch: number): boolean {
  return (
    !!session &&
    !session.hasNewer &&
    session.messages.length > 0 &&
    (session.messagesEpoch === epoch || !session.messagesLoaded)
  );
}

function resolveTurnProgress(
  session: Workspace | undefined,
  agent: AgentInfo,
  working: boolean,
  waiting: boolean,
  epoch: number,
): AgentTurnProgress | undefined {
  if (!working && !waiting) return undefined;
  if (hasCurrentTailMessages(session, epoch)) {
    const fromMessages = summarizeTurnProgress(session!.messages, agent.id, agent.backgroundTasks);
    if (fromMessages) return fromMessages;
  }
  if (agent.turnProgress) return agent.turnProgress;
  if (agent.backgroundTasks?.length) {
    return summarizeTurnProgress([], agent.id, agent.backgroundTasks);
  }
  return undefined;
}

function ProgressLine({
  agent,
  working,
  waiting,
  missedLabel,
  progress,
}: {
  agent: AgentInfo;
  working: boolean;
  waiting: boolean;
  missedLabel?: string;
  progress: AgentTurnProgress | undefined;
}) {
  const override = liveStatusText(agent, missedLabel);
  if (override) {
    return (
      <span className="activity-progress">
        <span className="clip">{override}</span>
      </span>
    );
  }
  const toolCount = progress?.toolCount ?? 0;
  const subCount = progress?.subagentCount ?? 0;
  const bgCount = progress?.backgroundCount ?? 0;
  const lastTool = progress?.lastTool;
  const showLastTool = !!lastTool && !(subCount > 0 && isSubagentToolName(lastTool));

  if (toolCount > 0 || subCount > 0 || bgCount > 0) {
    const subText =
      subCount === 1
        ? progress?.subagentLabel
          ? `subagent (${progress.subagentLabel})`
          : "1 subagent"
        : progress?.subagentLabel
          ? `${subCount} subagents (${progress.subagentLabel})`
          : `${subCount} subagents`;
    const bgText =
      bgCount === 1
        ? progress?.backgroundLabel
          ? `shell (${progress.backgroundLabel})`
          : "1 background task"
        : progress?.backgroundLabel
          ? `${bgCount} background tasks (${progress.backgroundLabel})`
          : `${bgCount} background tasks`;
    return (
      <span className="activity-progress">
        {toolCount > 0 && (
          <span className="activity-pill tnum">
            {toolCount} {toolCount === 1 ? "tool" : "tools"}
          </span>
        )}
        {toolCount > 0 && (showLastTool || subCount > 0 || bgCount > 0) && " "}
        {showLastTool && <span className="activity-tool clip">{lastTool}</span>}
        {showLastTool && (subCount > 0 || bgCount > 0) && " "}
        {subCount > 0 && <span className="activity-subagent clip">{subText}</span>}
        {subCount > 0 && bgCount > 0 && " "}
        {bgCount > 0 && <span className="activity-subagent clip">{bgText}</span>}
        {progress?.phase === "replying" && toolCount > 0 && subCount === 0 && bgCount === 0 && (
          <>
            {" "}
            <span className="activity-phase">Replying…</span>
          </>
        )}
      </span>
    );
  }

  if (agent.goal) {
    return (
      <span className="activity-progress">
        <span className="clip">{agent.goal}</span>
      </span>
    );
  }

  if (working) {
    const phaseText =
      progress?.phase === "replying"
        ? "Replying…"
        : progress?.phase === "thinking"
          ? "Thinking…"
          : "Working…";
    return (
      <span className="activity-progress">
        <span className="activity-phase">{phaseText}</span>
      </span>
    );
  }

  if (waiting) {
    return (
      <span className="activity-progress">
        <span className="activity-phase">Waiting on background work…</span>
      </span>
    );
  }
  return null;
}

const PEEK_TAIL_LOAD_BUDGET = 8;
const PEEK_DEFAULT_ROWS = 3;

function needsPeekTailLoad(session: Workspace, epoch: number, advisor?: ActiveAdvisor): boolean {
  if (advisor || session.hasNewer) return false;
  if (session.messagesLoaded && session.messagesEpoch === epoch) return false;
  return true;
}

function stateBadge(detail: RowDetail): { label: string; className: string } | null {
  switch (detail.ring) {
    case "error":
      return { label: "Failed", className: "activity-state is-failed" };
    case "warn":
      return {
        label: detail.missedLabel ? "Missed" : "Retrying",
        className: "activity-state is-warn",
      };
    case "working":
      return null;
    case "subagent":
      return {
        label: detail.advisor ? "Running" : "Waiting",
        className: "activity-state is-subagent",
      };
    case "unread":
      return {
        label: detail.unreadCount > 1 ? `${detail.unreadCount} new` : "Unread",
        className: "activity-state is-unread",
      };
    default:
      return { label: "Idle", className: "activity-state" };
  }
}

export function ActivityRows({
  rows,
  onPeek,
  onClose,
}: {
  rows: Portrait[];
  onPeek: Peek;
  onClose?: () => void;
}) {
  // Snapshot visibility on opening so scrolling doesn't move targets under the pointer.
  const [visible, setVisible] = useState(new Set<string>());
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    setVisible(visibleAsideReplies());
  }, []);
  const client = useServerClient();
  const { connected, connectionEpoch: epoch } = useConnectionStatus();
  const asides = useServerSelector((s) => s.asides);
  const seen = new Set<string>();
  // Bound tail fetches to at most PEEK_TAIL_LOAD_BUDGET unique sessions per popover opening.
  const requestedIds = useRef(new Set<string>());

  // Cap by visible destination entries (not portrait groups) so merged Asides
  // of the same model never blow past the 3-entry budget on mobile or desktop.
  const totalEntries = rows.reduce((sum, row) => sum + row.details.length, 0);
  const displayedRows: Portrait[] = [];
  if (expanded || totalEntries <= PEEK_DEFAULT_ROWS) {
    displayedRows.push(...rows);
  } else {
    let remaining = PEEK_DEFAULT_ROWS;
    for (const row of rows) {
      if (remaining <= 0) break;
      if (row.details.length <= remaining) {
        displayedRows.push(row);
        remaining -= row.details.length;
      } else {
        displayedRows.push({ ...row, details: row.details.slice(0, remaining) });
        remaining = 0;
      }
    }
  }
  const hiddenCount = expanded ? 0 : Math.max(0, totalEntries - PEEK_DEFAULT_ROWS);

  const eligibleIds: string[] = [];
  const eligibleSet = new Set<string>();
  for (const row of displayedRows) {
    for (const detail of row.details) {
      if (
        !eligibleSet.has(detail.session.id) &&
        needsPeekTailLoad(detail.session, epoch, detail.advisor)
      ) {
        eligibleSet.add(detail.session.id);
        eligibleIds.push(detail.session.id);
      }
    }
  }
  const pendingLoadIds = new Set<string>();
  const toRequest: string[] = [];
  let remainingBudget = Math.max(0, PEEK_TAIL_LOAD_BUDGET - requestedIds.current.size);
  for (const id of eligibleIds) {
    if (requestedIds.current.has(id)) {
      pendingLoadIds.add(id);
    } else if (remainingBudget > 0) {
      pendingLoadIds.add(id);
      toRequest.push(id);
      remainingBudget--;
    }
  }
  const requestKey = toRequest.join(",");
  useEffect(() => {
    if (!connected || !requestKey) return;
    for (const id of requestKey.split(",")) {
      if (requestedIds.current.size >= PEEK_TAIL_LOAD_BUDGET || requestedIds.current.has(id))
        continue;
      requestedIds.current.add(id);
      client.loadMessages(id);
    }
  }, [client, connected, epoch, requestKey]);

  return (
    <>
      {displayedRows.map(({ sessionId, agent: portraitAgent, details }) => (
        <div key={sessionId + "/" + portraitAgent.id} className="activity-agent">
          {details.map((detail, i) => {
            const { session, agent, ring, working, waiting, missedLabel, context, advisor } =
              detail;
            const aside = advisor && asides.find((a) => a.id === advisor.asideId);
            const targetSession = advisor ? aside : session;
            const targetAgent = advisor ? advisor.agent : agent;
            const turn =
              aside?.messagesEpoch === epoch
                ? aside.messages.find(
                    (m) => m.agentId === advisor?.agent.id && m.status === "streaming",
                  )
                : undefined;
            const inView = turn && visible.has(turn.id);
            const progress = resolveTurnProgress(
              targetSession,
              targetAgent,
              working,
              waiting,
              epoch,
            );

            const exchange = hasCurrentTailMessages(targetSession, epoch)
              ? summarizeLastExchange(
                  targetSession!.messages,
                  targetSession!.agents.length > 1 ? targetAgent.id : undefined,
                )
              : undefined;

            let promptPreview: string | undefined;
            let replyPreviewText: string | undefined;
            if (advisor) {
              const promptMsg =
                turn?.replyTo &&
                aside?.messages.find((m) => m.id === turn.replyTo && m.kind === "user");
              const rawPrompt =
                exchange?.prompt ||
                (promptMsg && promptMsg.content) ||
                aside?.aside?.anchor.content;
              promptPreview = rawPrompt ? clipAsidePreview(rawPrompt, 100) : undefined;
              const rawReply = !inView && (progress?.preview || exchange?.reply);
              const clipped = rawReply ? clipAsidePreview(rawReply, 140) : undefined;
              const key = aside && clipped ? aside.id + "/" + clipped : undefined;
              if (key && !seen.has(key)) {
                seen.add(key);
                replyPreviewText = clipped;
              }
            } else {
              promptPreview = exchange?.prompt ? clipAsidePreview(exchange.prompt, 100) : undefined;
              const freshLocalPreview =
                exchange?.reply ||
                (hasCurrentTailMessages(session, epoch)
                  ? summarizeLastPreview(
                      session.messages,
                      session.agents.length > 1 ? agent.id : undefined,
                    )
                  : undefined);
              replyPreviewText = working
                ? progress?.preview || freshLocalPreview || session.lastPreview
                : freshLocalPreview || session.lastPreview;
              if (replyPreviewText && promptPreview && replyPreviewText === promptPreview) {
                replyPreviewText = undefined;
              }
            }

            const isHighlighted = ring === "unread" || ring === "error" || ring === "warn";
            const loadingPreview =
              connected && !replyPreviewText && !promptPreview && pendingLoadIds.has(session.id);
            const showFallbackModel =
              !working &&
              !waiting &&
              !replyPreviewText &&
              !promptPreview &&
              !advisor &&
              !loadingPreview;
            const badge = stateBadge(detail);
            const rowClass =
              ring === "error"
                ? "is-unread is-failed"
                : ring === "warn"
                  ? "is-unread is-warn"
                  : ring === "unread"
                    ? "is-unread"
                    : undefined;

            return (
              <button
                type="button"
                key={advisor?.asideId ?? i}
                className={rowClass}
                onClick={(e) => {
                  e.currentTarget.closest("section")?.hidePopover?.();
                  onClose?.();
                  onPeek(sessionId, advisor && { id: advisor.asideId, agentId: advisor.agent.id });
                }}
              >
                {i === 0 && <AgentAvatar agent={portraitAgent} size={24} inline />}
                <span className="activity-body">
                  <span className="activity-head">
                    <span className="activity-title">
                      {i === 0 ? (
                        <strong className="clip">{portraitAgent.name}</strong>
                      ) : (
                        <span className="sr-only">{portraitAgent.name}</span>
                      )}
                      {advisor && (
                        <>
                          {" "}
                          <span className="activity-badge">Aside</span>
                        </>
                      )}
                      {context && (
                        <>
                          {" "}
                          <span className="activity-context clip">{context}</span>
                        </>
                      )}
                    </span>
                    {ring === "working" && i === 0 ? (
                      <span className="task-status running" aria-label="Working" role="img" />
                    ) : (
                      badge && (
                        <>
                          {" "}
                          <span className={badge.className}>{badge.label}</span>
                        </>
                      )
                    )}
                  </span>{" "}
                  <ProgressLine
                    agent={targetAgent}
                    working={working}
                    waiting={waiting}
                    missedLabel={missedLabel}
                    progress={progress}
                  />
                  {promptPreview && (
                    <span className="activity-prompt">
                      <span className="activity-prompt-label">You</span>
                      <span className="activity-prompt-text">{promptPreview}</span>
                    </span>
                  )}
                  {replyPreviewText && (
                    <span className={isHighlighted ? "activity-topic is-unread" : "activity-topic"}>
                      {replyPreviewText}
                    </span>
                  )}
                  {loadingPreview && !working && <span className="activity-phase">Loading…</span>}
                  {showFallbackModel && (
                    <span className="activity-model">{shortModel(agent.model)}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          className="activity-more-rows"
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(true);
          }}
        >
          Show {hiddenCount} more
        </button>
      )}
    </>
  );
}

function lastResponder(ws: Workspace, fallback: AgentInfo | undefined): AgentInfo | undefined {
  if (!ws.hasNewer && ws.messages.length > 0) {
    for (let i = ws.messages.length - 1; i >= 0; i--) {
      const m = ws.messages[i];
      if (m.kind === "agent" && m.agentId) {
        const found = ws.agents.find((a) => a.id === m.agentId);
        if (found) return found;
      }
    }
  }
  return fallback;
}

export interface BuildRowsOptions {
  activeWsId: string | null;
  mode: "lead" | "worker" | "project" | "chat";
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeFailureSources?: ReadonlySet<string>;
  includeIdle?: boolean;
}

export function buildPortraitRows(sessions: Workspace[], opts: BuildRowsOptions): Portrait[] {
  const { activeWsId, mode, asideActivity, activeFailureSources, includeIdle = false } = opts;
  const rows: Portrait[] = [];
  const collapsed = mode === "project";

  // A shared portrait may have multiple destinations. Only merge activities within a session.
  function add(sessionId: string, agent: AgentInfo, detail: RowDetail) {
    const existing =
      (collapsed || detail.advisor) &&
      rows.find(
        ({ agent: member, sessionId: owner }) =>
          owner === sessionId &&
          member.name === agent.name &&
          member.avatar === agent.avatar &&
          (collapsed || sameLogicalModel(member.model, agent.model)),
      );
    if (existing) {
      if (detail.advisor && existing.ring === "idle") {
        existing.details = [];
      }
      if (RING_RANK[detail.ring] > RING_RANK[existing.ring]) existing.ring = detail.ring;
      existing.working ||= detail.working;
      existing.activityAt = Math.max(existing.activityAt, detail.activityAt);
      existing.details.push(detail);
    } else {
      rows.push({
        sessionId,
        agent,
        ring: detail.ring,
        working: detail.working,
        activityAt: detail.activityAt,
        details: [detail],
      });
    }
  }

  for (const ws of sessions) {
    const lead =
      ws.projectLink?.role === "lead" && (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
    const agents = lead ? [lead, ...ws.agents.filter((a) => a !== lead)] : ws.agents;
    const unreadCount = ws.id === activeWsId ? 0 : (ws.unread ?? 0);
    const missed = ws.schedules?.filter((s) => s.status === "missed") ?? [];
    const baseAt = ws.lastMessageAt ?? ws.createdAt;
    const hasFailure =
      !!ws.hasTerminalFailure && (activeFailureSources ? activeFailureSources.has(ws.id) : true);
    const defaultAgent = lead || (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
    const responder =
      unreadCount > 0 || hasFailure || includeIdle ? lastResponder(ws, defaultAgent) : undefined;

    for (const agent of agents) {
      const retrying = !!agent.retryLabel || !!agent.networkWaiting;
      const working = isAgentWorking(agent);
      const waiting = !working && agentState(agent) === "waiting";
      const missedSchedule = missed.find((s) =>
        s.agentId ? s.agentId === agent.id : agent === defaultAgent,
      );
      const failedForAgent = hasFailure && agent === responder;
      const unreadForAgent = unreadCount > 0 && agent === responder;

      let ring: PortraitRing = "idle";
      if (failedForAgent) ring = "error";
      else if (retrying || missedSchedule) ring = "warn";
      else if (working) ring = "working";
      else if (waiting) ring = "subagent";
      else if (unreadForAgent) ring = "unread";

      if (ring === "idle" && !(includeIdle && agent === responder)) continue;

      const context = collapsed
        ? agent === lead
          ? agent.name.toLowerCase() === "lead"
            ? undefined
            : "Lead"
          : lead
            ? "Lead session"
            : ws.name
        : undefined;
      add(ws.id, agent, {
        session: ws,
        agent,
        ring,
        working: ring === "working" || (ring === "warn" && working),
        waiting,
        unreadCount: unreadForAgent ? unreadCount : 0,
        failed: failedForAgent,
        missedLabel: missedSchedule ? `Missed: ${missedSchedule.text}` : undefined,
        activityAt: agent.lastStreamAt ?? baseAt,
        context,
      });
    }
  }

  for (const ws of sessions) {
    const baseAt = ws.lastMessageAt ?? ws.createdAt;
    for (const advisor of asideActivity?.get(ws.id) ?? []) {
      const status = advisor.status ?? "working";
      if (status === "queued") continue;
      if (status === "failed" && activeFailureSources && !activeFailureSources.has(advisor.asideId))
        continue;
      const at = advisor.activityAt ?? baseAt;
      const ring: PortraitRing =
        status === "failed"
          ? "error"
          : status === "retrying"
            ? "warn"
            : status === "working"
              ? "subagent"
              : "unread";
      const context = collapsed ? ws.name : undefined;
      add(ws.id, advisor.agent, {
        session: ws,
        agent: advisor.agent,
        ring,
        working: status === "working" || status === "retrying",
        waiting: false,
        unreadCount: status === "unread" ? 1 : 0,
        failed: status === "failed",
        activityAt: at,
        context,
        advisor,
      });
    }
  }

  return rows.sort((a, b) => RING_RANK[b.ring] - RING_RANK[a.ring] || b.activityAt - a.activityAt);
}

export function hasActivePortraits(sessions: Workspace[], opts: BuildRowsOptions): boolean {
  return buildPortraitRows(sessions, { ...opts, includeIdle: false }).length > 0;
}

const RING_CLASS: Record<PortraitRing, string | undefined> = {
  error: "ring-error",
  warn: "ring-warn",
  working: "ring-working",
  subagent: "ring-subagent",
  unread: "ring-unread",
  idle: undefined,
};

export function AgentStack({
  label,
  activeWsId,
  onPeek,
  sessions,
  mode,
  sidebarOpen,
  asideActivity,
  activeFailureSources,
}: {
  label: string;
  activeWsId: string | null;
  onPeek: Peek;
  sessions: Workspace[];
  mode: "lead" | "worker" | "project" | "chat";
  sidebarOpen: boolean;
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeFailureSources?: ReadonlySet<string>;
}) {
  const activeRows = buildPortraitRows(sessions, {
    activeWsId,
    mode,
    asideActivity,
    activeFailureSources,
    includeIdle: false,
  });
  if (!activeRows.length) return null;

  const collapsed = mode === "project";
  const portraits = collapsed
    ? activeRows.filter(
        ({ agent }, i) =>
          activeRows.findIndex(
            ({ agent: a }) => a.name === agent.name && a.avatar === agent.avatar,
          ) === i,
      )
    : activeRows;
  // Always show the latest 3 active/highest-severity portraits on the row.
  const visible = portraits.slice(0, 3);

  return (
    <span className="agent-stack" onClick={(e) => e.stopPropagation()}>
      <SidebarPopover
        label={`Agents in ${label}`}
        heading={label}
        sidebarOpen={sidebarOpen}
        hoverPreview
        triggerClass="ws-avatars activity-trigger"
        className="activity-popover"
        triggerContent={
          <>
            {visible.map(({ agent, ring }) => (
              <span key={agent.id} className={RING_CLASS[ring]}>
                <AgentAvatar agent={agent} size={18} inline />
              </span>
            ))}
            {portraits.length > visible.length && (
              <span className="activity-more">+{portraits.length - visible.length}</span>
            )}
          </>
        }
      >
        {(open) => open && <ActivityRows rows={activeRows} onPeek={onPeek} />}
      </SidebarPopover>
    </span>
  );
}

// Quiet desktop eye button for rows that currently have no avatar stack
// (idle & read sessions), exposing the exact same Peek popover on hover/click.
export function RowPeekButton({
  label,
  sessions,
  activeWsId,
  mode,
  sidebarOpen,
  asideActivity,
  activeFailureSources,
  onPeek,
}: {
  label: string;
  sessions: Workspace[];
  activeWsId: string | null;
  mode: "lead" | "worker" | "project" | "chat";
  sidebarOpen: boolean;
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeFailureSources?: ReadonlySet<string>;
  onPeek: Peek;
}) {
  return (
    <span className="row-peek-host" onClick={(e) => e.stopPropagation()}>
      <SidebarPopover
        label={`Peek ${label}`}
        heading={label}
        icon="eye"
        sidebarOpen={sidebarOpen}
        hoverPreview
        triggerClass="row-peek-trigger"
        className="activity-popover"
      >
        {(open) =>
          open && (
            <ActivityRows
              rows={buildPortraitRows(sessions, {
                activeWsId,
                mode,
                asideActivity,
                activeFailureSources,
                includeIdle: true,
              })}
              onPeek={onPeek}
            />
          )
        }
      </SidebarPopover>
    </span>
  );
}

// Controlled bottom Peek sheet used by mobile long-press on any sidebar row.
// Resolves session IDs against the live store so on-demand tail loads and status
// updates populate immediately while the sheet is open.
export function MobilePeekSheet({
  target,
  workspaces,
  activeWsId,
  asideActivity,
  activeFailureSources,
  sidebarOpen,
  onPeek,
  onClose,
}: {
  target: {
    label: string;
    sessionIds: string[];
    mode: "lead" | "worker" | "project" | "chat";
  } | null;
  workspaces: Workspace[];
  activeWsId: string | null;
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
  activeFailureSources?: ReadonlySet<string>;
  sidebarOpen: boolean;
  onPeek: Peek;
  onClose: () => void;
}) {
  const id = useId();
  const panel = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const syncManagedPopover = useManagedPopover(panel, trigger, {
    restoreFocusOnEscape: false,
    onDismiss: onClose,
  });

  useLayoutEffect(() => {
    const el = panel.current;
    if (!target) {
      syncManagedPopover(false);
      return;
    }
    if (el && typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {}
    }
    syncManagedPopover(true);
  }, [target, syncManagedPopover]);

  useEffect(() => {
    if (!sidebarOpen && target) onClose();
  }, [sidebarOpen, target, onClose]);

  if (!target) return null;
  const liveById = new Map(workspaces.map((w) => [w.id, w]));
  const liveSessions = target.sessionIds
    .map((wsId) => liveById.get(wsId))
    .filter((w): w is Workspace => !!w && w.archivedAt == null);
  const rows = buildPortraitRows(liveSessions, {
    activeWsId,
    mode: target.mode,
    asideActivity,
    activeFailureSources,
    includeIdle: true,
  });

  return createPortal(
    <section
      id={id}
      ref={panel}
      className="activity-popover mobile-peek-sheet"
      aria-label={`Peek ${target.label}`}
      popover="manual"
      data-popover-surface=""
      onClick={(e) => e.stopPropagation()}
      onToggle={(event) => {
        if (event.newState === "closed") {
          syncManagedPopover(false);
          onClose();
        }
      }}
    >
      <header>
        <h2>{target.label}</h2>
        <button
          type="button"
          aria-label={`Close peek ${target.label.toLowerCase()}`}
          title="Close"
          onClick={() => {
            panel.current?.hidePopover?.();
            onClose();
          }}
        >
          <Icon name="close" />
        </button>
      </header>
      <ActivityRows rows={rows} onPeek={onPeek} onClose={onClose} />
    </section>,
    document.body,
  );
}
