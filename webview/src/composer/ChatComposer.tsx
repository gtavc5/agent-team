import { originLabel } from "../workspace/originLabel";
import { useT } from "../ui/i18n/chat";
import { TargetAgentSelect } from "./TargetAgentSelect";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { type CommandInfo, type Workspace } from "../domain/client";
import {
  useAgentCommands,
  useConnectionStatus,
  useServerClient,
  useServerSelector,
} from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { extractImageFiles } from "../ui/clipboard";
import { isImeKeyEvent } from "../ui/ime";
import { telemetryTarget } from "../ui/telemetryEvents";
import { PHONE } from "../ui/viewportFacts";
import { fitComposer } from "../viewport/fitComposer";
import { ExtensionUi } from "../workspace/ExtensionUi";
import { agentQueues } from "../workspace/agents";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";
import { SchedulePopover } from "./SchedulePopover";
import { StopControl } from "./StopControl";
import type { ComposerDraftStore } from "./draftStore";
import { useComposerDraftState } from "./useComposerDraft";

const SCHEDULE_COMMAND: CommandInfo = {
  name: "schedule",
  description: "",
  argumentHint: "",
  source: "panel",
};

function chooseSuggestion(
  event: KeyboardEvent,
  options: readonly { name: string }[],
  index: number,
  setIndex: (update: (index: number) => number) => void,
  select: (name: string) => void,
  dismiss: () => void,
): boolean {
  if (!options.length) return false;
  const { key } = event;
  if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(key)) return false;
  event.preventDefault();
  if (key === "Escape") dismiss();
  else if (key === "Tab" || key === "Enter") select((options[index] ?? options[0]).name);
  else {
    const direction = key === "ArrowDown" ? 1 : -1;
    setIndex((i) => (i + direction + options.length) % options.length);
  }
  return true;
}

export interface ChatComposerProps {
  workspace: Workspace;
  draftStore: ComposerDraftStore;
  projectSealed: boolean;
  showJumpToLatest: boolean;
  onJumpToLatest: () => void;
  onJumpToMessage: (msgId: string) => void;
  onOpenSchedule: (
    workspaceId: string,
    agentId: string,
    draft?: { initialText: string; sourceDraft: string },
  ) => void;
  dismissSuggestionsRef: RefObject<() => void>;
  toasts: ReactNode;
}

export const ChatComposer = memo(function ChatComposer({
  workspace,
  draftStore,
  projectSealed,
  showJumpToLatest,
  onJumpToLatest,
  onJumpToMessage,
  onOpenSchedule,
  dismissSuggestionsRef,
  toasts,
}: ChatComposerProps) {
  const client = useServerClient();
  const tr = useT();
  const { connected } = useConnectionStatus();
  const extensionUi = useServerSelector((s) => s.extensionUi);
  const { quotedMsg, pendingImages, targetState, discussionRounds, hasInput, sending, uploading } =
    useComposerDraftState(draftStore);
  const {
    textareaRef,
    recordTextEdit,
    replaceComposerText,
    removeQuote,
    appendImages,
    removePendingImage,
    handleSend,
  } = draftStore;

  const { handleSelectTarget, setDiscussionRounds } = draftStore;
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [cmdQuery, setCmdQuery] = useState<string | null>(null);
  const [cmdIdx, setCmdIdx] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const compositionEndTsRef = useRef(0);

  const dismissSuggestions = useCallback(() => {
    setMentionQuery(null);
    setCmdQuery(null);
  }, []);
  useEffect(() => {
    dismissSuggestionsRef.current = dismissSuggestions;
  }, [dismissSuggestions, dismissSuggestionsRef]);

  const quoteWsId = quotedMsg ? (quotedMsg.wsId ?? workspace.id) : null;
  const quoteAgentId = quotedMsg?.agentId ?? null;
  const quoteAgent = useServerSelector((s) =>
    quoteWsId && quoteAgentId
      ? s.workspaces.find((ws) => ws.id === quoteWsId)?.agents.find((a) => a.id === quoteAgentId)
      : undefined,
  );

  const agents = workspace.agents;
  const hasAgents = agents.length > 0;
  const { effectiveAgent: targetAgent, targetAgents } = targetState;
  const multiTarget = targetAgents.length > 1;
  const targetBusy = targetAgents.length > 0 && targetAgents.every(agentQueues);
  const roomSendLabel = multiTarget
    ? tr("sendTo", { name: targetAgents.map((agent) => agent.name).join(tr("roomNameSeparator")) })
    : undefined;
  const stoppableAgents = connected
    ? agents.filter(
        (a) =>
          a.networkWaiting ||
          a.retryPending ||
          agentQueues(a) ||
          (a.busy && a.lastStreamAt != null),
      )
    : [];

  const commands = useAgentCommands(workspace.id, targetAgent?.id);
  const mentionAgents = agents.filter((a) => {
    if (mentionQuery === null) return false;
    if (mentionQuery === "") return true;
    return a.name.toLowerCase().startsWith(mentionQuery.toLowerCase());
  });

  const scheduleAvailable = workspace.archivedAt == null && !!targetAgent && !projectSealed;
  const visibleSchedules = workspace.schedules?.filter(
    ({ status }) => status === "scheduled" || status === "due_waiting" || status === "missed",
  );
  const composerCommands = scheduleAvailable
    ? [
        ...commands.filter((command) => command.name !== SCHEDULE_COMMAND.name),
        { ...SCHEDULE_COMMAND, description: tr("scheduleLater") },
      ]
    : commands;
  const filteredCmds = composerCommands.filter((c) => {
    if (cmdQuery === null) return false;
    if (cmdQuery === "") return true;
    return c.name.toLowerCase().startsWith(cmdQuery.toLowerCase());
  });

  const openSchedule = (source: "command" | "button") => {
    if (!scheduleAvailable || !targetAgent) return false;
    const raw = textareaRef.current?.value ?? "";
    const trimmed = raw.trim();
    if (source === "command") {
      // Clear only the /schedule command text when triggered as a slash command.
      replaceComposerText("");
      dismissSuggestions();
      onOpenSchedule(workspace.id, targetAgent.id);
      return true;
    }
    const isCommandText =
      /^\/schedule(?:\s|$)/i.test(trimmed) || (cmdQuery !== null && /^\/[\w-]*$/.test(trimmed));
    dismissSuggestions();
    const draft =
      trimmed.length > 0 && !isCommandText ? { initialText: raw, sourceDraft: raw } : undefined;
    onOpenSchedule(workspace.id, targetAgent.id, draft);
    return true;
  };

  const applyCommand = (cmdName: string) => {
    if (cmdName === SCHEDULE_COMMAND.name && openSchedule("command")) return;
    replaceComposerText(`/${cmdName} `);
  };

  const sendFromComposer = () => {
    if (
      textareaRef.current?.value.trim() === `/${SCHEDULE_COMMAND.name}` &&
      openSchedule("command")
    )
      return;
    void handleSend();
  };

  const applyMention = useCallback(
    (agentName: string) => {
      const val = textareaRef.current?.value ?? "";
      const atIdx = val.lastIndexOf("@");
      if (atIdx !== -1) {
        replaceComposerText(val.slice(0, atIdx) + `@${agentName} `);
      }
      setMentionQuery(null);
      textareaRef.current?.focus();
    },
    [replaceComposerText, textareaRef],
  );

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    appendImages(Array.from(e.target.files ?? []).filter((f) => f.type.startsWith("image/")));
    e.target.value = "";
  };

  const canSend = hasInput || pendingImages.length > 0;
  const showPrimary = !targetBusy || canSend || sending || uploading;
  const primaryLabel = uploading ? tr("uploading") : targetBusy ? tr("queue") : tr("send");

  const handleKeyDown = (e: KeyboardEvent) => {
    if (isImeKeyEvent(e, composingRef.current, compositionEndTsRef.current)) return;
    if (chooseSuggestion(e, filteredCmds, cmdIdx, setCmdIdx, applyCommand, () => setCmdQuery(null)))
      return;
    if (
      chooseSuggestion(e, mentionAgents, mentionIdx, setMentionIdx, applyMention, () =>
        setMentionQuery(null),
      )
    )
      return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendFromComposer();
    }
  };

  const handleTextareaChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.target;
    const val = el.value;
    recordTextEdit(val);

    fitComposer(el);

    const before = val.slice(0, el.selectionStart);

    const atMatch = before.match(/@(\w*)$/);
    if (atMatch) {
      setMentionQuery(atMatch[1]);
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
    }

    const cmdMatch = val.match(/^\/([\w-]*)$/);
    if (cmdMatch) {
      setCmdQuery(cmdMatch[1]);
      setCmdIdx(0);
    } else {
      setCmdQuery(null);
    }
  };

  return (
    <div className="input-area">
      <div className="composer-overlays">
        {toasts}
        {showJumpToLatest && (
          <button
            type="button"
            className="jump-latest"
            {...telemetryTarget("chat.jump_latest")}
            onClick={onJumpToLatest}
          >
            {tr("jumpToLatest")}
          </button>
        )}
      </div>
      {quotedMsg &&
        (() => {
          const canJump = (quotedMsg.wsId ?? workspace.id) === workspace.id;
          const QuotePreview = canJump ? "button" : "div";
          const author =
            quoteAgent?.name ?? (quotedMsg.from ? originLabel(quotedMsg.from) : tr("userFallback"));
          const preview =
            quotedMsg.content.slice(0, 100) + (quotedMsg.content.length > 100 ? "..." : "");
          return (
            <div className="quote-bar">
              <QuotePreview
                className="quote-bar-content"
                {...(canJump && {
                  type: "button" as const,
                  title: tr("jumpQuoted"),
                  ...telemetryTarget("chat.quote_jump"),
                  "aria-label": tr("jumpQuotedFrom", { author, preview }),
                  onClick: () => onJumpToMessage(quotedMsg.id),
                })}
              >
                <span className="quote-bar-agent">
                  {quoteAgent ? (
                    <AgentAvatar agent={quoteAgent} size={16} />
                  ) : quotedMsg.from ? (
                    "◆"
                  ) : (
                    <Icon name="agents" />
                  )}{" "}
                  {author}
                </span>
                <span className="quote-bar-preview">{preview}</span>
              </QuotePreview>
              <button
                type="button"
                className="quote-bar-close"
                title={tr("removeQuote")}
                onClick={removeQuote}
              >
                ✕
              </button>
            </div>
          );
        })()}
      {cmdQuery !== null && filteredCmds.length > 0 && (
        <div className="command-popup" role="listbox" aria-label="Commands">
          {filteredCmds.map((cmd, i) => (
            <div
              key={`${cmd.source ?? "unknown"}:${cmd.name}:${i}`}
              role="option"
              aria-selected={i === cmdIdx}
              className={`command-item ${i === cmdIdx ? "active" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyCommand(cmd.name)}
            >
              <span className="command-name">/{cmd.name}</span>
              {cmd.source && <span className="command-source">{cmd.source}</span>}
              {cmd.argumentHint && <span className="command-hint">{cmd.argumentHint}</span>}
              <span className="command-desc">{cmd.description}</span>
            </div>
          ))}
        </div>
      )}
      {mentionQuery !== null && mentionAgents.length > 0 && (
        <div className="mention-popup" role="listbox" aria-label="Mention agent">
          {mentionAgents.map((a, i) => (
            <div
              key={a.id}
              role="option"
              aria-selected={i === mentionIdx}
              className={`mention-item ${i === mentionIdx ? "active" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyMention(a.name)}
            >
              <AgentAvatar agent={a} size={20} />
              <span className="clip mention-name">{a.name}</span>
              <span className="clip mention-model">{shortModel(a.model)}</span>
            </div>
          ))}
        </div>
      )}
      {pendingImages.length > 0 && (
        <div className="image-preview-strip">
          {pendingImages.map((img, i) => (
            <div key={i} className="image-preview-item">
              <img src={img.preview} alt={img.uploaded?.name ?? img.file?.name ?? ""} />
              <button
                type="button"
                className="image-preview-remove"
                aria-label="Remove image"
                title="Remove image"
                onClick={() => removePendingImage(i)}
              >
                &times;
              </button>
            </div>
          ))}
        </div>
      )}
      <ExtensionUi
        workspace={workspace}
        ui={extensionUi}
        placement="aboveEditor"
        dismiss={client.dismissNotice}
      />
      {roomSendLabel && (
        <div className="room-composer-meta">
          <span title={roomSendLabel}>{roomSendLabel}</span>
          <button
            type="button"
            className="btn-inline"
            disabled={projectSealed}
            onClick={() =>
              setDiscussionRounds(discussionRounds === 0 ? 1 : discussionRounds === 1 ? 2 : 0)
            }
          >
            {tr(
              discussionRounds === 0
                ? "noCrossReview"
                : discussionRounds === 1
                  ? "crossReviewOne"
                  : "crossReviewTwo",
            )}
          </button>
        </div>
      )}
      <div className="input-row">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={handleFileSelect}
        />
        <button
          className="btn-attach"
          onClick={() => fileInputRef.current?.click()}
          disabled={!hasAgents || projectSealed}
          title={tr("attachImage")}
          aria-label={tr("attachImage")}
        >
          <Icon name="attach" />
        </button>
        {scheduleAvailable && (
          <button
            type="button"
            className="btn-schedule"
            onClick={() => openSchedule("button")}
            title={tr("scheduleTooltip")}
            aria-label={tr("scheduleTitle")}
          >
            <Icon name="clock" />
          </button>
        )}
        <TargetAgentSelect
          key={`target-${workspace.id}`}
          agents={workspace.agents}
          effectiveAgent={targetState.effectiveAgent}
          lockedAgent={targetState.lockedAgent}
          isMentionOverride={targetState.isMentionOverride}
          disabled={!hasAgents || projectSealed}
          onSelectTarget={handleSelectTarget}
        />
        <textarea
          ref={textareaRef}
          className="chat-input"
          name="chat-message"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={handleTextareaChange}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            compositionEndTsRef.current = e.timeStamp;
          }}
          onPaste={(e) => {
            const imgs = extractImageFiles(e.clipboardData);
            if (imgs.length === 0) return;
            e.preventDefault();
            appendImages(imgs);
          }}
          disabled={!hasAgents || projectSealed}
          placeholder={
            projectSealed
              ? tr("projectSealed")
              : window.matchMedia?.(PHONE).matches
                ? agents.length > 1
                  ? tr("messageOrMention")
                  : tr("messageOrCommands")
                : agents.length > 1
                  ? tr("typeCommandsMention")
                  : tr("typeCommandsSend")
          }
          rows={1}
        />
        {!!visibleSchedules?.length && (
          <SchedulePopover
            key={`schedules:${workspace.id}`}
            schedules={visibleSchedules}
            agents={agents}
            disabled={!connected || projectSealed}
            onAction={(type, id) => {
              if (!client.actOnSchedule(type, workspace.id, id)) {
                client.showError(tr("reconnectRetry"));
              }
            }}
          />
        )}
        {!projectSealed && (
          <StopControl
            key={workspace.id}
            busyAgents={stoppableAgents}
            onStop={(agentIds) => client.interrupt(workspace.id, agentIds)}
          />
        )}
        {showPrimary && (
          <button
            className="btn-primary-slot"
            onClick={sendFromComposer}
            disabled={!canSend || !hasAgents || sending || uploading || projectSealed}
            aria-busy={sending || uploading || undefined}
            aria-label={primaryLabel}
            title={
              roomSendLabel ??
              (targetBusy && targetAgent
                ? tr("busyNext", { name: targetAgent.name })
                : targetAgent && agents.length > 1
                  ? tr("sendTo", { name: targetAgent.name })
                  : tr("send"))
            }
          >
            <span className="btn-text">{primaryLabel}</span>
            <span className="btn-icon" aria-hidden="true">
              <Icon name={uploading ? "pending" : targetBusy ? "queue" : "up"} />
            </span>
          </button>
        )}
      </div>
      <ExtensionUi
        workspace={workspace}
        ui={extensionUi}
        placement="belowEditor"
        dismiss={client.dismissNotice}
      />
    </div>
  );
});
