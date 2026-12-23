import type { AgentInfo } from "../domain/client";
import { ContextRing, contextPercent } from "../ui/ContextRing";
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
  effort,
  starting,
}: {
  agent?: AgentInfo;
  model?: string;
  effort?: string;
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
      {modelLabel && (
        <span className="message-model" title={modelLabel}>
          {modelLabel}
        </span>
      )}
      {effort && (
        <span className="message-effort" title={`Reasoning effort: ${effort}`}>
          {modelLabel ? `· ${effort}` : effort}
        </span>
      )}
    </>
  );
}

// Timestamp, fast mode and context occupancy line under an agent message
// header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({
  msg: { fast, context: ctx },
  time,
  timeTitle,
  starting,
  streaming,
  onOpenContext,
}: {
  onOpenContext?: () => void;
  msg: Pick<AgentInfo, "fast" | "context">;
  time?: string;
  timeTitle?: string;
  starting?: boolean;
  streaming?: boolean;
}) {
  const hasTime = Boolean(starting || time);
  const pct = contextPercent(ctx);
  const hasCtx = ctx === null || (ctx != null && pct != null);
  if (!hasTime && !fast && !hasCtx) return null;
  const Chip = onOpenContext ? "button" : "span";
  return (
    <div className="message-status">
      {hasTime && (
        <>
          <span
            className={`message-time${starting || streaming ? " message-live-time" : ""}`}
            title={timeTitle}
            role={starting ? "status" : undefined}
          >
            {starting ? "Starting…" : time}
          </span>
          {(starting || streaming) && <span className="streaming-dot" aria-hidden="true" />}
        </>
      )}
      {fast && (
        <span className="status-chip fast-chip" title="Fast mode">
          ⚡ fast
        </span>
      )}
      {ctx === null && <span className="status-chip ctx-chip">ctx unknown</span>}
      {ctx && pct != null && (
        <Chip
          className="status-chip ctx-chip"
          title={`Context${ctx.estimated ? " estimate" : ""}: ${ctx.tokens.toLocaleString()} / ${ctx.window.toLocaleString()} tokens`}
          {...(onOpenContext && {
            type: "button" as const,
            onClick: onOpenContext,
            "aria-label": `Open session context, ${pct}% / ${formatTokens(ctx.window)}`,
          })}
        >
          <ContextRing percent={pct} />
          <span>
            <strong>{pct}%</strong> / {formatTokens(ctx.window)}
          </span>
        </Chip>
      )}
    </div>
  );
}
