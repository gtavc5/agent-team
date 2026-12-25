import type { Message } from "../domain/client";
import { MAX_PEER_RELAY_HOPS } from "../../../shared/room-targets";
import { useT } from "../ui/i18n/chat";
import { isZh } from "../ui/i18n/locale";
import type { AgentInfo } from "../domain/client";
import { formatRunTime, formatTokens, formatTokensPerSecond } from "../ui/format";
import { ContextRing, contextPercent } from "../ui/ContextRing";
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
      {modelLabel && (
        <span className="message-model" title={modelLabel}>
          {modelLabel}
        </span>
      )}
      {effort && (
        <span className="message-effort" title={tr("effortTitle", { effort })}>
          {isZh() ? tr("effortChip", { effort }) : modelLabel ? `· ${effort}` : effort}
        </span>
      )}
    </>
  );
}

// Timestamp, fast mode, context occupancy, discussion and output throughput line
// under an agent message header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({
  msg: { fast, context: ctx, outputSpeed, discussion },
  time,
  timeTitle,
  starting,
  streaming,
  onOpenContext,
}: {
  onOpenContext?: () => void;
  msg: Pick<Message, "fast" | "context" | "outputSpeed" | "discussion">;
  time?: string;
  timeTitle?: string;
  starting?: boolean;
  streaming?: boolean;
}) {
  const tr = useT();
  const hasTime = Boolean(starting || time);
  const pct = contextPercent(ctx);
  const hasCtx = ctx === null || (ctx != null && pct != null);
  const speed = outputSpeed && outputSpeed.tps > 0 ? outputSpeed : null;
  if (!hasTime && !fast && !hasCtx && !speed && !discussion) return null;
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
      {hasTime && (
        <>
          <span
            className={`message-time${starting || streaming ? " message-live-time" : ""}`}
            title={timeTitle}
            role={starting ? "status" : undefined}
          >
            {starting ? tr("starting") : time}
          </span>
          {(starting || streaming) && <span className="streaming-dot" aria-hidden="true" />}
        </>
      )}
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
