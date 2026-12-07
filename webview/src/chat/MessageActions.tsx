import { useT } from "../ui/i18n/chat";
import { type AgentInfo, type Message } from "../domain/client";
import { telemetryTarget } from "../ui/telemetryEvents";
import { Avatar } from "../workspace/avatar";
import { CopyButton } from "./markdown";

export function MessageActions({
  msg,
  body,
  canQuote,
  pending,
  streaming,
  onQuote,
}: {
  msg: Message;
  body: string;
  canQuote: boolean;
  pending: boolean;
  streaming: boolean;
  onQuote?: (msg: Message) => void;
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
  // Keep the timestamp and the delivery label in place until the copy action mounts.
  const reserveCopy = pending && body.trim();
  return !streaming && (quoteButton || copyBody || reserveCopy) ? (
    <div className="message-actions">
      {quoteButton}
      {copyBody && (
        <CopyButton className="btn-copy-message" label={tr("copyMessage")} text={() => body} />
      )}
    </div>
  ) : null;
}

export function ForwardReference({
  forward,
  workspaceId,
  agents,
  onJumpToWorkspaceMessage,
  onJumpToMessage,
}: {
  forward: NonNullable<Message["forwardRef"]>;
  workspaceId?: string;
  agents: AgentInfo[];
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const tr = useT();
  const sourceId = forward?.workspaceId;
  const crossSession = sourceId && sourceId !== workspaceId;
  const jump = forward?.messageId && (crossSession ? onJumpToWorkspaceMessage : onJumpToMessage);
  const ForwardRef = jump ? "button" : "div";

  return (
    <ForwardRef
      className="forward-ref"
      {...(jump && {
        type: "button" as const,
        title: tr("jumpQuoted"),
        ...telemetryTarget("chat.quote_jump"),
        "aria-label": tr("jumpQuotedFrom", {
          author: forward.fromAgent,
          preview: forward.preview,
        }),
        onClick: () =>
          crossSession
            ? onJumpToWorkspaceMessage?.(sourceId, forward.messageId)
            : onJumpToMessage?.(forward.messageId),
      })}
    >
      <span className="forward-ref-icon">↩</span>
      <span className="forward-ref-agent">
        <Avatar
          avatar={forward.fromAvatar}
          color={
            (!crossSession && agents.find((a) => a.name === forward.fromAgent)?.color) ||
            "transparent"
          }
          name={forward.fromAgent}
          size={16}
        />
        {forward.fromAgent}
      </span>
      <span className="clip forward-ref-preview">{forward.preview}</span>
    </ForwardRef>
  );
}
