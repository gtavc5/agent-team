import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  summarizeLastExchange,
  summarizeSessionPreview,
  summarizeTurnProgress,
} from "../../../shared/peek-summary";
import type { AgentTurnProgress } from "../../../shared/workspace-types";
import {
  clipAsidePreview,
  originLabel,
  type AgentInfo,
  type Message,
  type Workspace,
} from "../domain/client";
import { useConnectionStatus, useServerClient, useServerSelector } from "../state/serverContext";
import { SessionReviews } from "../panels/SessionReviews";
import { visibleAsideReplies } from "../viewport/jumpLatest";
import { PeekRow, usesSessionPreview, type RowDetail, type ActivityRowsProps } from "./PeekRow";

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
    promptId: prompt?.id,
    replyId: reply?.id,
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

function stateBadge(detail: RowDetail) {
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
      return null;
  }
}

const PEEK_TAIL_LOAD_BUDGET = 8;

function needsPeekTailLoad(detail: RowDetail, epoch: number): boolean {
  const { session, advisor, working, waiting } = detail;
  if (advisor || session.hasNewer) return false;
  // A reconnected client needs the live message to apply subsequent stream deltas.
  const missingPreview = usesSessionPreview(detail) && session.lastExchange === undefined;
  if (!working && !waiting && !missingPreview) return false;
  return !session.messagesLoaded || session.messagesEpoch !== epoch;
}

export default function ActivityRows({ rows, onPeek, onClose, searchHitIds }: ActivityRowsProps) {
  const deferLoad = !!searchHitIds;
  // Snapshot visibility on opening so scrolling doesn't move targets under the pointer.
  const [visible, setVisible] = useState(new Set<string>());
  useLayoutEffect(() => {
    setVisible(visibleAsideReplies());
  }, []);
  const client = useServerClient();
  const { connected, connectionEpoch: epoch } = useConnectionStatus();
  const asides = useServerSelector((s) => s.asides);
  const seen = new Set<string>();
  // A disconnected socket can lose a pending request. Bound requests per
  // open popover and connection so the new socket can recover that live tail.
  const requestedIds = useRef(new Set<string>());
  useEffect(() => {
    requestedIds.current.clear();
  }, [epoch]);

  const eligible = new Set<string>();
  for (const row of rows) {
    for (const detail of row.details) {
      if (needsPeekTailLoad(detail, epoch)) eligible.add(detail.session.id);
    }
  }
  const requestKey = [...eligible].join(",");
  useEffect(() => {
    if (!connected || !requestKey) return;
    function load() {
      for (const id of requestKey.split(",")) {
        if (requestedIds.current.size >= PEEK_TAIL_LOAD_BUDGET || requestedIds.current.has(id))
          continue;
        requestedIds.current.add(id);
        client.loadMessages(id);
      }
    }
    // Moving through search results should not load history for every passing row.
    if (!deferLoad) return load();
    const timer = window.setTimeout(load, 160);
    return () => window.clearTimeout(timer);
  }, [client, connected, epoch, requestKey, deferLoad]);

  return (
    <>
      {rows.map(({ sessionId, agent: portraitAgent, details }, index) => (
        <div key={sessionId + "/" + portraitAgent.id} className="activity-agent">
          {details.map((detail, i) => {
            const { session, agent, ring, working, waiting, missedLabel, advisor } = detail;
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

            const badge = waiting && ring === "subagent" && !advisor ? null : stateBadge(detail);
            const common = {
              status:
                ring === "working" && i === 0 ? (
                  <span className="task-status running" aria-label="Working" role="img" />
                ) : (
                  badge && <span className={badge.className}>{badge.label}</span>
                ),
              first: i === 0,
              onPeek,
              onClose,
              searchHitIds,
              children: (
                <ProgressLine
                  agent={targetAgent}
                  working={working}
                  waiting={waiting}
                  missedLabel={missedLabel}
                  progress={progress}
                />
              ),
            };
            const tail = hasCurrentTailMessages(targetSession, epoch);
            if (!advisor && !working && !waiting) {
              const data =
                usesSessionPreview(detail) && session.lastExchange === undefined && tail
                  ? {
                      ...detail,
                      session: { ...session, ...summarizeSessionPreview(session.messages) },
                    }
                  : detail;
              return <PeekRow key={i} detail={data} {...common} />;
            }
            const input = progress?.previewPrompt;
            const exchange = tail
              ? peekExchange(targetSession!, targetAgent.id)
              : input && {
                  promptId: input.id,
                  prompt: progress?.preview,
                  sender: input.from ? originLabel(input.from) : "You",
                  replyId: undefined,
                  reply: undefined,
                };
            const anchor = !exchange?.prompt ? aside?.aside?.anchor : undefined;
            const prompt =
              exchange?.promptId && searchHitIds?.has(exchange.promptId)
                ? undefined
                : exchange?.prompt || anchor?.content;
            const promptPreview = prompt && clipAsidePreview(prompt, 100);
            let replyPreviewText = exchange ? exchange.reply : progress?.preview;
            // Match by message identity. Identical text may belong to a different turn.
            if (exchange?.replyId && searchHitIds?.has(exchange.replyId))
              replyPreviewText = undefined;
            if (advisor && replyPreviewText) {
              const clipped = clipAsidePreview(replyPreviewText, 140);
              const key = advisor.asideId + "/" + clipped;
              replyPreviewText = inView || seen.has(key) ? undefined : clipped;
              if (replyPreviewText) seen.add(key);
            }

            return (
              <PeekRow
                key={advisor?.asideId ?? i}
                detail={detail}
                {...common}
                sender={anchor?.author ?? exchange?.sender}
                promptPreview={promptPreview}
                replyPreviewText={replyPreviewText}
              />
            );
          })}
          {!searchHitIds && rows.findIndex((row) => row.sessionId === sessionId) === index && (
            <SessionReviews session={details[0].session} />
          )}
        </div>
      ))}
    </>
  );
}
