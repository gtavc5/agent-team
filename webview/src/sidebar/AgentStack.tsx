import { useLayoutEffect, useState } from "react";
import { useServerSelector } from "../state/serverContext";
import { visibleAsideReplies } from "../viewport/jumpLatest";
import { clipAsidePreview, type AgentInfo, type Workspace } from "../domain/client";
import { agentState, isAgentWorking } from "../workspace/agents";
import { AgentAvatar } from "../workspace/avatar";
import { sameLogicalModel, shortModel } from "../workspace/models";
import { SidebarPopover } from "./SidebarPopover";

export interface ActiveAdvisor {
  agent: AgentInfo;
  asideId: string;
}

interface Portrait {
  sessionId: string;
  agent: AgentInfo;
  working: boolean;
  details: { text: string; advisor?: ActiveAdvisor }[];
}

function activity(agent: AgentInfo) {
  return (
    agent.retryLabel ||
    (agent.networkWaiting && "Waiting for network") ||
    agent.backgroundTasks?.find((task) => task.description)?.description ||
    agent.goal ||
    (agent.activity?.toLowerCase() !== "working" && agent.activity)
  );
}

export type Peek = (id: string, aside?: { id: string; agentId: string }) => void;

function ActivityRows({ rows, onPeek }: { rows: Portrait[]; onPeek: Peek }) {
  // Snapshot visibility on opening so scrolling doesn't move targets under the pointer.
  const [visible, setVisible] = useState(new Set<string>());
  useLayoutEffect(() => {
    setVisible(visibleAsideReplies());
  }, []);
  const asides = useServerSelector((s) => s.asides);
  const epoch = useServerSelector((s) => s.connectionEpoch);
  const seen = new Set<string>();
  return rows.map(({ sessionId, agent, working, details }) => (
    <div key={sessionId + "/" + agent.id} className="activity-agent">
      {details.map(({ text, advisor }, i) => {
        const aside = advisor && asides.find((a) => a.id === advisor.asideId);
        const turn =
          aside?.messagesEpoch === epoch
            ? aside.messages.find(
                (m) => m.agentId === advisor?.agent.id && m.status === "streaming",
              )
            : undefined;
        const inView = turn && visible.has(turn.id);
        // A summary may still describe a completed turn. Use only the live prompt or its anchor.
        const prompt =
          turn?.replyTo && aside?.messages.find((m) => m.id === turn.replyTo && m.kind === "user");
        const topic = !inView && ((prompt && prompt.content) || aside?.aside?.anchor.content);
        const preview = topic && clipAsidePreview(topic, 120);
        const key = aside && preview ? aside.id + "/" + preview : undefined;
        const showTopic = key && !seen.has(key);
        if (key) seen.add(key);
        return (
          <button
            type="button"
            key={advisor?.asideId ?? i}
            onClick={(e) => {
              e.currentTarget.closest("section")?.hidePopover();
              onPeek(sessionId, advisor && { id: advisor.asideId, agentId: advisor.agent.id });
            }}
          >
            {i === 0 && <AgentAvatar agent={agent} size={24} inline />}
            <span>
              {i === 0 ? (
                <strong>{agent.name}</strong>
              ) : (
                <span className="sr-only">{agent.name}</span>
              )}
              <small>
                {advisor ? "Aside · " : ""}
                {inView && advisor ? shortModel(advisor.agent.model) : text}
              </small>
              {showTopic && preview && <span className="activity-topic">{preview}</span>}
            </span>
            {working && i === 0 && (
              <span className="task-status running" aria-label="Working" role="img" />
            )}
          </button>
        );
      })}
    </div>
  ));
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
  const rows: Portrait[] = [];
  const collapsed = mode === "project";
  // A shared portrait may have multiple destinations. Only merge activities within a session.
  function add(
    sessionId: string,
    agent: AgentInfo,
    working: boolean,
    text: string,
    advisor?: ActiveAdvisor,
  ) {
    const detail = { text, advisor };
    const existing =
      (collapsed || advisor) &&
      rows.find(
        ({ agent: member, sessionId: owner }) =>
          owner === sessionId &&
          member.name === agent.name &&
          member.avatar === agent.avatar &&
          (collapsed || sameLogicalModel(member.model, agent.model)),
      );
    if (existing) {
      if (advisor && !existing.working && agentState(existing.agent) === "idle") {
        existing.details = [];
      }
      existing.working ||= working;
      existing.details.push(detail);
    } else rows.push({ sessionId, agent, working, details: [detail] });
  }
  for (const ws of sessions) {
    const lead =
      ws.projectLink?.role === "lead" && (ws.agents.find((a) => a.isDefault) ?? ws.agents[0]);
    const agents = lead ? [lead, ...ws.agents.filter((a) => a !== lead)] : ws.agents;
    for (const agent of agents) {
      const working = isAgentWorking(agent);
      if (!working && mode !== "chat" && !(mode === "lead" && agent === lead)) continue;
      const role = agent === lead ? "Lead" : lead ? "Lead session" : ws.name;
      const state = working
        ? activity(agent)
        : agentState(agent) === "waiting"
          ? "Waiting"
          : "Idle";
      const context = collapsed ? role : agent === lead ? "Lead" : "";
      const supplemental =
        ws.id === activeWsId && ws.agents.length === 1 && state === agent.activity ? null : state;
      const detail = [context, supplemental].filter(Boolean).join(" · ");
      add(ws.id, agent, working, detail || shortModel(agent.model));
    }
  }
  for (const ws of sessions) {
    for (const advisor of asideActivity?.get(ws.id) ?? []) {
      const status = activity(advisor.agent);
      const context = collapsed ? [ws.name, status].filter(Boolean).join(" · ") : status;
      add(ws.id, advisor.agent, true, context || shortModel(advisor.agent.model), advisor);
    }
  }
  if (!rows.length) return null;
  const portraits = collapsed
    ? rows.filter(
        ({ agent }, i) =>
          rows.findIndex(({ agent: a }) => a.name === agent.name && a.avatar === agent.avatar) ===
          i,
      )
    : rows;
  // Keep the full roster in chat order in the popover. Prioritize working
  // agents only when a chat would otherwise hide them behind the count.
  const limit = 3;
  const ranked =
    mode === "chat" && portraits.length > limit
      ? [...portraits].sort((a, b) => Number(b.working) - Number(a.working))
      : portraits;
  const visible = collapsed || mode === "chat" ? ranked.slice(0, limit) : ranked;
  return (
    <span className="agent-stack" onClick={(e) => e.stopPropagation()}>
      <SidebarPopover
        label={`Agents in ${label}`}
        sidebarOpen={sidebarOpen}
        hoverPreview
        triggerClass="ws-avatars activity-trigger"
        className="activity-popover"
        triggerContent={
          <>
            {visible.map(({ agent, working }) => (
              <span key={agent.id} className={working ? "working" : undefined}>
                <AgentAvatar agent={agent} size={18} inline />
              </span>
            ))}
            {portraits.length > visible.length && (
              <span className="activity-more">+{portraits.length - visible.length}</span>
            )}
          </>
        }
      >
        {(open) => open && <ActivityRows rows={rows} onPeek={onPeek} />}
      </SidebarPopover>
    </span>
  );
}
