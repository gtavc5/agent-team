import { useT } from "../ui/i18n/chat";
import { type AgentInfo, type Message } from "../domain/client";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import { Avatar } from "../workspace/avatar";
import { CopyButton } from "./markdown";

export function MessageActions({
  msg,
  body,
  canQuote,
  canAside = false,
  pending,
  streaming,
  onQuote,
  onAside,
}: {
  msg: Message;
  body: string;
  canQuote: boolean;
  canAside?: boolean;
  pending: boolean;
  streaming: boolean;
  onQuote?: (msg: Message) => void;
  onAside?: (msg: Message, anchorRect?: DOMRect) => void;
}) {
  const tr = useT();
  const quoteButton =
    canQuote && onQuote ? (
      <button
        type="button"
        className="btn-quote"
        {...telemetryTarget("chat.quote")}
        aria-label={tr("quoteMessage")}
        title={tr("quoteMessage")}
        onClick={() => onQuote(msg)}
      >
        ↩
      </button>
    ) : null;
  const copyBody =
    (msg.status === "done" || msg.status === "error" || msg.status === "outcome_unknown") &&
    body.trim();
  const asideButton =
    canAside && onAside ? (
      <button
        type="button"
        className="btn-aside"
        aria-label="Ask aside"
        title="Ask aside"
        onClick={(e) => onAside(msg, e.currentTarget.getBoundingClientRect())}
      >
        <Icon name="aside" />
      </button>
    ) : null;
  // Keep the timestamp and the delivery label in place until the copy action mounts.
  const reserveCopy = pending && body.trim();
  return !streaming && (quoteButton || copyBody || reserveCopy || asideButton) ? (
    <div className="message-actions">
      {quoteButton}
      {copyBody && (
        <CopyButton className="btn-copy-message" label={tr("copyMessage")} text={() => body} />
      )}
      {asideButton}
    </div>
  ) : null;
}

export interface AsideJumpTarget {
  workspaceId?: string;
  messageId: string;
  asideId: string;
}

export function ForwardReference({
  forward,
  workspaceId,
  agents,
  onJumpToWorkspaceMessage,
  onJumpToMessage,
  onJumpToAside,
}: {
  forward: NonNullable<Message["forwardRef"]>;
  workspaceId?: string;
  agents: AgentInfo[];
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToAside?: (target: AsideJumpTarget) => void;
}) {
  const tr = useT();
  const sourceId = forward?.workspaceId;
  const crossSession = Boolean(sourceId && sourceId !== workspaceId);
  const asideId = forward.asideId;
  const targetMessageId = asideId
    ? (forward.anchorMessageId ?? forward.messageId)
    : forward.messageId;
  const canJumpAside = Boolean(
    asideId && targetMessageId && (onJumpToAside || (!crossSession && onJumpToMessage)),
  );
  const canJumpStandard = Boolean(
    !asideId && forward?.messageId && (crossSession ? onJumpToWorkspaceMessage : onJumpToMessage),
  );
  const jump = canJumpAside || canJumpStandard;
  const ForwardRef = jump ? "button" : "div";

  const sources = forward.sources?.length ? forward.sources : null;
  const agentLabel = sources
    ? `Aside · ${sources.map((s) => s.agentName).join(" · ")}`
    : forward.fromAgent;

  const handleClick = () => {
    if (asideId && targetMessageId) {
      if (onJumpToAside) {
        onJumpToAside({ workspaceId: sourceId, messageId: targetMessageId, asideId });
      } else if (!crossSession) {
        onJumpToMessage?.(targetMessageId);
      }
      return;
    }
    if (!forward.messageId) return;
    if (crossSession && sourceId) onJumpToWorkspaceMessage?.(sourceId, forward.messageId);
    else onJumpToMessage?.(forward.messageId);
  };

  return (
    <ForwardRef
      className="forward-ref"
      {...(jump && {
        type: "button" as const,
        title: asideId ? "Jump to anchored message and expand aside" : tr("jumpQuoted"),
        ...telemetryTarget("chat.quote_jump"),
        "aria-label": tr("jumpQuotedFrom", {
          author: agentLabel,
          preview: forward.preview,
        }),
        onClick: handleClick,
      })}
    >
      <span className="forward-ref-icon">↩</span>
      <span className="forward-ref-agent">
        {sources ? (
          <span className="forward-ref-avatars">
            {sources.slice(0, 4).map((s) => (
              <Avatar
                key={s.messageId}
                avatar={s.agentAvatar ?? s.agentName.slice(0, 1)}
                color={agents.find((a) => a.name === s.agentName)?.color ?? "transparent"}
                name={s.agentName}
                size={16}
                inline
              />
            ))}
          </span>
        ) : (
          <Avatar
            avatar={forward.fromAvatar}
            color={
              (!crossSession && agents.find((a) => a.name === forward.fromAgent)?.color) ||
              "transparent"
            }
            name={forward.fromAgent}
            size={16}
          />
        )}
        {agentLabel}
      </span>
      <span className="clip forward-ref-preview">{forward.preview}</span>
    </ForwardRef>
  );
}
