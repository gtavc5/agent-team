import type { AgentInfo } from "../domain/client";
import { formatTokens } from "../ui/format";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { agentNameColor } from "../workspace/agents";

export function ReplyAvatar({ agent }: { agent?: AgentInfo }) {
  return agent ? <AgentAvatar agent={agent} size={32} /> : <div className="avatar-user">?</div>;
}

export function AgentHeading({
  agent,
  model,
  time,
  timeTitle,
  streaming,
  starting,
}: {
  agent?: AgentInfo;
  model?: string;
  time?: string;
  timeTitle?: string;
  streaming?: boolean;
  starting?: boolean;
}) {
  const modelLabel = agent && shortModel(model ?? agent.model);
  return (
    <>
      {(agent || starting) && (
        <span
          className="message-author"
          title={agent?.name}
          style={agent ? { color: agentNameColor(agent.color) } : undefined}
        >
          {agent?.name ?? "Agent"}
        </span>
      )}
      {modelLabel !== undefined && (
        <span className="message-model" title={modelLabel}>
          {modelLabel}
        </span>
      )}
      <span
        className={`message-time${starting || streaming ? " message-live-time" : ""}`}
        title={timeTitle}
        role={starting ? "status" : undefined}
      >
        {starting ? "Starting…" : time}
      </span>
      {(starting || streaming) && <span className="streaming-dot" aria-hidden="true" />}
    </>
  );
}

// Effort, fast mode and context occupancy line under an agent message
// header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({
  msg: { effort, fast, context: ctx },
}: {
  msg: Pick<AgentInfo, "effort" | "fast" | "context">;
}) {
  if (!effort && !fast && ctx === undefined) return null;
  const pct =
    ctx && ctx.window > 0 ? Math.min(100, Math.round((ctx.tokens / ctx.window) * 100)) : null;
  const tone = pct == null ? "" : pct >= 90 ? " ctx-high" : pct >= 70 ? " ctx-warn" : "";
  return (
    <div className="message-status">
      {effort && (
        <span className="status-chip" title="Reasoning effort">
          effort {effort}
        </span>
      )}
      {fast && (
        <span className="status-chip fast-chip" title="Fast mode">
          ⚡ fast
        </span>
      )}
      {ctx === null && <span className="status-chip ctx-chip">ctx unknown</span>}
      {ctx && pct != null && (
        <span
          className={`status-chip ctx-chip${tone}`}
          title={`Context${ctx.estimated ? " estimate" : ""}: ${ctx.tokens.toLocaleString()} / ${ctx.window.toLocaleString()} tokens`}
        >
          <span className="ctx-bar">
            <span className="ctx-bar-fill" style={{ width: `${pct}%` }} />
          </span>
          ctx {formatTokens(ctx.tokens)} / {formatTokens(ctx.window)} ({pct}%)
        </span>
      )}
    </div>
  );
}
