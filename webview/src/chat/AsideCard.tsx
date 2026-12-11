import { memo, useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  DEFAULT_USER,
  projectAsideDisplayItems,
  type AgentInfo,
  type AsideDisplayItem,
  type AsideQuoteSource,
  type Message,
  type Workspace,
} from "../domain/client";
import type { RawBlock, RawViewRequest } from "../ui/planSource";
import { copySelectionAsMarkdown, copyText } from "../ui/clipboard";
import { formatFullDateTime, formatMessageTime } from "../ui/format";
import { useServerClient, useServerSelector } from "../state/serverContext";
import { agentNameColor, agentQueues } from "../workspace/agents";
import { AgentAvatar, Avatar, isImageAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { MessageStatus } from "./AgentMessageHeader";
import { TurnRunningContext } from "./EventItem";
import { StepTimeline } from "./StepTimeline";
import { TurnFooter } from "./TurnStatus";
import { timelineBlocks } from "./events";
import { LocalDayContext, parseLocalDayKey } from "./localDay";
import { CopyButton, MdBlock, StreamingMdBlock } from "./markdown";
import { messageSegments } from "./messageSegments";
import { renderMentionContent } from "./messages";
import { TranscriptChoiceScope } from "./transcriptChoices";
import { ChatFoldBody, useChatFold } from "./useChatFold";

const SETTLED_STATUSES = new Set(["done", "error", "outcome_unknown"]);
const FOLD_THRESHOLD = 4;

function isAdvisorStreaming(agent: AgentInfo, messages: readonly Message[]): boolean {
  if (agentQueues(agent) || (agent.busy && agent.lastStreamAt != null)) return true;
  return messages.some(
    (m) => m.kind === "agent" && m.agentId === agent.id && m.status === "streaming",
  );
}

function collectBundleSources(aside: Workspace): AsideQuoteSource[] {
  const latestByAgent = new Map<string, Message>();
  for (const m of aside.messages) {
    if (m.kind === "agent" && m.agentId && SETTLED_STATUSES.has(m.status) && m.content.trim()) {
      latestByAgent.set(m.agentId, m);
    }
  }
  const lastReplies = Object.values(aside.aside?.lastReplyByAdvisor ?? {});
  const sources: AsideQuoteSource[] = [];
  const seenAgentIds = new Set<string>();
  for (const agent of aside.agents) {
    const msg = latestByAgent.get(agent.id);
    if (msg) {
      seenAgentIds.add(agent.id);
      sources.push({
        workspaceId: aside.id,
        messageId: msg.id,
        agentId: agent.id,
        agentName: agent.name,
        agentAvatar: agent.avatar,
        agentColor: agent.color,
        content: msg.content,
      });
      continue;
    }
    const reply = lastReplies.find((r) => r.agentId === agent.id || r.agentName === agent.name);
    if (reply?.preview) {
      seenAgentIds.add(agent.id);
      seenAgentIds.add(reply.agentId);
      sources.push({
        workspaceId: aside.id,
        messageId: reply.messageId,
        agentId: reply.agentId,
        agentName: agent.name,
        agentAvatar: agent.avatar,
        agentColor: agent.color,
        content: reply.preview,
      });
    }
  }
  for (const reply of lastReplies) {
    if (!reply.preview || seenAgentIds.has(reply.agentId)) continue;
    seenAgentIds.add(reply.agentId);
    sources.push({
      workspaceId: aside.id,
      messageId: reply.messageId,
      agentId: reply.agentId,
      agentName: reply.agentName,
      content: reply.preview,
    });
  }
  return sources;
}

function AsideAvatars({ agents }: { agents: readonly AgentInfo[] }) {
  return (
    <span className="aside-avatars">
      {agents.slice(0, 4).map((a) => (
        <AgentAvatar key={a.id} agent={a} size={20} inline />
      ))}
    </span>
  );
}

function AsideTurnRow({
  item,
  aside,
  user,
  openMenuKey,
  onToggleMenu,
  onCloseMenu,
  onQuoteSingle,
  onPromoteRequest,
  onOpenRaw,
  onLoadDetails,
  onCancelSubagent,
}: {
  item: AsideDisplayItem<Message>;
  aside: Workspace;
  user: typeof DEFAULT_USER;
  openMenuKey: { id: string; align: "left" | "right" } | null;
  onToggleMenu: (id: string, align: "left" | "right") => void;
  onCloseMenu: () => void;
  onQuoteSingle: (aside: Workspace, msg: Message) => void;
  onPromoteRequest: (aside: Workspace, advisor: AgentInfo) => void;
  onOpenRaw?: (request: RawViewRequest) => void;
  onLoadDetails?: (asideId: string, messageId: string) => void;
  onCancelSubagent?: (asideId: string, agentId: string, taskId: string) => void;
}) {
  const client = useServerClient();
  const localDayKey = useContext(LocalDayContext);
  const now = localDayKey ? parseLocalDayKey(localDayKey) : Date.now();

  if (item.kind === "divider") {
    const { divider } = item;
    const label =
      divider.kind === "parallel"
        ? `${divider.advisorNames.join(" · ")} · blind parallel`
        : `${divider.advisorNames.join(" · ")} joined · read ${divider.priorCount ?? 0} above`;
    return (
      <div className="aside-divider" role="separator">
        <span>{label}</span>
      </div>
    );
  }

  if (item.kind === "user") {
    const msg = item.primary;
    const time = formatMessageTime(msg.timestamp, now);
    const timeTitle = formatFullDateTime(msg.timestamp);
    return (
      <div
        className={`aside-turn aside-turn-user${msg.status === "error" ? " message-error" : ""}`}
      >
        <div className="aside-turn-gutter">
          <div className="aside-avatar-user">
            {isImageAvatar(user.avatar) ? <img src={user.avatar} alt={user.name} /> : user.avatar}
          </div>
        </div>
        <div className="aside-turn-body">
          <div className="aside-turn-header">
            <span className="aside-turn-author user-author">{user.name}</span>
            <span className="aside-turn-time" title={timeTitle}>
              {time}
            </span>
            {msg.status === "queued" && <span className="aside-turn-queued">Queued</span>}
          </div>
          {msg.content && (
            <div className="aside-turn-content message-content" onCopy={copySelectionAsMarkdown}>
              {renderMentionContent(msg.content, aside.agents)}
            </div>
          )}
        </div>
      </div>
    );
  }

  const msg = item.message;
  const advisor = aside.agents.find((a) => a.id === msg.agentId);
  const streaming = msg.status === "streaming";
  const advisorBusy = advisor ? isAdvisorStreaming(advisor, aside.messages) : streaming;
  const body = msg.content ?? "";
  const time = formatMessageTime(msg.timestamp, now);
  const timeTitle = formatFullDateTime(msg.timestamp);
  const events = msg.events ?? [];
  const detailEvents = events.filter(
    (e) => e.kind !== "text" && e.kind !== "text_delta" && e.kind !== "thinking_delta",
  );
  const { segments, tailAt } = messageSegments(body, detailEvents, streaming);
  const liveSince = msg.liveThinkingSince;
  const headerLiveSince = advisor?.activity ? undefined : liveSince;
  const liveBlock = headerLiveSince != null ? (msg.liveThinking ?? "") : msg.closingThinking;
  const tailBlocks = tailAt >= 0 ? timelineBlocks(segments[tailAt].events) : [];
  const modelLabel = advisor && shortModel(msg.model ?? advisor.model);
  const menuOpen = openMenuKey?.id === msg.id ? openMenuKey.align : null;
  const promoted = Boolean(aside.aside?.promoted);

  const openMessageRaw = onOpenRaw
    ? (block: RawBlock, opener: HTMLElement) =>
        onOpenRaw({
          block,
          messageId: msg.id,
          sender: advisor?.name ?? "Advisor",
          time,
          opener,
        })
    : undefined;

  const menuEl = (align: "left" | "right") => (
    <div
      className={`aside-advisor-menu${align === "left" ? " left-aligned" : ""}`}
      role="menu"
      aria-label={`${advisor?.name ?? "Advisor"} actions`}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        role="menuitem"
        className="aside-advisor-menu-item"
        onClick={() => {
          onCloseMenu();
          onQuoteSingle(aside, msg);
        }}
      >
        Quote this reply
      </button>
      <button
        type="button"
        role="menuitem"
        className="aside-advisor-menu-item"
        disabled={!body.trim()}
        onClick={() => {
          onCloseMenu();
          void copyText(body);
        }}
      >
        Copy
      </button>
      {!promoted && advisor && (
        <>
          <div className="aside-advisor-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="aside-advisor-menu-item promote"
            disabled={advisorBusy}
            title={advisorBusy ? "Wait until this advisor finishes replying" : undefined}
            onClick={() => {
              onCloseMenu();
              onPromoteRequest(aside, advisor);
            }}
          >
            Hand off to {advisor.name}…
          </button>
        </>
      )}
    </div>
  );

  return (
    <TurnRunningContext.Provider value={streaming}>
      <TranscriptChoiceScope id={`aside-msg:${msg.id}`}>
        <div
          className={`aside-turn aside-turn-agent${msg.status === "error" ? " message-error" : ""}`}
        >
          <div className="aside-turn-gutter">
            {advisor ? (
              <AgentAvatar agent={advisor} size={22} />
            ) : (
              <Avatar avatar="?" color="var(--border-strong)" name="Advisor" size={22} />
            )}
          </div>
          <div className="aside-turn-body">
            <div className="aside-turn-header">
              <div className="aside-advisor-menu-wrap">
                <button
                  type="button"
                  className="aside-advisor-trigger"
                  style={advisor ? { color: agentNameColor(advisor.color) } : undefined}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen === "left"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleMenu(msg.id, "left");
                  }}
                >
                  {advisor?.name ?? "Advisor"}
                </button>
                {menuOpen === "left" && menuEl("left")}
              </div>
              {modelLabel && (
                <span className="aside-turn-model" title={modelLabel}>
                  {modelLabel}
                </span>
              )}
              <span className="aside-turn-time" title={timeTitle}>
                {time}
              </span>
              {streaming && <span className="streaming-dot" aria-hidden="true" />}
              {streaming && advisor && (
                <button
                  type="button"
                  className="btn-inline aside-stop-btn"
                  aria-label={`Stop ${advisor.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    client.interrupt(aside.id, [advisor.id]);
                  }}
                >
                  Stop
                </button>
              )}
              {!streaming && (
                <div className="aside-turn-actions">
                  {segments.length > 0 && (
                    <button
                      type="button"
                      className="btn-quote"
                      aria-label="Quote this reply"
                      title="Quote this reply"
                      onClick={(e) => {
                        e.stopPropagation();
                        onQuoteSingle(aside, msg);
                      }}
                    >
                      ↩
                    </button>
                  )}
                  {SETTLED_STATUSES.has(msg.status) && body.trim() && (
                    <CopyButton className="btn-copy-message" label="Copy" text={() => body} />
                  )}
                  <div className="aside-advisor-menu-wrap">
                    <button
                      type="button"
                      className="btn-inline aside-turn-more"
                      aria-label={`More actions for ${advisor?.name ?? "Advisor"}`}
                      aria-haspopup="menu"
                      aria-expanded={menuOpen === "right"}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleMenu(msg.id, "right");
                      }}
                    >
                      ⋯
                    </button>
                    {menuOpen === "right" && menuEl("right")}
                  </div>
                </div>
              )}
            </div>
            <MessageStatus msg={msg} />
            {segments.length > 0 && (
              <div className="aside-turn-content message-content" onCopy={copySelectionAsMarkdown}>
                {segments.map((seg, si) => (
                  <div key={si}>
                    <TranscriptChoiceScope id={`segment:${si}`}>
                      {seg.text &&
                        (streaming ? (
                          <StreamingMdBlock excerpt>{seg.text}</StreamingMdBlock>
                        ) : (
                          <MdBlock onOpenRaw={openMessageRaw}>{seg.text}</MdBlock>
                        ))}
                      {(seg.events.length > 0 || si === tailAt) && (
                        <StepTimeline
                          blocks={si === tailAt ? tailBlocks : timelineBlocks(seg.events)}
                          messageId={msg.id}
                          onCancelSubagent={
                            onCancelSubagent && advisor
                              ? (taskId) => onCancelSubagent(aside.id, advisor.id, taskId)
                              : undefined
                          }
                          onLoadDetails={
                            msg.detail === "summary" && onLoadDetails
                              ? () => onLoadDetails(aside.id, msg.id)
                              : undefined
                          }
                          live={si === tailAt ? liveBlock : undefined}
                          liveSince={si === tailAt ? headerLiveSince : undefined}
                        />
                      )}
                    </TranscriptChoiceScope>
                  </div>
                ))}
              </div>
            )}
            {streaming && (
              <TurnFooter
                compacting={advisor?.compacting}
                msg={msg}
                activity={advisor?.activity}
                detailEvents={detailEvents}
              />
            )}
          </div>
        </div>
      </TranscriptChoiceScope>
    </TurnRunningContext.Provider>
  );
}

export interface AsideCardProps {
  aside: Workspace;
  isScoped: boolean;
  onEnterScope: (asideId: string, targetAgentId?: string | null) => void;
  onExitScope: () => void;
  onQuoteSingle: (aside: Workspace, msg: Message) => void;
  onQuoteBundle: (aside: Workspace, sources: AsideQuoteSource[]) => void;
  onPromoteRequest: (aside: Workspace, advisor: AgentInfo) => void;
  onOpenRaw?: (request: RawViewRequest) => void;
  onLoadDetails?: (asideId: string, messageId: string) => void;
  onCancelSubagent?: (asideId: string, agentId: string, taskId: string) => void;
}

export const AsideCard = memo(function AsideCard({
  aside,
  isScoped,
  onEnterScope,
  onExitScope,
  onQuoteSingle,
  onQuoteBundle,
  onPromoteRequest,
  onOpenRaw,
  onLoadDetails,
  onCancelSubagent,
}: AsideCardProps) {
  const client = useServerClient();
  const user = useServerSelector((s) => s.user);
  const [foldOpen, setFoldOpen] = useState(false);
  const [openMenuKey, setOpenMenuKey] = useState<{ id: string; align: "left" | "right" } | null>(
    null,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const fold = useChatFold(foldOpen);

  const info = aside.aside;
  const promoted = info?.promoted;
  const collapsed = Boolean(info?.collapsed);
  const advisoryReadOnly = Boolean(info?.advisoryReadOnly);
  const turnCount = info?.turnCount ?? 0;
  const latestPreview = info?.latestPreview ?? "";

  useEffect(() => {
    if (!openMenuKey) return;
    const onPointerDown = (e: PointerEvent) => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
        setOpenMenuKey(null);
      } else if (!(e.target as Element)?.closest(".aside-advisor-menu-wrap")) {
        setOpenMenuKey(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpenMenuKey(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openMenuKey]);

  const displayItems = projectAsideDisplayItems(aside.messages);

  const nonDividerIndices: number[] = [];
  for (let idx = 0; idx < displayItems.length; idx++) {
    if (displayItems[idx].kind !== "divider") nonDividerIndices.push(idx);
  }
  const hasFold = nonDividerIndices.length > FOLD_THRESHOLD;
  const cutoffIdx = hasFold ? nonDividerIndices[nonDividerIndices.length - FOLD_THRESHOLD] : 0;
  const olderItems = hasFold ? displayItems.slice(0, cutoffIdx) : [];
  const visibleItems = hasFold ? displayItems.slice(cutoffIdx) : displayItems;
  const visibleNonDividerCount = Math.min(nonDividerIndices.length, FOLD_THRESHOLD);
  const foldedTurnCount = hasFold ? nonDividerIndices.length - FOLD_THRESHOLD : 0;
  const hasMore = Boolean(aside.hasMore);
  const loadingOlder = Boolean(aside.loadingOlder);
  const foldLabel = foldOpen
    ? "▾ Hide earlier turns"
    : hasMore
      ? turnCount > nonDividerIndices.length
        ? `▸ ${Math.max(foldedTurnCount, Math.max(0, turnCount - visibleNonDividerCount))} earlier turns`
        : `▸ ${foldedTurnCount}+ earlier turns`
      : `▸ ${foldedTurnCount} earlier turns`;

  const loadOlderButton = hasMore ? (
    <button
      type="button"
      className="btn-inline aside-load-older-btn"
      disabled={loadingOlder}
      onClick={(e) => {
        e.stopPropagation();
        client.loadMessages(aside.id, aside.messages[0]?.timestamp, 200);
      }}
    >
      {loadingOlder ? "Loading…" : "Load earlier turns"}
    </button>
  ) : null;

  const bundleSources = collectBundleSources(aside);
  const streamingAgents = aside.agents.filter((a) => isAdvisorStreaming(a, aside.messages));

  const handleToggleMenu = useCallback((id: string, align: "left" | "right") => {
    setOpenMenuKey((prev) => (prev?.id === id && prev.align === align ? null : { id, align }));
  }, []);
  const handleCloseMenu = useCallback(() => setOpenMenuKey(null), []);

  if (collapsed) {
    return (
      <div className="aside-collapsed" data-aside-id={aside.id}>
        <AsideAvatars agents={aside.agents} />
        <span className="clip aside-collapsed-summary">
          <span className="aside-collapsed-title">Aside</span> · {turnCount}{" "}
          {turnCount === 1 ? "turn" : "turns"}
          {promoted
            ? ` · Handed off to ${promoted.agentName}`
            : latestPreview
              ? ` · ${latestPreview}`
              : ""}
        </span>
        <button
          type="button"
          className="btn-inline aside-expand-btn"
          onClick={() => void client.setAsideCollapsed(aside.id, false)}
        >
          Expand
        </button>
      </div>
    );
  }

  const roTooltip = advisoryReadOnly
    ? "Advisory read-only: selected model lacks hard tool allowlist; instructed not to modify files or run mutating commands."
    : "Read-only: restricted to read, grep, find, and ls tools.";

  const renderItem = (item: AsideDisplayItem<Message>) => (
    <AsideTurnRow
      key={item.id}
      item={item}
      aside={aside}
      user={user}
      openMenuKey={openMenuKey}
      onToggleMenu={handleToggleMenu}
      onCloseMenu={handleCloseMenu}
      onQuoteSingle={onQuoteSingle}
      onPromoteRequest={onPromoteRequest}
      onOpenRaw={onOpenRaw}
      onLoadDetails={onLoadDetails}
      onCancelSubagent={onCancelSubagent}
    />
  );

  return (
    <div
      ref={cardRef}
      className={`aside-card${isScoped ? " aside-card-scoped" : ""}`}
      data-aside-id={aside.id}
      onClick={(e) => {
        if (promoted) return;
        if (window.getSelection()?.toString()) return;
        const target = e.target as Element | null;
        if (
          target?.closest(
            "button, a, input, textarea, select, summary, [role='menu'], [role='menuitem'], .step-header, .copy-btn",
          )
        ) {
          return;
        }
        onEnterScope(aside.id);
      }}
    >
      <div className="aside-card-header">
        <div className="aside-card-title">
          <AsideAvatars agents={aside.agents} />
          <span className="aside-card-label">Aside</span>
          {promoted ? (
            <span className="aside-capability">· Handed off to {promoted.agentName}</span>
          ) : (
            <span
              className={`aside-capability${advisoryReadOnly ? " advisory" : ""}`}
              title={roTooltip}
            >
              · no file edits
            </span>
          )}
        </div>
        <div className="aside-card-actions">
          <button
            type="button"
            className="btn-inline aside-quote-bundle-btn"
            disabled={bundleSources.length === 0}
            title="Quote aside conclusions into main composer"
            onClick={(e) => {
              e.stopPropagation();
              onQuoteBundle(aside, bundleSources);
            }}
          >
            {bundleSources.length >= 2 ? "Quote all" : "Quote"}
          </button>
          {streamingAgents.length > 0 && (
            <button
              type="button"
              className="btn-inline aside-stop-btn"
              aria-label="Stop aside"
              onClick={(e) => {
                e.stopPropagation();
                client.interrupt(aside.id);
              }}
            >
              Stop
            </button>
          )}
          <button
            type="button"
            className="btn-inline aside-collapse-btn"
            onClick={(e) => {
              e.stopPropagation();
              if (isScoped) onExitScope();
              void client.setAsideCollapsed(aside.id, true);
            }}
          >
            Collapse
          </button>
        </div>
      </div>

      <div className="aside-card-body">
        {!hasFold && loadOlderButton}
        {foldedTurnCount > 0 && (
          <div className="aside-fold-wrap">
            <div className="aside-fold-head" ref={fold.header}>
              <button
                type="button"
                className="aside-fold-toggle"
                ref={fold.toggle}
                aria-expanded={foldOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  fold.prepare("top");
                  setFoldOpen((prev) => !prev);
                }}
              >
                <span>{foldLabel}</span>
              </button>
            </div>
            {fold.mounted && (
              <ChatFoldBody
                body={fold.body}
                inner={fold.inner}
                open={foldOpen}
                className="aside-fold-list"
              >
                {loadOlderButton}
                {olderItems.map(renderItem)}
              </ChatFoldBody>
            )}
          </div>
        )}
        {visibleItems.map(renderItem)}
      </div>
    </div>
  );
});
