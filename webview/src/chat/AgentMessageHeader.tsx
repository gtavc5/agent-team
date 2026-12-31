import { useId, useRef, useState, type ReactNode } from "react";
import type { AgentInfo, Message } from "../domain/client";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { MAX_PEER_RELAY_HOPS } from "../../../shared/room-targets";
import { useT } from "../ui/i18n/chat";
import { isZh } from "../ui/i18n/locale";
import { formatRunTime, formatTokens, formatTokensPerSecond } from "../ui/format";
import { Icon } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
import { LazyOverlay } from "../workspace/LazyOverlay";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { agentNameColor } from "../workspace/agents";

const loadReplyContextBody = () =>
  import("./ReplyContextPopoverBody").then((module) => ({
    default: module.ReplyContextPopoverBody,
  }));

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

function ReplyContextPopover({
  usage,
  title,
  tone,
  chip,
  context,
  memory,
  onOpenContext,
}: Pick<Message, "context" | "memory"> & {
  usage: string;
  title: string;
  tone: string;
  chip: ReactNode;
  onOpenContext: () => void;
}) {
  const tr = useT();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const sync = useManagedPopover(panel, trigger, { restoreFocusOnEscape: true });
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`status-chip ctx-chip${tone}`}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        popoverTarget={id}
      >
        {chip}
      </button>
      <div
        id={id}
        ref={panel}
        className="reply-context-popover"
        popover="manual"
        data-popover-surface=""
        role="dialog"
        aria-label={tr("replyContext")}
        tabIndex={-1}
        onBeforeToggle={(e) => {
          const opening = e.newState === "open";
          sync(opening);
          setOpen(opening);
        }}
        onToggle={(e) => {
          if (e.newState === "open") e.currentTarget.focus({ preventScroll: true });
        }}
      >
        {open && (
          <LazyOverlay
            loader={loadReplyContextBody}
            properties={{
              usage,
              context,
              memory,
              onOpenMemory: () => {
                panel.current?.hidePopover();
                onOpenContext();
              },
            }}
            loading={<p role="status">{tr("loading")}</p>}
            error={(retry) => (
              <>
                <p role="alert">{tr("replyContextLoadFailed")}</p>
                <button type="button" className="btn-inline" onClick={retry}>
                  {tr("retry")}
                </button>
              </>
            )}
          />
        )}
      </div>
    </>
  );
}

// Timestamp, fast mode, context occupancy, discussion and output throughput line
// under an agent message header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({
  msg: { fast, context: ctx, memory, outputSpeed, discussion },
  time,
  timeTitle,
  starting,
  streaming,
  onOpenContext,
}: {
  onOpenContext?: () => void;
  msg: Pick<Message, "fast" | "context" | "memory" | "outputSpeed" | "discussion">;
  time?: string;
  timeTitle?: string;
  starting?: boolean;
  streaming?: boolean;
}) {
  const tr = useT();
  const hasTime = Boolean(starting || time);
  const pct = contextPercent(ctx);
  const showMemory = memory && (memory.active > 0 || memory.fallback);
  const showChip = ctx === null || pct != null || showMemory;
  const speed = outputSpeed && outputSpeed.tps > 0 ? outputSpeed : null;
  if (!hasTime && !fast && !showChip && !speed && !discussion) return null;
  const tone = pct == null ? "" : pct >= 90 ? " ctx-high" : pct >= 70 ? " ctx-warn" : "";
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
  const usage =
    ctx && pct != null
      ? tr(ctx.estimated ? "contextUsageEstimate" : "contextUsage", {
          tokens: ctx.tokens.toLocaleString(),
          window: ctx.window.toLocaleString(),
        })
      : tr("contextUsageUnknown");
  const title = [
    tr(ctx?.estimated ? "contextEstimate" : "context", { usage }),
    showMemory && tr("activeMemories", { count: memory.active }),
    memory?.fallback && tr("memoryTextOnly"),
  ]
    .filter(Boolean)
    .join(isZh() ? "，" : ", ");
  const chip = (
    <>
      {ctx && pct != null ? (
        <>
          <ContextRing percent={pct} />
          <span>
            <strong>{pct}%</strong> / {formatTokens(ctx.window)}
          </span>
        </>
      ) : (
        ctx === null && <span>{tr("contextUnknown")}</span>
      )}
      {showMemory && (
        <span className={`ctx-chip-memory${memory.fallback ? " reply-memory-fallback" : ""}`}>
          <Icon name="memory" />
          {memory.active > 0 && <span>{memory.active}</span>}
        </span>
      )}
    </>
  );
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
      {showChip &&
        (onOpenContext ? (
          <ReplyContextPopover
            title={title}
            usage={usage}
            tone={tone}
            chip={chip}
            context={ctx}
            memory={memory}
            onOpenContext={onOpenContext}
          />
        ) : (
          <span className={`status-chip ctx-chip${tone}`} title={title}>
            {chip}
          </span>
        ))}
      {speed && speedTps && (
        <span className="status-chip speed-chip" title={speedTitle}>
          {tr("outputSpeedChip", { tps: speedTps })}
        </span>
      )}
    </div>
  );
}
