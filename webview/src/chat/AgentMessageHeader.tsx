import { useId, useRef, type ReactNode } from "react";
import type { AgentInfo, Message } from "../domain/client";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { formatTokens } from "../ui/format";
import { Icon } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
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

function ReplyContextPopover({
  usage,
  title,
  chip,
  context,
  memory,
  onOpenContext,
}: Pick<Message, "context" | "memory"> & {
  usage: string;
  title: string;
  chip: ReactNode;
  onOpenContext: () => void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const sync = useManagedPopover(panel, trigger, { restoreFocusOnEscape: true });
  const activeThisTurn = memory?.entries.filter((entry) => entry.action !== "revoked").length ?? 0;
  const carried =
    memory?.carried !== undefined
      ? memory.carried
      : Math.max(0, (memory?.active ?? 0) - activeThisTurn);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="status-chip ctx-chip"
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
        aria-label="Reply context and memory"
        tabIndex={-1}
        onBeforeToggle={(e) => sync(e.newState === "open")}
        onToggle={(e) => {
          if (e.newState === "open") e.currentTarget.focus({ preventScroll: true });
        }}
      >
        <section>
          <h3>Context{context?.estimated ? " estimate" : " usage"}</h3>
          <p className="tnum">{usage}</p>
        </section>
        {memory && (
          <section>
            <h3>Memory recall for this reply</h3>
            <p>
              This turn
              {memory.entries.length === 0
                ? ": no changes"
                : memory.entries.length === 12
                  ? " (latest 12)"
                  : ""}
            </p>
            {memory.entries.length > 0 && (
              <ul>
                {memory.entries.map((entry) => (
                  <li key={entry.cardId}>
                    <span>{entry.title || "Untitled memory"}</span>
                    <span className="reply-memory-action">{entry.action}</span>
                  </li>
                ))}
              </ul>
            )}
            {carried > 0 && (
              <p>
                Carried: {memory.carried === undefined && memory.entries.length === 12 && "up to "}
                {carried} {carried === 1 ? "card" : "cards"}
              </p>
            )}
            {memory.fallback && (
              <p className="reply-memory-fallback">
                Text search only — semantic search{" "}
                {memory.fallback === "timeout" ? "timed out" : "unavailable"}
                {memory.vectorMs != null && ` (${memory.vectorMs} ms)`}.
              </p>
            )}
          </section>
        )}
        <button
          type="button"
          className="btn-inline"
          onClick={() => {
            panel.current?.hidePopover();
            onOpenContext();
          }}
        >
          Open Memory
        </button>
      </div>
    </>
  );
}

// Fast mode, timestamp and context occupancy line under an agent message
// header. Thinking time and tokens show on the blocks in the steps.
export function MessageStatus({
  msg: { fast, context: ctx, memory },
  time,
  timeTitle,
  starting,
  streaming,
  onOpenContext,
}: {
  onOpenContext?: () => void;
  msg: Pick<Message, "fast" | "context" | "memory">;
  time?: string;
  timeTitle?: string;
  starting?: boolean;
  streaming?: boolean;
}) {
  const hasTime = Boolean(starting || time);
  const pct = contextPercent(ctx);
  const showMemory = memory && (memory.active > 0 || memory.fallback);
  const showChip = ctx === null || pct != null || showMemory;
  if (!hasTime && !fast && !showChip) return null;
  const usage =
    ctx && pct != null
      ? `${ctx.tokens.toLocaleString()} / ${ctx.window.toLocaleString()} tokens (${ctx.estimated ? "estimated" : "exact"})`
      : "Unknown";
  const title = [
    `Context${ctx?.estimated ? " estimate" : ""}: ${usage}`,
    showMemory && `Active memories: ${memory.active}`,
    memory?.fallback && "text search only",
  ]
    .filter(Boolean)
    .join(", ");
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
        ctx === null && <span>ctx unknown</span>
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
      {fast && (
        <span className="status-chip fast-chip" title="Fast mode">
          ⚡ fast
        </span>
      )}
      {hasTime && (
        <>
          {(starting || streaming) && <span className="streaming-dot" aria-hidden="true" />}
          <span className="message-time" title={timeTitle} role={starting ? "status" : undefined}>
            {starting ? "Starting…" : time}
          </span>
        </>
      )}
      {showChip &&
        (onOpenContext ? (
          <ReplyContextPopover
            title={title}
            usage={usage}
            chip={chip}
            context={ctx}
            memory={memory}
            onOpenContext={onOpenContext}
          />
        ) : (
          <span className="status-chip ctx-chip" title={title}>
            {chip}
          </span>
        ))}
    </div>
  );
}
