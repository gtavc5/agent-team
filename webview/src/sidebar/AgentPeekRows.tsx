import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { summarizeLastExchange, summarizeTurnProgress } from "../../../shared/peek-summary";
import type { AgentTurnProgress } from "../../../shared/workspace-types";
import {
  clipAsidePreview,
  originLabel,
  type AgentInfo,
  type Message,
  type Workspace,
} from "../domain/client";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { visibleAsideReplies } from "../viewport/jumpLatest";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";

export type PortraitRing = "error" | "warn" | "working" | "subagent" | "unread" | "idle";

export interface ActiveAdvisor {
  agent: AgentInfo;
  asideId: string;
  status?: "working" | "retrying" | "failed" | "unread" | "queued";
  activityAt?: number;
}

export interface RowDetail {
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

export interface Portrait {
  sessionId: string;
  agent: AgentInfo;
  ring: PortraitRing;
  working: boolean;
  activityAt: number;
  details: RowDetail[];
}

export type Peek = (id: string, aside?: { id: string; agentId: string }) => void;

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

// Keep the prompt row (and its sender) paired with this agent. A room's
// newest prompt may belong to someone else, or still be queued behind this turn.
function peekExchange({ messages, agents }: Workspace, agentId: string) {
  let prompt: Message | undefined;
  let reply: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === "agent" && m.agentId === agentId) {
      if (reply) continue;
      if (prompt && m.status !== "streaming") break;
      reply = m;
      prompt = undefined;
    } else if (!prompt && m.kind === "user") {
      const recipient = m.to ?? m.queuedFor;
      const addressed = recipient ? recipient === agentId : agents.length === 1;
      if (reply?.replyTo ? m.id === reply.replyTo : addressed) {
        prompt = m;
        if (reply) break;
      }
    }
  }
  const pair = prompt ? [prompt] : [];
  if (reply) pair.push(reply);
  return {
    ...summarizeLastExchange(pair),
    sender: prompt?.from ? originLabel(prompt.from) : "You",
  };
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

export interface ActivityRowsProps {
  rows: Portrait[];
  onPeek: Peek;
  onClose?: () => void;
}

export default function ActivityRows({ rows, onPeek, onClose }: ActivityRowsProps) {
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
              ? peekExchange(targetSession!, targetAgent.id)
              : undefined;
            const anchor = !exchange?.prompt ? aside?.aside?.anchor : undefined;
            const prompt = exchange?.prompt || anchor?.content;
            const promptPreview = prompt && clipAsidePreview(prompt, 100);
            // Progress and lastPreview can both be the prompt itself before
            // the first reply. Only use these untyped hints for a cold tail.
            let replyPreviewText = exchange
              ? exchange.reply
              : progress?.preview ||
                (!advisor && session.agents.length === 1 ? session.lastPreview : undefined);
            if (advisor && replyPreviewText) {
              const clipped = clipAsidePreview(replyPreviewText, 140);
              const key = advisor.asideId + "/" + clipped;
              replyPreviewText = inView || seen.has(key) ? undefined : clipped;
              if (replyPreviewText) seen.add(key);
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
                      <span className="activity-prompt-label clip">
                        {anchor?.author ?? exchange?.sender}
                      </span>{" "}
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
