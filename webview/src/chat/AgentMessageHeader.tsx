import type { Message } from "../domain/client";
import { MAX_PEER_RELAY_HOPS } from "../../../shared/room-targets";
import { useT } from "../ui/i18n/chat";
import type { AgentInfo } from "../domain/client";
import { formatRunTime, formatTokens, formatTokensPerSecond } from "../ui/format";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { agentNameColor } from "../workspace/agents";

export function ReplyAvatar({ agent }: { agent?: AgentInfo }) {
  return agent ? <AgentAvatar agent={agent} size={40} /> : <div className="avatar-user">?</div>;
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
  const tr = useT();
  const modelLabel = agent && shortModel(model ?? agent.model);
  return (
    <>
      {(agent || starting) && (
        <span
          className="message-author"
          title={agent?.name}
          style={agent ? { color: agentNameColor(agent.color) } : undefined}
        >
          {agent?.name ?? tr("startingAgentFallback")}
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
        {starting ? tr("starting") : time}
      </span>
      {(starting || streaming) && <span className="streaming-dot" aria-hidden="true" />}
    </>
  );
}

// Effort, fast mode, context occupancy, and output throughput line under an
// agent message header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({
  msg: { effort, fast, context: ctx, outputSpeed, discussion },
  onOpenContext,
}: {
  onOpenContext?: () => void;
  msg: Pick<Message, "effort" | "fast" | "context" | "outputSpeed" | "discussion">;
}) {
  const tr = useT();
  const speed = outputSpeed && outputSpeed.tps > 0 ? outputSpeed : null;
  if (!effort && !fast && ctx === undefined && !speed && !discussion) return null;
  const pct = contextPercent(ctx);
  const tone = pct == null ? "" : pct >= 90 ? " ctx-high" : pct >= 70 ? " ctx-warn" : "";
  const Chip = onOpenContext ? "button" : "span";
  const speedTps = speed ? formatTokensPerSecond(speed.tps) : null;
  const speedTitle =
    speed && speedTps
      ? tr(speed.ttftMs !== undefined ? "outputSpeedTitleWithTtft" : "outputSpeedTitle", {
          tps: speedTps,
          tokens: speed.outputTokens.toLocaleString(),
          duration: formatRunTime(speed.decodeMs),
          ...(speed.ttftMs !== undefined ? { ttft: formatRunTime(speed.ttftMs) } : {}),
          basis: tr(speed.basis === "decode" ? "outputSpeedBasisDecode" : "outputSpeedBasisModel"),
        })
      : undefined;
  return (
    <div className="message-status">
      {discussion && (
        <span className="status-chip">
          {discussion.kind === "review"
            ? tr("crossReviewLabel", { round: discussion.round, rounds: discussion.rounds })
            : discussion.kind === "synthesis"
              ? tr("finalSynthesis")
              : tr("peerRelay", {
                  name: discussion.from,
                  hop: discussion.hop,
                  max: MAX_PEER_RELAY_HOPS,
                })}
        </span>
      )}
      {discussion?.kind === "relay" && discussion.limitReached && (
        <span className="status-chip">{tr("peerRelayLimit")}</span>
      )}
      {effort && (
        <span className="status-chip" title={tr("reasoningEffort")}>
          {tr("effortChip", { effort })}
        </span>
      )}
      {fast && (
        <span className="status-chip fast-chip" title={tr("fastMode")}>
          {tr("fastChip")}
        </span>
      )}
      {ctx === null && <span className="status-chip ctx-chip">{tr("contextUnknown")}</span>}
      {ctx && pct != null && (
        <Chip
          className={`status-chip ctx-chip${tone}`}
          title={tr(ctx.estimated ? "contextEstimate" : "context", {
            tokens: ctx.tokens.toLocaleString(),
            window: ctx.window.toLocaleString(),
          })}
          {...(onOpenContext && {
            type: "button" as const,
            onClick: onOpenContext,
            "aria-label": tr("openContext", {
              pct,
              window: formatTokens(ctx.window),
            }),
          })}
        >
          <ContextRing percent={pct} />
          <span>
            <strong>{pct}%</strong> / {formatTokens(ctx.window)}
          </span>
        </Chip>
      )}
      {speed && speedTps && (
        <span className="status-chip speed-chip" title={speedTitle}>
          {tr("outputSpeedChip", { tps: speedTps })}
        </span>
      )}
    </div>
  );
}
