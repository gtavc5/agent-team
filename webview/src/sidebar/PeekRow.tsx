import type { ReactNode } from "react";
import { clipAsidePreview, originLabel, type AgentInfo, type Workspace } from "../domain/client";
import { useServerSelector } from "../state/serverContext";
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";

export type PortraitRing = "error" | "warn" | "working" | "subagent" | "unread" | "idle";

export interface ActiveAdvisor {
  agent: AgentInfo;
  asideId: string;
  status?: "working" | "retrying" | "failed" | "unread" | "queued";
  activityAt?: number;
}

export interface RowDetail {
  session: Workspace;
  agent: AgentInfo;
  ring: PortraitRing;
  working: boolean;
  waiting: boolean;
  unreadCount: number;
  missedLabel?: string;
  activityAt: number;
  // Non-redundant session/role label shown only when multiple sessions are aggregated.
  context?: string;
  advisor?: ActiveAdvisor;
}

export interface Portrait {
  sessionId: string;
  agent: AgentInfo;
  ring: PortraitRing;
  activityAt: number;
  details: RowDetail[];
}

export type Peek = (id: string, aside?: { id: string; agentId: string }) => void;

export interface ActivityRowsProps {
  rows: Portrait[];
  onPeek: Peek;
  onClose?: () => void;
  searchHitIds?: ReadonlySet<string>;
}

type PeekProps = Omit<ActivityRowsProps, "rows"> & {
  detail: RowDetail;
  first: boolean;
  children?: ReactNode;
  status?: ReactNode;
  promptPreview?: string;
  replyPreviewText?: string;
  sender?: string;
};

// A warning belongs to its agent even if someone else spoke last.
export function usesSessionPreview({ advisor, working, waiting, ring }: RowDetail) {
  return !advisor && !working && !waiting && ring !== "warn";
}

export function PeekRow({
  detail,
  first,
  children,
  status,
  promptPreview,
  replyPreviewText,
  sender,
  searchHitIds,
  onPeek,
  onClose,
}: PeekProps) {
  const { session, agent, advisor, context, ring } = detail;
  const user = useServerSelector((s) => s.user);
  const sessionRow = usesSessionPreview(detail);
  const last = sessionRow ? session.lastExchange : undefined;
  const author = last?.kind === "agent" ? session.agents.find((a) => a.id === last.agentId) : agent;
  const legacy =
    sessionRow &&
    session.lastExchange === undefined &&
    !promptPreview &&
    !replyPreviewText &&
    session.lastPreview;
  if (legacy) replyPreviewText = legacy;
  const name = legacy
    ? session.name
    : last?.kind === "user"
      ? last.from
        ? originLabel(last.from)
        : "You"
      : (author?.name ?? "Agent");
  if (last) {
    const question = last.kind === "agent" ? last.prompt : undefined;
    sender = question?.from ? originLabel(question.from) : "You";
    promptPreview =
      question && !searchHitIds?.has(question.id)
        ? clipAsidePreview(question.text, 100)
        : undefined;
    replyPreviewText = searchHitIds?.has(last.id) ? undefined : session.lastPreview;
    if (searchHitIds?.size && ring === "idle" && !promptPreview && !replyPreviewText) return null;
  }
  const isHighlighted = ring === "unread" || ring === "error" || ring === "warn";
  const showFallbackModel = sessionRow && !replyPreviewText && !promptPreview;
  const rowClass =
    ring === "error"
      ? "is-unread is-failed"
      : ring === "warn"
        ? "is-unread is-warn"
        : ring === "unread"
          ? "is-unread"
          : undefined;

  return (
    <button
      type="button"
      className={rowClass}
      onClick={(e) => {
        e.currentTarget.closest("section")?.hidePopover?.();
        onClose?.();
        onPeek(session.id, advisor && { id: advisor.asideId, agentId: advisor.agent.id });
      }}
    >
      {first &&
        (legacy || last?.kind === "user" || !author ? (
          <Avatar
            name={name}
            avatar={last?.kind === "user" && !last.from ? user.avatar : Array.from(name)[0] || "?"}
            size={24}
            color="var(--accent-solid)"
            inline
          />
        ) : (
          <AgentAvatar agent={author} size={24} inline />
        ))}
      <span className="activity-body">
        <span className="activity-head">
          <span className="activity-title">
            {first ? (
              <strong className="clip">{name}</strong>
            ) : (
              <span className="sr-only">{name}</span>
            )}
            {advisor && (
              <>
                {" "}
                <span className="activity-badge">Aside</span>
              </>
            )}
            {context && context !== name && (
              <>
                {" "}
                <span className="activity-context clip">{context}</span>
              </>
            )}
          </span>
          {ring === "idle"
            ? !searchHitIds && last?.kind !== "user" && <span className="activity-state">Idle</span>
            : status}
        </span>{" "}
        {children}
        {promptPreview && (
          <span className="activity-prompt">
            <span className="activity-prompt-label clip">{sender}</span>{" "}
            <span className="activity-prompt-text">{promptPreview}</span>
          </span>
        )}
        {replyPreviewText && (
          <span className={isHighlighted ? "activity-topic is-unread" : "activity-topic"}>
            {replyPreviewText}
          </span>
        )}
        {showFallbackModel && <span className="activity-model">{shortModel(agent.model)}</span>}
      </span>
    </button>
  );
}
