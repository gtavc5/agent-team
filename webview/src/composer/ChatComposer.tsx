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
import { clipAsidePreview, type CommandInfo, type Workspace } from "../domain/client";
import {
  useAgentCommands,
  useAside,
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
import { AgentAvatar, Avatar } from "../workspace/avatar";
import { shortModel, usableModels } from "../workspace/models";
import { AsideModelList } from "./AsideModelList";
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

function chooseSuggestion<T extends { name: string }>(
  event: KeyboardEvent,
  options: readonly T[],
  index: number,
  setIndex: (update: (index: number) => number) => void,
  select: (option: T) => void,
  dismiss: () => void,
): boolean {
  if (!options.length) return false;
  const { key } = event;
  if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(key)) return false;
  event.preventDefault();
  if (key === "Escape") dismiss();
  else if (key === "Tab" || key === "Enter") select(options[index] ?? options[0]);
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
  activeAside?: Workspace;
  onExitAsideScope?: () => void;
  onSelectAsideAgent?: (agentId: string | null) => void;
  onFocusMainComposer?: () => void;
}

type MentionCandidate = {
  key: string;
  name: string;
  insertText?: string;
  avatar: string;
  color: string;
  model?: string;
};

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
  activeAside: activeAsideProp,
  onExitAsideScope,
  onSelectAsideAgent,
  onFocusMainComposer,
}: ChatComposerProps) {
  const client = useServerClient();
  const tr = useT();
  const { connected } = useConnectionStatus();
  const extensionUi = useServerSelector((s) => s.extensionUi);
  const presets = useServerSelector((s) => s.presets);
  const models = useServerSelector((s) => s.models);
  const codexAuth = useServerSelector((s) => s.codexAuth);
  const {
    quotedMsg,
    pendingImages,
    targetState,
    discussionRounds,
    mentionTarget,
    hasInput,
    sending,
    uploading,
    asideScope,
  } = useComposerDraftState(draftStore);
  const storeAside = useAside(asideScope?.kind === "live" ? asideScope.asideId : null);
  const resolvedAside = activeAsideProp ?? storeAside;
  const isDraftAside =
    !!asideScope && asideScope.kind === "draft" && asideScope.parentWorkspaceId === workspace.id;
  const isLiveAside =
    !!asideScope &&
    asideScope.kind === "live" &&
    !!resolvedAside &&
    asideScope.parentWorkspaceId === workspace.id;
  const inAsideScope = isDraftAside || isLiveAside;
  const asideFrozen = isLiveAside && !!resolvedAside?.aside?.promoted;
  const anchorMessageId = isDraftAside
    ? asideScope.anchorMessageId
    : isLiveAside
      ? resolvedAside?.aside?.anchorMessageId
      : undefined;
  const {
    textareaRef,
    recordTextEdit,
    replaceComposerText,
    removeQuote,
    removeQuoteSource,
    appendImages,
    removePendingImage,
    handleSend,
  } = draftStore;
  const handleExitAsideScope = useCallback(() => {
    if (onExitAsideScope) onExitAsideScope();
    else draftStore.exitAsideScope();
    onFocusMainComposer?.();
  }, [onExitAsideScope, draftStore, onFocusMainComposer]);
  const selectAsideAgent = onSelectAsideAgent ?? draftStore.setAsideTargetAgent;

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
      ? ([...s.workspaces, ...s.asides]
          .find((ws) => ws.id === quoteWsId)
          ?.agents.find((a) => a.id === quoteAgentId) ?? undefined)
      : undefined,
  );

  const stopTargetWs = isLiveAside && resolvedAside ? resolvedAside : workspace;
  const agents = isLiveAside && resolvedAside ? resolvedAside.agents : workspace.agents;
  const hasAgents = isDraftAside ? true : agents.length > 0;
  const selectedAsideAgent =
    isLiveAside && asideScope.kind === "live" && asideScope.targetAgentId
      ? (agents.find((a) => a.id === asideScope.targetAgentId) ?? null)
      : null;
  const { effectiveAgent: mainTargetAgent, targetAgents: mainTargetAgents } = targetState;
  const targetAgent = isDraftAside
    ? null
    : inAsideScope
      ? selectedAsideAgent ||
        (mentionTarget &&
          agents.find((a) => a.name.toLowerCase() === mentionTarget.toLowerCase())) ||
        agents.find((a) => a.isDefault) ||
        agents[0] ||
        null
      : mainTargetAgent;
  const targetAgents = inAsideScope ? (targetAgent ? [targetAgent] : []) : mainTargetAgents;
  const multiTarget = !inAsideScope && targetAgents.length > 1;
  const targetBusy = inAsideScope
    ? !!targetAgent && agentQueues(targetAgent)
    : targetAgents.length > 0 && targetAgents.every(agentQueues);
  const roomSendLabel = multiTarget
    ? tr("sendTo", { name: targetAgents.map((agent) => agent.name).join(tr("roomNameSeparator")) })
    : undefined;
  const stoppableAgents =
    connected && !isDraftAside
      ? agents.filter(
          (a) =>
            a.networkWaiting ||
            a.retryPending ||
            agentQueues(a) ||
            (a.busy && a.lastStreamAt != null),
        )
      : [];

  const commands = useAgentCommands(workspace.id, targetAgent?.id);
  const mentionCandidates: MentionCandidate[] = (() => {
    if (mentionQuery === null) return [];
    if (!inAsideScope) {
      return agents.map((a) => ({
        key: a.id,
        name: a.name,
        avatar: a.avatar,
        color: a.color,
        model: a.model,
      }));
    }
    const seenNames = new Set<string>();
    const seenModels = new Set<string>();
    const list: MentionCandidate[] = [];
    if (isLiveAside && resolvedAside) {
      for (const a of resolvedAside.agents) {
        const k = a.name.trim().toLowerCase();
        if (!k || seenNames.has(k)) continue;
        seenNames.add(k);
        if (a.model) seenModels.add(a.model);
        list.push({ key: a.id, name: a.name, avatar: a.avatar, color: a.color, model: a.model });
      }
    }
    for (const a of workspace.agents) {
      const k = a.name.trim().toLowerCase();
      if (!k || seenNames.has(k)) continue;
      seenNames.add(k);
      if (a.model) seenModels.add(a.model);
      list.push({
        key: `parent:${a.id}`,
        name: a.name,
        avatar: a.avatar,
        color: a.color,
        model: a.model,
      });
    }
    for (const p of presets) {
      const k = p.name.trim().toLowerCase();
      if (!k || seenNames.has(k)) continue;
      seenNames.add(k);
      if (p.model) seenModels.add(p.model);
      list.push({
        key: `preset:${p.name}`,
        name: p.name,
        avatar: p.avatar,
        color: p.color,
        model: p.model,
      });
    }
    for (const m of usableModels(models, codexAuth)) {
      if (seenModels.has(m.id)) continue;
      seenModels.add(m.id);
      const label = shortModel(m.id);
      list.push({
        key: `model:${m.id}`,
        name: label,
        insertText: label.replace(/\s+/g, "-"),
        avatar: "",
        color: "var(--border-strong)",
        model: m.id,
      });
    }
    return list;
  })();
  const mentionAgents = mentionCandidates.filter((a) => {
    if (mentionQuery === null) return false;
    if (mentionQuery === "") return true;
    const q = mentionQuery.toLowerCase();
    if (!inAsideScope) return a.name.toLowerCase().startsWith(q);
    return (
      a.name.toLowerCase().includes(q) ||
      (a.model
        ? shortModel(a.model).toLowerCase().includes(q) || a.model.toLowerCase().includes(q)
        : false)
    );
  });

  const scheduleAvailable =
    !inAsideScope && workspace.archivedAt == null && !!targetAgent && !projectSealed;
  const visibleSchedules = !inAsideScope
    ? workspace.schedules?.filter(
        ({ status }) => status === "scheduled" || status === "due_waiting" || status === "missed",
      )
    : undefined;
  const composerCommands = inAsideScope
    ? []
    : scheduleAvailable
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
    (candidate: MentionCandidate) => {
      const token = candidate.insertText ?? candidate.name;
      const val = textareaRef.current?.value ?? "";
      const atIdx = val.lastIndexOf("@");
      if (atIdx !== -1) {
        replaceComposerText(val.slice(0, atIdx) + `@${token} `);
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

  const hasDraftPicks =
    !isDraftAside || (asideScope?.kind === "draft" && asideScope.picks.length > 0);
  const canSend = (hasInput || (!inAsideScope && pendingImages.length > 0)) && hasDraftPicks;
  const showPrimary = !targetBusy || canSend || sending || uploading;
  const primaryLabel = uploading ? tr("uploading") : targetBusy ? tr("queue") : tr("send");

  const handleKeyDown = (e: KeyboardEvent) => {
    if (isImeKeyEvent(e, composingRef.current, compositionEndTsRef.current)) return;
    if (
      chooseSuggestion(
        e,
        filteredCmds,
        cmdIdx,
        setCmdIdx,
        (cmd) => applyCommand(cmd.name),
        () => setCmdQuery(null),
      )
    )
      return;
    if (
      chooseSuggestion(e, mentionAgents, mentionIdx, setMentionIdx, applyMention, () =>
        setMentionQuery(null),
      )
    )
      return;
    if (e.key === "Escape" && inAsideScope) {
      e.preventDefault();
      if (asideScope?.pickerOpen) {
        draftStore.setAsidePickerOpen(false);
      } else {
        handleExitAsideScope();
      }
      return;
    }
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

    const atMatch = before.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      if (inAsideScope && asideScope?.pickerOpen) {
        draftStore.setAsidePickerOpen(false);
      }
      setMentionQuery(atMatch[1]);
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
    }

    const cmdMatch = !inAsideScope ? val.match(/^\/([\w-]*)$/) : null;
    if (cmdMatch) {
      setCmdQuery(cmdMatch[1]);
      setCmdIdx(0);
    } else {
      setCmdQuery(null);
    }
  };

  const isBundledQuote = !inAsideScope && !!quotedMsg?.sources?.length;
  const isFusedDock = inAsideScope || isBundledQuote;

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
        !inAsideScope &&
        !isBundledQuote &&
        (() => {
          const canJump =
            (quotedMsg.wsId ?? workspace.id) === workspace.id ||
            Boolean(quotedMsg.asideId && quotedMsg.anchorMessageId);
          const jumpTargetId = quotedMsg.anchorMessageId ?? quotedMsg.id;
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
                  onClick: () => onJumpToMessage(jumpTargetId),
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
      {inAsideScope && asideScope && asideScope.pickerOpen && !asideFrozen && (
        <AsideModelList
          scope={asideScope}
          parentWorkspace={workspace}
          activeAside={isLiveAside ? resolvedAside : undefined}
          onToggleDraftPick={draftStore.toggleDraftPick}
          onUpdateDraftPick={draftStore.updateDraftPick}
          onClose={(reason) => {
            draftStore.setAsidePickerOpen(false);
            if (reason === "escape") textareaRef.current?.focus();
          }}
        />
      )}
      {mentionQuery !== null && mentionAgents.length > 0 && (
        <div className="mention-popup" role="listbox" aria-label="Mention agent">
          {mentionAgents.map((a, i) => (
            <div
              key={a.key}
              role="option"
              aria-selected={i === mentionIdx}
              className={`mention-item ${i === mentionIdx ? "active" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyMention(a)}
            >
              {a.avatar ? (
                <Avatar avatar={a.avatar} color={a.color} name={a.name} size={20} />
              ) : (
                <span className="aside-model-empty-circle" aria-hidden="true" />
              )}
              <span className="clip mention-name">{a.name}</span>
              <span className="clip mention-model">
                {a.model
                  ? shortModel(a.model) === a.name
                    ? a.model
                    : shortModel(a.model)
                  : "Invite"}
              </span>
            </div>
          ))}
        </div>
      )}
      {!inAsideScope && pendingImages.length > 0 && (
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
        workspace={stopTargetWs}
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
      <div
        className={`composer-dock${isFusedDock ? " fused" : ""}`}
        onKeyDown={(e) => {
          if (
            e.key === "Escape" &&
            inAsideScope &&
            !asideScope?.pickerOpen &&
            mentionQuery === null &&
            cmdQuery === null
          ) {
            e.preventDefault();
            handleExitAsideScope();
          }
        }}
      >
        {inAsideScope && asideScope && (
          <div className="aside-scope-strip" role="region" aria-label="Aside composer scope">
            <button
              type="button"
              className="aside-scope-jump"
              aria-label="Jump to anchored message"
              title="Jump to anchored message"
              disabled={!anchorMessageId}
              onClick={() => anchorMessageId && onJumpToMessage(anchorMessageId)}
            >
              ↳
            </button>
            <div className="aside-scope-chips">
              {isDraftAside
                ? asideScope.picks.map((pick) => (
                    <button
                      key={pick.model}
                      type="button"
                      className="aside-scope-chip"
                      title={`${pick.name} (${shortModel(pick.model)})`}
                      onClick={() => draftStore.setAsidePickerOpen(!asideScope.pickerOpen)}
                    >
                      <Avatar
                        avatar={pick.avatar}
                        color={pick.color}
                        name={pick.name}
                        size={18}
                        inline
                      />
                      <span className="aside-scope-chip-name">{shortModel(pick.model)}</span>
                    </button>
                  ))
                : resolvedAside!.agents.map((a) => {
                    const isSelected =
                      asideScope.kind === "live" && asideScope.targetAgentId === a.id;
                    const isStreaming = agentQueues(a) || (!!a.busy && a.lastStreamAt != null);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        className={`aside-scope-chip${isSelected ? " active" : ""}`}
                        aria-pressed={isSelected}
                        title={isSelected ? `Clear reply target ${a.name}` : `Reply to ${a.name}`}
                        onClick={() => selectAsideAgent(isSelected ? null : a.id)}
                      >
                        <AgentAvatar agent={a} size={18} inline />
                        <span className="aside-scope-chip-name">{shortModel(a.model)}</span>
                        {isStreaming && <span className="aside-scope-dot" aria-hidden="true" />}
                      </button>
                    );
                  })}
              {!asideFrozen && (
                <button
                  type="button"
                  className={`aside-scope-add${asideScope.pickerOpen ? " active" : ""}`}
                  aria-label="Add or remove models"
                  aria-expanded={asideScope.pickerOpen}
                  title="Add or remove models"
                  onClick={() => {
                    if (!asideScope.pickerOpen) dismissSuggestions();
                    draftStore.setAsidePickerOpen(!asideScope.pickerOpen);
                  }}
                >
                  <Icon name="plus" />
                </button>
              )}
            </div>
            <div className="aside-scope-actions">
              <kbd className="aside-scope-esc" aria-hidden="true">
                Esc
              </kbd>
              <button
                type="button"
                className="aside-scope-close"
                aria-label="Exit aside"
                title="Exit aside (Esc)"
                onClick={handleExitAsideScope}
              >
                ✕
              </button>
            </div>
          </div>
        )}
        {isBundledQuote && quotedMsg?.sources && (
          <div className="quote-bar-bundle" role="region" aria-label="Quoted aside conclusions">
            <div className="quote-bundle-head">
              <span className="quote-bundle-label">↩ Quoted from aside</span>
              <div className="quote-bundle-chips">
                {quotedMsg.sources.map((source) => (
                  <span key={source.messageId} className="quote-bundle-chip">
                    <Avatar
                      avatar={source.agentAvatar ?? source.agentName.slice(0, 1)}
                      color={source.agentColor ?? "var(--accent)"}
                      name={source.agentName}
                      size={16}
                      inline
                    />
                    <span className="quote-bundle-chip-name">{source.agentName}</span>
                    <button
                      type="button"
                      className="quote-bundle-chip-remove"
                      aria-label={`Remove ${source.agentName} from quote`}
                      title={`Remove ${source.agentName}`}
                      onClick={() => removeQuoteSource(source.messageId)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <button
                type="button"
                className="quote-bar-close"
                title={tr("removeQuote")}
                aria-label={tr("removeQuote")}
                onClick={removeQuote}
              >
                ✕
              </button>
            </div>
            <div className="quote-bundle-previews">
              {quotedMsg.sources.map((source) => (
                <div key={source.messageId} className="quote-bundle-preview">
                  <span className="quote-bundle-preview-author">{source.agentName}:</span>{" "}
                  <span className="quote-bundle-preview-text">
                    {clipAsidePreview(source.content, 120)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="input-row">
          {!inAsideScope && (
            <>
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
            </>
          )}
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
          {!inAsideScope && (
            <TargetAgentSelect
              key={`target-${workspace.id}`}
              agents={workspace.agents}
              effectiveAgent={targetState.effectiveAgent}
              lockedAgent={targetState.lockedAgent}
              isMentionOverride={targetState.isMentionOverride}
              disabled={!hasAgents || projectSealed}
              onSelectTarget={handleSelectTarget}
            />
          )}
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
              if (inAsideScope) return;
              const imgs = extractImageFiles(e.clipboardData);
              if (imgs.length === 0) return;
              e.preventDefault();
              appendImages(imgs);
            }}
            disabled={!hasAgents || projectSealed || asideFrozen}
            placeholder={
              projectSealed
                ? tr("projectSealed")
                : asideFrozen
                  ? "Aside is handed off (read-only)"
                  : isDraftAside
                    ? asideScope.picks.length === 0
                      ? "Pick a model above, then ask..."
                      : "Ask aside about this message..."
                    : isLiveAside
                      ? selectedAsideAgent
                        ? `Reply to ${selectedAsideAgent.name}...`
                        : "Ask aside, or @mention an advisor..."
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
              key={stopTargetWs.id}
              busyAgents={stoppableAgents}
              onStop={(agentIds) => client.interrupt(stopTargetWs.id, agentIds)}
            />
          )}
          {showPrimary && (
            <button
              className="btn-primary-slot"
              onClick={sendFromComposer}
              disabled={
                !canSend || !hasAgents || sending || uploading || projectSealed || asideFrozen
              }
              aria-busy={sending || uploading || undefined}
              aria-label={primaryLabel}
              title={
                isDraftAside
                  ? hasDraftPicks
                    ? tr("send")
                    : "Pick a model first"
                  : (roomSendLabel ??
                    (targetBusy && targetAgent
                      ? tr("busyNext", { name: targetAgent.name })
                      : targetAgent && agents.length > 1
                        ? tr("sendTo", { name: targetAgent.name })
                        : tr("send")))
              }
            >
              <span className="btn-text">{primaryLabel}</span>
              <span className="btn-icon" aria-hidden="true">
                <Icon name={uploading ? "pending" : targetBusy ? "queue" : "up"} />
              </span>
            </button>
          )}
        </div>
      </div>
      <ExtensionUi
        workspace={stopTargetWs}
        ui={extensionUi}
        placement="belowEditor"
        dismiss={client.dismissNotice}
      />
    </div>
  );
});
