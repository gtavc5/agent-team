import { t } from "../ui/i18n/chat";
import type { DiscussionRounds } from "../../../shared/room-targets";
import type { AgentInfo } from "../domain/client";
import { getDefaultAgent, clearConflictingMention, resolveTargetState } from "./targetRouting";
import type { RefObject } from "react";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";
import {
  clipAsidePreview,
  type AsideAdvisorSpec,
  type AsideQuoteSource,
  type AsideResult,
  type CancelQueuedOutcome,
  type Message,
  type MessageImage,
  type MessageOrigin,
  type MessageQuote,
  type SendOutcome,
} from "../domain/client";
import { fitComposer } from "../viewport/fitComposer";
import { uploadImage } from "./uploadImage";

export type PendingImage = {
  file: File | null;
  preview: string;
  uploaded: MessageImage | null;
};

export type QuotedComposerMessage = {
  id: string;
  wsId?: string;
  agentId: string | null;
  content: string;
  from?: MessageOrigin;
  sources?: AsideQuoteSource[];
  asideId?: string;
  anchorMessageId?: string;
  anchorPreview?: string;
};

export type DraftAsidePick = {
  model: string;
  name: string;
  avatar: string;
  color: string;
  effort?: string;
  carryForward: boolean;
};

export type AsideScope =
  | {
      kind: "draft";
      parentWorkspaceId: string;
      anchorMessageId: string;
      picks: DraftAsidePick[];
      pickerOpen: boolean;
    }
  | {
      kind: "live";
      parentWorkspaceId: string;
      asideId: string;
      targetAgentId: string | null;
      pickerOpen: boolean;
    };

export type ComposerDraftSnapshot = {
  quotedMsg: QuotedComposerMessage | null;
  pendingImages: PendingImage[];
  targetState: ReturnType<typeof resolveTargetState>;
  discussionRounds: DiscussionRounds;
  mentionTarget: string | null;
  hasInput: boolean;
  sending: boolean;
  uploading: boolean;
  asideScope: AsideScope | null;
};

export type ComposerDraftContext = {
  agents?: AgentInfo[];
  workspaceId: string | null;
  selectedWsId: RefObject<string | null>;
  hasComposer: boolean;
  sealed: boolean;
  sendMessage: (
    wsId: string,
    content: string,
    target?: string,
    images?: MessageImage[],
    quote?: MessageQuote,
    source?: "composer",
    discussionRounds?: DiscussionRounds,
  ) => Promise<SendOutcome>;
  sendAside?: (params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
    advisors?: AsideAdvisorSpec[];
    targetAgentIds?: string[];
  }) => Promise<AsideResult>;
  getAsideAnchorMessageId?: (asideId: string) => string | undefined;
  cancelQueued: (wsId: string, messageId: string) => Promise<CancelQueuedOutcome>;
  showError: (message: string) => void;
  setNotice: (notice: string) => void;
  dismissSuggestions: () => void;
};

type ComposerDraft = {
  text: string;
  quote: QuotedComposerMessage | null;
  images: PendingImage[];
  target: string | null;
  rounds?: DiscussionRounds;
};
type VersionedDraft = ComposerDraft & { revision: number };

const EMPTY_AGENTS: AgentInfo[] = [];
const EMPTY_DRAFT: ComposerDraft = { text: "", quote: null, images: [], target: null };

// A cancelled queue entry already has an admitted recipient; the persistent
// workspace lock resumes only after this restored draft is sent or edited.
function draftRouting(agents: AgentInfo[], lock: string | undefined, draft: ComposerDraft) {
  if (!draft.target) return resolveTargetState(agents, lock, draft.text);
  const recovered = agents.find((a) => a.id === draft.target || a.name === draft.target);
  return { ...resolveTargetState(agents, recovered?.id, ""), sendTarget: draft.target };
}

function asideDraftKey(asideId: string): string {
  return `aside:${asideId}`;
}

function draftAsideKey(parentWorkspaceId: string, anchorMessageId: string): string {
  return `aside-draft:${parentWorkspaceId}:${anchorMessageId}`;
}

function scopeDraftKey(scope: AsideScope): string {
  return scope.kind === "draft"
    ? draftAsideKey(scope.parentWorkspaceId, scope.anchorMessageId)
    : asideDraftKey(scope.asideId);
}

function isCoarseTouch(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: none), (pointer: coarse)").matches
  );
}

function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return (
    a.text === b.text &&
    a.target === b.target &&
    a.rounds === b.rounds &&
    a.quote === b.quote &&
    a.images.length === b.images.length &&
    a.images.every((image, index) => image === b.images[index])
  );
}

export class ComposerDraftStore {
  readonly textareaRef = { current: null as HTMLTextAreaElement | null };

  private readonly locks = new Map<string, string>();
  private readonly drafts = new Map<string, VersionedDraft>();
  private readonly recoveredDrafts = new Map<string, ComposerDraft>();
  private readonly listeners = new Set<() => void>();
  private activeQuote: QuotedComposerMessage | null = null;
  private asideScope: AsideScope | null = null;
  private revision = 0;
  private focusOnOpen: string | null = null;
  private visibleDraft = EMPTY_DRAFT;
  private sending = false;
  private uploading = false;
  private snapshot: ComposerDraftSnapshot;

  constructor(private context: ComposerDraftContext) {
    this.snapshot = this.readSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ComposerDraftSnapshot => this.snapshot;

  syncContext(ctx: ComposerDraftContext): void {
    this.context = ctx;
    if (this.asideScope && ctx.workspaceId !== this.asideScope.parentWorkspaceId) {
      this.asideScope = null;
      const key = this.activeDraftKey();
      this.visibleDraft = key ? (this.drafts.get(key) ?? EMPTY_DRAFT) : EMPTY_DRAFT;
      this.snapshot = this.readSnapshot();
    }
  }

  private activeDraftKey(): string | null {
    const { workspaceId } = this.context;
    if (!workspaceId) return null;
    if (this.asideScope && this.asideScope.parentWorkspaceId === workspaceId) {
      return scopeDraftKey(this.asideScope);
    }
    return workspaceId;
  }

  private readSnapshot(): ComposerDraftSnapshot {
    const inAside =
      !!this.asideScope && this.asideScope.parentWorkspaceId === this.context.workspaceId;
    return {
      quotedMsg: inAside ? null : (this.activeQuote ?? this.visibleDraft.quote),
      pendingImages: inAside ? [] : this.visibleDraft.images,
      targetState: this.routing(this.visibleDraft),
      discussionRounds: this.visibleDraft.rounds ?? 0,
      mentionTarget: this.visibleDraft.text.match(/(?:^|\s)@(\S+)/)?.[1] ?? null,
      hasInput: this.visibleDraft.text.trim().length > 0,
      sending: this.sending,
      uploading: this.uploading,
      asideScope: inAside ? this.asideScope : null,
    };
  }

  private routing(draft: ComposerDraft) {
    return draftRouting(
      this.context.agents ?? EMPTY_AGENTS,
      this.locks.get(this.context.workspaceId ?? ""),
      draft,
    );
  }
  publishSnapshot(): void {
    const next = this.readSnapshot();
    const previous = this.snapshot;
    if (
      next.quotedMsg === previous.quotedMsg &&
      next.pendingImages === previous.pendingImages &&
      next.discussionRounds === previous.discussionRounds &&
      next.targetState.effectiveAgent === previous.targetState.effectiveAgent &&
      next.targetState.lockedAgent === previous.targetState.lockedAgent &&
      next.targetState.mentionedAgent === previous.targetState.mentionedAgent &&
      next.targetState.targetAgents.length === previous.targetState.targetAgents.length &&
      next.targetState.targetAgents.every(
        (agent, i) => agent === previous.targetState.targetAgents[i],
      ) &&
      next.mentionTarget === previous.mentionTarget &&
      next.hasInput === previous.hasInput &&
      next.sending === previous.sending &&
      next.uploading === previous.uploading &&
      next.asideScope === previous.asideScope
    )
      return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  // Commit in the input action, not a React effect: an ack may arrive in the
  // same batch as a field edit or a workspace switch.
  private storeDraft(
    wsId: string,
    draft: ComposerDraft,
    activeQuoteEdited = false,
  ): VersionedDraft {
    if (
      draft.rounds &&
      this.context.workspaceId === wsId &&
      this.routing(draft).targetAgents.length < 2
    )
      draft = { ...draft, rounds: 0 };
    const previous = this.drafts.get(wsId);
    if (!activeQuoteEdited && previous && sameDraft(previous, draft)) return previous;
    const stored = { ...draft, revision: ++this.revision };
    this.drafts.set(wsId, stored);
    const { workspaceId, selectedWsId } = this.context;
    if (this.activeDraftKey() === wsId && selectedWsId.current === workspaceId) {
      this.visibleDraft = stored;
    }
    return stored;
  }

  private captureDraft(wsId: string): VersionedDraft {
    return this.drafts.get(wsId) ?? this.storeDraft(wsId, EMPTY_DRAFT);
  }

  private presentDraft(draft: ComposerDraft, focus: boolean): void {
    this.visibleDraft = draft;
    this.context.dismissSuggestions();
    const input = this.textareaRef.current;
    if (!input) return;
    input.value = draft.text;
    fitComposer(input);
    if (focus) {
      input.focus();
      input.setSelectionRange(draft.text.length, draft.text.length);
    }
  }

  private applyDraft(wsId: string, draft: ComposerDraft, focus = false): void {
    const stored = this.storeDraft(wsId, draft);
    const { workspaceId, selectedWsId } = this.context;
    if (this.activeDraftKey() === wsId && selectedWsId.current === workspaceId) {
      this.presentDraft(stored, focus);
    } else if (focus && selectedWsId.current === wsId && workspaceId !== wsId) {
      this.focusOnOpen = wsId;
    }
  }

  presentActiveDraft(): void {
    const { hasComposer } = this.context;
    const key = this.activeDraftKey();
    if (!key || !hasComposer) return;
    const focus = this.focusOnOpen === key;
    this.focusOnOpen = null;
    this.presentDraft(this.captureDraft(key), focus);
    this.publishSnapshot();
  }

  private stashCurrentDraft(parentWorkspaceId: string): void {
    if (this.context.workspaceId === parentWorkspaceId && this.textareaRef.current) {
      const currentKey = this.activeDraftKey();
      if (currentKey && !this.drafts.has(currentKey)) {
        this.storeDraft(currentKey, { ...EMPTY_DRAFT, text: this.textareaRef.current.value });
      }
    }
  }

  enterDraftAsideScope = (parentWorkspaceId: string, anchorMessageId: string): void => {
    this.stashCurrentDraft(parentWorkspaceId);
    this.asideScope = {
      kind: "draft",
      parentWorkspaceId,
      anchorMessageId,
      picks: [],
      pickerOpen: true,
    };
    const key = draftAsideKey(parentWorkspaceId, anchorMessageId);
    const draft = this.captureDraft(key);
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      const touch = isCoarseTouch();
      if (
        touch &&
        typeof document !== "undefined" &&
        document.activeElement === this.textareaRef.current
      ) {
        this.textareaRef.current?.blur();
      }
      this.presentDraft(draft, !touch);
    }
    this.publishSnapshot();
  };

  toggleDraftPick = (pick: DraftAsidePick): void => {
    if (this.asideScope?.kind !== "draft") return;
    const exists = this.asideScope.picks.some((p) => p.model === pick.model);
    const picks = exists
      ? this.asideScope.picks.filter((p) => p.model !== pick.model)
      : [...this.asideScope.picks, pick];
    this.asideScope = { ...this.asideScope, picks };
    this.publishSnapshot();
  };

  updateDraftPick = (model: string, patch: Partial<DraftAsidePick>): void => {
    if (this.asideScope?.kind !== "draft") return;
    let changed = false;
    const picks = this.asideScope.picks.map((p) => {
      if (p.model !== model) return p;
      changed = true;
      return { ...p, ...patch };
    });
    if (!changed) return;
    this.asideScope = { ...this.asideScope, picks };
    this.publishSnapshot();
  };

  setAsidePickerOpen = (open: boolean): void => {
    if (!this.asideScope || this.asideScope.pickerOpen === open) return;
    this.asideScope = { ...this.asideScope, pickerOpen: open };
    if (
      open &&
      isCoarseTouch() &&
      typeof document !== "undefined" &&
      document.activeElement === this.textareaRef.current
    ) {
      this.textareaRef.current?.blur();
    }
    this.publishSnapshot();
  };

  enterAsideScope = (
    parentWorkspaceId: string,
    asideId: string,
    targetAgentId: string | null = null,
  ): void => {
    this.stashCurrentDraft(parentWorkspaceId);
    this.asideScope = {
      kind: "live",
      parentWorkspaceId,
      asideId,
      targetAgentId,
      pickerOpen: false,
    };
    const key = asideDraftKey(asideId);
    const asideDraft = this.captureDraft(key);
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(asideDraft, true);
    }
    this.publishSnapshot();
  };

  setAsideTargetAgent = (agentId: string | null): void => {
    if (this.asideScope?.kind !== "live" || this.asideScope.targetAgentId === agentId) return;
    this.asideScope = { ...this.asideScope, targetAgentId: agentId };
    this.publishSnapshot();
  };

  exitAsideScope = (): void => {
    if (!this.asideScope) return;
    const { parentWorkspaceId } = this.asideScope;
    this.asideScope = null;
    const mainDraft = this.captureDraft(parentWorkspaceId);
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(mainDraft, true);
    }
    this.publishSnapshot();
  };

  recordTextEdit = (text: string): void => {
    const key = this.activeDraftKey();
    if (!key) return;
    this.storeDraft(key, { ...this.captureDraft(key), text, target: null });
    this.publishSnapshot();
  };

  replaceComposerText = (text: string): void => {
    const key = this.activeDraftKey();
    if (!key) return;
    this.applyDraft(key, { ...this.captureDraft(key), text, target: null }, true);
    this.publishSnapshot();
  };

  clearTextIfMatches = (wsId: string, expectedText: string): boolean => {
    const current = this.drafts.get(wsId);
    if (!current || current.text !== expectedText) return false;
    this.applyDraft(wsId, { ...current, text: "", target: null }, false);
    this.publishSnapshot();
    return true;
  };

  appendTextForWorkspace = (wsId: string, append: (text: string) => string): void => {
    const draft = this.captureDraft(wsId);
    const text = append(draft.text);
    if (wsId === this.activeDraftKey()) this.replaceComposerText(text);
    else {
      this.storeDraft(wsId, { ...draft, text });
      this.focusOnOpen = wsId;
    }
  };

  handleQuote = (msg: Message): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const { id, agentId, content, from } = msg;
    this.activeQuote = { id, wsId, agentId, content, from };
    // The quote travels, but editing it is a newer edit in this workspace.
    this.storeDraft(wsId, this.captureDraft(wsId), true);
    this.publishSnapshot();
  };

  setDiscussionRounds = (rounds: DiscussionRounds) => {
    const id = this.context.workspaceId;
    if (!id || this.context.sealed) return;
    this.storeDraft(id, { ...this.captureDraft(id), rounds });
    this.publishSnapshot();
  };
  handleSelectTarget = (id: string | null) => {
    const { workspaceId, agents = EMPTY_AGENTS, sealed } = this.context;
    if (!workspaceId || sealed) return;
    if (id) this.locks.set(workspaceId, id);
    else this.locks.delete(workspaceId);
    const chosen = agents.find((a) => a.id === id) ?? getDefaultAgent(agents);
    const draft = this.captureDraft(workspaceId);
    if (chosen) {
      const text = clearConflictingMention(draft.text, chosen, agents);
      if (text !== draft.text || draft.target) this.replaceComposerText(text);
    }
    this.publishSnapshot();
    this.textareaRef.current?.focus();
  };
  handleMentionAgent = (agent: AgentInfo) => {
    const agents = this.context.agents ?? EMPTY_AGENTS;
    if (agents.some((a) => a.id === agent.id))
      this.handleSelectTarget(getDefaultAgent(agents)?.id === agent.id ? null : agent.id);
  };

  handleAsideSingleQuote = (opts: {
    parentWorkspaceId: string;
    asideId: string;
    anchorMessageId: string;
    msg: Message;
  }): void => {
    this.activeQuote = {
      id: opts.msg.id,
      wsId: opts.asideId,
      agentId: opts.msg.agentId,
      content: opts.msg.content,
      from: opts.msg.from,
      asideId: opts.asideId,
      anchorMessageId: opts.anchorMessageId,
    };
    if (this.asideScope) {
      this.asideScope = null;
    }
    const mainDraft = this.captureDraft(opts.parentWorkspaceId);
    if (this.context.workspaceId === opts.parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(mainDraft, true);
    }
    this.storeDraft(opts.parentWorkspaceId, mainDraft, true);
    this.publishSnapshot();
  };

  handleAsideBundleQuote = (opts: {
    parentWorkspaceId: string;
    asideId: string;
    anchorMessageId: string;
    anchorPreview: string;
    sources: AsideQuoteSource[];
  }): void => {
    if (!opts.sources.length) return;
    const first = opts.sources[0];
    const content = opts.sources
      .map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 100)}`)
      .join(" · ");
    this.activeQuote = {
      id: first.messageId,
      wsId: opts.asideId,
      agentId: first.agentId,
      content,
      sources: opts.sources,
      asideId: opts.asideId,
      anchorMessageId: opts.anchorMessageId,
      anchorPreview: opts.anchorPreview,
    };
    if (this.asideScope) {
      this.asideScope = null;
    }
    const mainDraft = this.captureDraft(opts.parentWorkspaceId);
    if (this.context.workspaceId === opts.parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(mainDraft, true);
    }
    this.storeDraft(opts.parentWorkspaceId, mainDraft, true);
    this.publishSnapshot();
  };

  removeQuoteSource = (messageId: string): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const draft = this.captureDraft(wsId);
    const target = this.activeQuote ?? draft.quote;
    if (!target?.sources?.length) return;
    const remaining = target.sources.filter((s) => s.messageId !== messageId);
    if (remaining.length === target.sources.length) return;
    if (remaining.length === 0) {
      this.removeQuote();
      return;
    }
    const first = remaining[0];
    const updated: QuotedComposerMessage = {
      ...target,
      id: first.messageId,
      agentId: first.agentId,
      sources: remaining,
      content: remaining
        .map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 100)}`)
        .join(" · "),
    };
    if (this.activeQuote) {
      this.activeQuote = updated;
      this.storeDraft(wsId, draft, true);
    } else {
      this.storeDraft(wsId, { ...draft, quote: updated });
    }
    this.publishSnapshot();
  };
  removeQuote = (): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const draft = this.captureDraft(wsId);
    if (this.activeQuote) {
      this.activeQuote = null;
      this.storeDraft(wsId, draft, true);
    } else this.storeDraft(wsId, { ...draft, quote: null });
    this.publishSnapshot();
  };

  appendImages = (files: File[]): void => {
    const wsId = this.context.workspaceId;
    if (!wsId || !files.length) return;
    const draft = this.captureDraft(wsId);
    const previews = files.map((file) => ({
      file,
      preview: URL.createObjectURL(file),
      uploaded: null,
    }));
    this.storeDraft(wsId, { ...draft, images: [...draft.images, ...previews] });
    this.publishSnapshot();
  };

  removePendingImage = (index: number): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    const draft = this.captureDraft(wsId);
    const image = draft.images[index];
    if (!image) return;
    this.storeDraft(wsId, { ...draft, images: draft.images.filter((_, i) => i !== index) });
    if (image.file) URL.revokeObjectURL(image.preview);
    this.publishSnapshot();
  };

  composerHasDraft = (): boolean => {
    const wsId = this.context.workspaceId;
    if (!wsId) return false;
    const draft = this.drafts.get(wsId);
    const asideDraft =
      this.asideScope && this.asideScope.parentWorkspaceId === wsId
        ? this.drafts.get(scopeDraftKey(this.asideScope))
        : undefined;
    return !!(
      this.activeQuote ||
      draft?.text.trim() ||
      draft?.quote ||
      draft?.images.length ||
      asideDraft?.text.trim()
    );
  };

  onCancelQueued = (message: Message): void => {
    const { workspaceId: wsId, cancelQueued, showError, setNotice } = this.context;
    if (!wsId) return;
    const authorized = this.captureDraft(wsId);
    const authorizedQuote = this.activeQuote;
    void cancelQueued(wsId, message.id).then((outcome) => {
      let cancelled: Message | undefined;
      if (outcome.kind === "cancelled") cancelled = outcome.message;
      else if (outcome.kind === "unknown") {
        if (outcome.removed) cancelled = message;
        else {
          showError(t("queueCancelUnconfirmed"));
          return;
        }
      } else return;
      if (!cancelled || !canRestoreQueuedDraft(cancelled)) return;

      const recovered: ComposerDraft = {
        text: cancelled.content,
        quote: cancelled.quote
          ? {
              id: cancelled.quote.messageId,
              wsId: cancelled.quote.workspaceId,
              agentId: cancelled.quote.agentId,
              content: cancelled.quote.content,
              from: cancelled.quote.from,
              ...(cancelled.quote.sources && { sources: cancelled.quote.sources }),
              ...(cancelled.quote.asideId && { asideId: cancelled.quote.asideId }),
              ...(cancelled.quote.anchorMessageId && {
                anchorMessageId: cancelled.quote.anchorMessageId,
              }),
              ...(cancelled.quote.anchorPreview && {
                anchorPreview: cancelled.quote.anchorPreview,
              }),
            }
          : null,
        images: (cancelled.images ?? []).map((uploaded) => ({
          file: null,
          preview: uploaded.url,
          uploaded,
        })),
        target: cancelled.queuedFor ?? null,
      };
      // A newer draft was never approved for replacement. Keep the
      // recovered draft for the next successful send of that newer one.
      if (this.drafts.get(wsId)?.revision !== authorized.revision) {
        this.recoveredDrafts.set(wsId, recovered);
        setNotice(t("newerDraftKept"));
        return;
      }
      this.recoveredDrafts.delete(wsId);
      // A background recovery must not dismiss the quote in another composer.
      if (this.context.selectedWsId.current === wsId && this.activeQuote === authorizedQuote)
        this.activeQuote = null;
      this.applyDraft(wsId, recovered, true);
      for (const image of authorized.images) {
        if (image.file && !recovered.images.includes(image)) URL.revokeObjectURL(image.preview);
      }
      this.publishSnapshot();
    });
  };

  handleSend = async (): Promise<void> => {
    const { workspaceId: wsId, sealed, sendMessage, showError } = this.context;
    if (!wsId || sealed || this.sending) return;
    if (this.asideScope && this.asideScope.parentWorkspaceId === wsId) {
      if (this.asideScope.kind === "draft") {
        const scope = this.asideScope;
        const key = draftAsideKey(scope.parentWorkspaceId, scope.anchorMessageId);
        const submitted = this.captureDraft(key);
        const text = submitted.text.trim();
        if (!text || scope.picks.length === 0) return;
        if (!this.context.sendAside) {
          showError("Aside session unavailable.");
          return;
        }
        this.sending = true;
        this.publishSnapshot();
        try {
          const result = await this.context.sendAside({
            parentWorkspaceId: scope.parentWorkspaceId,
            anchorMessageId: scope.anchorMessageId,
            content: text,
            advisors: scope.picks.map((p) => ({
              name: p.name,
              model: p.model,
              avatar: p.avatar,
              color: p.color,
              ...(p.effort ? { effort: p.effort } : {}),
              carryForward: p.carryForward,
            })),
          });
          if (!result.ok) {
            showError(result.error ?? "Failed to send aside message.");
            return;
          }
          const current = this.drafts.get(key);
          const sameDraftText = current?.revision === submitted.revision;
          if (sameDraftText) {
            this.drafts.delete(key);
          }
          if (
            result.asideId &&
            this.asideScope?.kind === "draft" &&
            this.asideScope.parentWorkspaceId === scope.parentWorkspaceId &&
            this.asideScope.anchorMessageId === scope.anchorMessageId
          ) {
            this.asideScope = {
              kind: "live",
              parentWorkspaceId: scope.parentWorkspaceId,
              asideId: result.asideId,
              targetAgentId: null,
              pickerOpen: false,
            };
            const liveDraft = this.captureDraft(asideDraftKey(result.asideId));
            if (this.context.workspaceId === scope.parentWorkspaceId && this.context.hasComposer) {
              const keepFocus =
                typeof document !== "undefined" &&
                document.activeElement === this.textareaRef.current;
              this.presentDraft(liveDraft, keepFocus);
            }
          } else if (sameDraftText) {
            this.applyDraft(key, EMPTY_DRAFT);
          }
        } finally {
          this.sending = false;
          this.publishSnapshot();
        }
        return;
      }
      const scope = this.asideScope;
      const key = asideDraftKey(scope.asideId);
      const submitted = this.captureDraft(key);
      const text = submitted.text.trim();
      if (!text) return;
      const anchorMessageId = this.context.getAsideAnchorMessageId?.(scope.asideId);
      if (!anchorMessageId || !this.context.sendAside) {
        showError("Aside session unavailable.");
        return;
      }
      const hasMention = /(?:^|\s)@\S+/.test(text);
      this.sending = true;
      this.publishSnapshot();
      try {
        const result = await this.context.sendAside({
          parentWorkspaceId: scope.parentWorkspaceId,
          anchorMessageId,
          content: text,
          ...(hasMention
            ? {}
            : scope.targetAgentId
              ? { targetAgentIds: [scope.targetAgentId] }
              : {}),
        });
        if (!result.ok) {
          showError(result.error ?? "Failed to send aside message.");
          return;
        }
        const current = this.drafts.get(key);
        if (current?.revision !== submitted.revision) return;
        this.applyDraft(key, EMPTY_DRAFT);
      } finally {
        this.sending = false;
        this.publishSnapshot();
      }
      return;
    }
    const submitted = this.captureDraft(wsId);
    const text = submitted.text.trim();
    const routing = this.routing(submitted);
    if (!text && !submitted.images.length) return;
    const pickedQuote = this.activeQuote;
    const quote = pickedQuote ?? submitted.quote;
    this.sending = true;
    this.publishSnapshot();
    try {
      let images: MessageImage[] | undefined;
      if (submitted.images.length > 0) {
        this.uploading = true;
        this.publishSnapshot();
        try {
          images = await Promise.all(
            submitted.images.map((image) =>
              image.uploaded ? Promise.resolve(image.uploaded) : uploadImage(image.file!),
            ),
          );
        } catch (e) {
          console.error("Image upload failed:", e);
          showError(t("imageUploadFailed", { error: e instanceof Error ? e.message : String(e) }));
          return;
        } finally {
          this.uploading = false;
          this.publishSnapshot();
        }
      }
      const outcome = await sendMessage(
        wsId,
        text,
        routing.sendTarget,
        images,
        quote
          ? {
              messageId: quote.sources?.length ? quote.sources[0].messageId : quote.id,
              agentId: quote.sources?.length ? quote.sources[0].agentId : quote.agentId,
              content: quote.content,
              workspaceId: quote.sources?.length ? (quote.asideId ?? quote.wsId) : quote.wsId,
              from: quote.from,
              ...(quote.asideId && { asideId: quote.asideId }),
              ...(quote.anchorMessageId && { anchorMessageId: quote.anchorMessageId }),
              ...(quote.anchorPreview && { anchorPreview: quote.anchorPreview }),
              ...(quote.sources?.length && { sources: quote.sources }),
            }
          : undefined,
        "composer",
        ...(routing.targetAgents.length > 1 ? ([submitted.rounds ?? 0] as const) : []),
      );
      // Retain only a definitively unsent draft. An unknown delivery may
      // already be in the conversation; don't leave it ready for a double-send.
      if (outcome === "not_sent" || outcome === "rejected") return;
      const current = this.drafts.get(wsId);
      // A slow send must not clear a newer or concurrently recovered draft.
      if (current?.revision !== submitted.revision) return;
      if (pickedQuote && this.activeQuote === pickedQuote) this.activeQuote = null;
      const recovered = this.recoveredDrafts.get(wsId);
      this.recoveredDrafts.delete(wsId);
      // A picked quote shadows the recovered quote; it does not send it.
      this.applyDraft(
        wsId,
        recovered ?? { ...EMPTY_DRAFT, quote: pickedQuote ? submitted.quote : null },
      );
      for (const image of submitted.images) {
        if (image.file && !recovered?.images.includes(image)) URL.revokeObjectURL(image.preview);
      }
    } finally {
      this.sending = false;
      this.publishSnapshot();
    }
  };
}
