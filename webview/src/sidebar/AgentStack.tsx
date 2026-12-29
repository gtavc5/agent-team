import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { summarizeLastPreview, summarizeTurnProgress } from "../../../shared/peek-summary";
import type { AgentTurnProgress } from "../../../shared/workspace-types";
import { clipAsidePreview, type AgentInfo, type Workspace } from "../domain/client";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { visibleAsideReplies } from "../viewport/jumpLatest";
import { useWorkspaceT } from "../ui/i18n/workspace";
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

export interface ActiveAdvisor {
  agent: AgentInfo;
  asideId: string;
}

interface RowDetail {
  session: Workspace;
  agent: AgentInfo;
  working: boolean;
  waiting: boolean;
  unreadCount: number;
  failed: boolean;
  // Non-redundant session/role label shown only when multiple sessions are aggregated.
  context?: string;
  advisor?: ActiveAdvisor;
}

interface Portrait {
  sessionId: string;
  agent: AgentInfo;
  working: boolean;
  unread: boolean;
  failed: boolean;
  details: RowDetail[];
}

export type Peek = (id: string, aside?: { id: string; agentId: string }) => void;

function liveStatusText(
  agent: AgentInfo,
  tr: ReturnType<typeof useWorkspaceT>,
): string | undefined {
  if (agent.retryLabel) return agent.retryLabel;
  if (agent.networkWaiting) return tr("stackWaitingNetwork");
  if (agent.compacting) return tr("stackCompacting");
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
  progress,
}: {
  agent: AgentInfo;
  working: boolean;
  waiting: boolean;
  progress: AgentTurnProgress | undefined;
}) {
  const tr = useWorkspaceT();
  const override = liveStatusText(agent, tr);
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
          ? tr("stackSubagentOneLabel", { label: progress.subagentLabel })
          : tr("stackSubagentOne")
        : progress?.subagentLabel
          ? tr("stackSubagentManyLabel", { count: subCount, label: progress.subagentLabel })
          : tr("stackSubagentMany", { count: subCount });
    const bgText =
      bgCount === 1
        ? progress?.backgroundLabel
          ? tr("stackBgOneLabel", { label: progress.backgroundLabel })
          : tr("stackBgOne")
        : progress?.backgroundLabel
          ? tr("stackBgManyLabel", { count: bgCount, label: progress.backgroundLabel })
          : tr("stackBgMany", { count: bgCount });
    return (
      <span className="activity-progress">
        {toolCount > 0 && (
          <span className="activity-pill tnum">
            {tr(toolCount === 1 ? "stackToolOne" : "stackToolMany", { count: toolCount })}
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
            <span className="activity-phase">{tr("stackReplying")}</span>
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
        ? tr("stackReplying")
        : progress?.phase === "thinking"
          ? tr("stackThinking")
          : tr("stackWorkingEllipsis");
    return (
      <span className="activity-progress">
        <span className="activity-phase">{phaseText}</span>
      </span>
    );
  }

  if (waiting) return null;
  return null;
}

const PEEK_TAIL_LOAD_BUDGET = 8;

function needsPeekTailLoad(
  session: Workspace,
  agent: AgentInfo,
  working: boolean,
  unreadCount: number,
  epoch: number,
  advisor?: ActiveAdvisor,
): boolean {
  if (advisor || session.hasNewer) return false;
  if (!working && unreadCount <= 0) return false;
  if (session.messagesLoaded && session.messagesEpoch === epoch) return false;
  return !session.lastPreview || (working && !agent.turnProgress);
}

function ActivityRows({ rows, onPeek }: { rows: Portrait[]; onPeek: Peek }) {
  const tr = useWorkspaceT();
  // Snapshot visibility on opening so scrolling doesn't move targets under the pointer.
  const [visible, setVisible] = useState(new Set<string>());
  useLayoutEffect(() => {
    setVisible(visibleAsideReplies());
  }, []);
  const client = useServerClient();
  const { connected, connectionEpoch: epoch } = useConnectionStatus();
  const asides = useServerSelector((s) => s.asides);
  const seen = new Set<string>();
  // Bound tail fetches to at most PEEK_TAIL_LOAD_BUDGET unique sessions per popover opening.
  const requestedIds = useRef(new Set<string>());

  const eligibleIds: string[] = [];
  const eligibleSet = new Set<string>();
  for (const row of rows) {
    for (const detail of row.details) {
      if (
        !eligibleSet.has(detail.session.id) &&
        needsPeekTailLoad(
          detail.session,
          detail.agent,
          detail.working,
          detail.unreadCount,
          epoch,
          detail.advisor,
        )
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

  return rows.map(({ sessionId, agent: portraitAgent, working: portraitWorking, details }) => (
    <div key={sessionId + "/" + portraitAgent.id} className="activity-agent">
      {details.map(
        ({ session, agent, working, waiting, unreadCount, failed, context, advisor }, i) => {
          const aside = advisor && asides.find((a) => a.id === advisor.asideId);
          const turn =
            aside?.messagesEpoch === epoch
              ? aside.messages.find(
                  (m) => m.agentId === advisor?.agent.id && m.status === "streaming",
                )
              : undefined;
          const inView = turn && visible.has(turn.id);
          const progress = resolveTurnProgress(
            advisor ? aside : session,
            advisor ? advisor.agent : agent,
            working,
            waiting,
            epoch,
          );

          const freshLocalPreview = hasCurrentTailMessages(session, epoch)
            ? summarizeLastPreview(
                session.messages,
                session.agents.length > 1 ? agent.id : undefined,
              )
            : undefined;
          let preview: string | undefined;
          if (advisor) {
            // A summary may still describe a completed turn. Use only the live reply, prompt, or anchor.
            const prompt =
              turn?.replyTo &&
              aside?.messages.find((m) => m.id === turn.replyTo && m.kind === "user");
            const rawTopic =
              !inView &&
              (progress?.preview || (prompt && prompt.content) || aside?.aside?.anchor.content);
            const clipped = rawTopic ? clipAsidePreview(rawTopic, 120) : undefined;
            const key = aside && clipped ? aside.id + "/" + clipped : undefined;
            if (key && !seen.has(key)) {
              seen.add(key);
              preview = clipped;
            }
          } else if (working) {
            preview = progress?.preview || freshLocalPreview || session.lastPreview;
          } else {
            preview = freshLocalPreview || session.lastPreview;
          }

          const isUnread = !working && !advisor && unreadCount > 0;
          const loadingPreview = connected && !preview && pendingLoadIds.has(session.id);
          const showFallbackModel = !working && !waiting && !preview && !advisor && !loadingPreview;
          const stateTag = working
            ? null
            : isUnread
              ? failed
                ? tr("stackFailed")
                : unreadCount > 1
                  ? tr("stackNewCount", { count: unreadCount })
                  : tr("stackUnread")
              : waiting
                ? tr("stackWaiting")
                : tr("stackIdle");
          const stateClass = isUnread
            ? failed
              ? "activity-state is-failed"
              : "activity-state is-unread"
            : "activity-state";

          return (
            <button
              type="button"
              key={advisor?.asideId ?? i}
              className={isUnread ? (failed ? "is-unread is-failed" : "is-unread") : undefined}
              onClick={(e) => {
                e.currentTarget.closest("section")?.hidePopover();
                onPeek(sessionId, advisor && { id: advisor.asideId, agentId: advisor.agent.id });
              }}
            >
              {i === 0 && <AgentAvatar agent={portraitAgent} size={30} inline />}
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
                        <span className="activity-badge">{tr("stackAsideBadge")}</span>
                      </>
                    )}
                    {context && (
                      <>
                        {" "}
                        <span className="activity-context clip">{context}</span>
                      </>
                    )}
                  </span>
                  {portraitWorking && i === 0 ? (
                    <span
                      className="task-status running"
                      aria-label={tr("stackWorking")}
                      role="img"
                    />
                  ) : (
                    stateTag && (
                      <>
                        {" "}
                        <span className={stateClass}>{stateTag}</span>
                      </>
                    )
                  )}
                </span>{" "}
                <ProgressLine
                  agent={advisor ? advisor.agent : agent}
                  working={working}
                  waiting={waiting}
                  progress={progress}
                />
                {preview && (
                  <>
                    {" "}
                    <span className={isUnread ? "activity-topic is-unread" : "activity-topic"}>
                      {preview}
                    </span>
                  </>
                )}
                {loadingPreview && !working && (
                  <>
                    {" "}
                    <span className="activity-phase">{tr("stackLoading")}</span>
                  </>
                )}
                {showFallbackModel && (
                  <>
                    {" "}
                    <span className="activity-model">{shortModel(agent.model)}</span>
                  </>
                )}
              </span>
            </button>
          );
        },
      )}
    </div>
  ));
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

export function AgentStack({
  label,
  activeWsId,
  onPeek,
  sessions,
  mode,
  sidebarOpen,
  asideActivity,
}: {
  label: string;
  activeWsId: string | null;
  onPeek: Peek;
  sessions: Workspace[];
  mode: "lead" | "worker" | "project" | "chat";
  sidebarOpen: boolean;
  asideActivity?: ReadonlyMap<string, ActiveAdvisor[]>;
}) {
  const tr = useWorkspaceT();
  const rows: Portrait[] = [];
  const collapsed = mode === "project";
  // A shared portrait may have multiple destinations. Only merge activities within a session.
  function add(sessionId: string, agent: AgentInfo, detail: RowDetail) {
    const isUnread = !detail.working && !detail.advisor && detail.unreadCount > 0;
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
      if (detail.advisor && !existing.working && agentState(existing.agent) === "idle") {
        existing.details = [];
      }
      existing.working ||= detail.working;
      existing.unread ||= isUnread;
      existing.failed ||= isUnread && detail.failed;
      existing.details.push(detail);
    } else {
      rows.push({
        sessionId,
        agent,
        working: detail.working,
        unread: isUnread,
        failed: isUnread && detail.failed,
        details: [detail],
      });
    }
  }

  for (const ws of sessions) {
    const lead =
      ws.projectLink?.role === "lead" && (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
    const agents = lead ? [lead, ...ws.agents.filter((a) => a !== lead)] : ws.agents;
    const unreadCount = ws.id === activeWsId ? 0 : (ws.unread ?? 0);
    const failed = ws.lastResult === "failed";
    const defaultAgent = lead || (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
    const responder = unreadCount > 0 ? lastResponder(ws, defaultAgent) : undefined;
    for (const agent of agents) {
      const working = isAgentWorking(agent);
      const waiting = !working && agentState(agent) === "waiting";
      const showForUnread = unreadCount > 0 && agent === responder;
      if (!working && mode !== "chat" && !(mode === "lead" && agent === lead) && !showForUnread)
        continue;
      // Avoid repeating "Lead" next to an agent already named "Lead", or repeating
      // the session title already shown in the popover header.
      const context = collapsed
        ? agent === lead
          ? agent.name.toLowerCase() === "lead"
            ? undefined
            : tr("stackLead")
          : lead
            ? tr("stackLeadSession")
            : ws.name
        : undefined;
      add(ws.id, agent, {
        session: ws,
        agent,
        working,
        waiting,
        unreadCount: showForUnread ? unreadCount : 0,
        failed: showForUnread && failed,
        context,
      });
    }
  }

  for (const ws of sessions) {
    for (const advisor of asideActivity?.get(ws.id) ?? []) {
      const context = collapsed ? ws.name : undefined;
      add(ws.id, advisor.agent, {
        session: ws,
        agent: advisor.agent,
        working: true,
        waiting: false,
        unreadCount: 0,
        failed: false,
        context,
        advisor,
      });
    }
  }

  if (!rows.length) return null;
  const rank = (p: Portrait) => (p.working ? 2 : p.unread ? 1 : 0);
  const orderedRows = collapsed ? [...rows].sort((a, b) => rank(b) - rank(a)) : rows;
  const portraits = collapsed
    ? orderedRows.filter(
        ({ agent }, i) =>
          orderedRows.findIndex(
            ({ agent: a }) => a.name === agent.name && a.avatar === agent.avatar,
          ) === i,
      )
    : orderedRows;
  // Keep the full roster in chat order in the popover. Prioritize working/unread
  // agents only when a chat would otherwise hide them behind the count.
  const limit = 3;
  const ranked =
    mode === "chat" && portraits.length > limit
      ? [...portraits].sort((a, b) => rank(b) - rank(a))
      : portraits;
  const visible = collapsed || mode === "chat" ? ranked.slice(0, limit) : ranked;

  return (
    <span className="agent-stack" onClick={(e) => e.stopPropagation()}>
      <SidebarPopover
        label={tr("agentsInLabel", { label })}
        heading={label}
        sidebarOpen={sidebarOpen}
        hoverPreview
        triggerClass="ws-avatars activity-trigger"
        className="activity-popover"
        triggerContent={
          <>
            {visible.map(({ agent, working, unread, failed }) => (
              <span
                key={agent.id}
                className={
                  working ? "working" : unread ? (failed ? "unread failed" : "unread") : undefined
                }
              >
                <AgentAvatar agent={agent} size={22} inline />
              </span>
            ))}
            {portraits.length > visible.length && (
              <span className="activity-more">+{portraits.length - visible.length}</span>
            )}
          </>
        }
      >
        {(open) => open && <ActivityRows rows={orderedRows} onPeek={onPeek} />}
      </SidebarPopover>
    </span>
  );
}
