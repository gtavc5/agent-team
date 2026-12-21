import { t } from "../ui/i18n/chat";
import type { DiscussionRounds } from "../../../shared/room-targets";
import type { AgentInfo } from "../domain/client";
import { getDefaultAgent, clearConflictingMention, resolveTargetState } from "./targetRouting";
import type { RefObject } from "react";
import { sameLogicalModel } from "../../../shared/models";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";
import {
  clipAsidePreview,
  type AsideAdvisorSpec,
  type AsideContextMode,
  type AsideQuoteSource,
  type AsideResult,
  type CancelQueuedOutcome,
  type Message,
  type MessageAttachment,
  type MessageOrigin,
  type MessageQuote,
  type SendOutcome,
} from "../domain/client";
import { fitComposer } from "../viewport/fitComposer";
import { uploadFile, uploadImage } from "./uploadImage";

export type PendingAttachment =
  | { kind: "image"; file: File | null; preview: string; uploaded: MessageAttachment | null }
  | { kind: "file"; file: File | null; uploaded: MessageAttachment | null };

type QuoteSource = Omit<AsideQuoteSource, "agentId" | "agentName"> & {
  agentId: string | null;
  agentName?: string;
  from?: MessageOrigin;
};

export type QuotedComposerMessage = {
  sources: readonly [QuoteSource, ...QuoteSource[]];
  aside?: {
    id: string;
    parentWorkspaceId?: string;
    anchorMessageId?: string;
    anchorPreview?: string;
  };
};

export type ComposerDraftTarget = { workspaceId: string; key: string };

export function mainDraftTarget(workspaceId: string): ComposerDraftTarget {
  return { workspaceId, key: workspaceId };
}

export type DraftAsidePick = {
  model: string;
  name: string;
  avatar: string;
  color: string;
  effort?: string;
  carryForward: boolean;
  contextMode?: AsideContextMode;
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
  target: ComposerDraftTarget | null;
  attachments: PendingAttachment[];
  targetState: ReturnType<typeof resolveTargetState>;
  discussionRounds: DiscussionRounds;
  mentionTarget: string | null;
  hasInput: boolean;
  sending: boolean;
  uploading: boolean;
  asideScope: AsideScope | null;
  asideRetryTargetIds: readonly string[] | null;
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
    images?: MessageAttachment[],
    quote?: MessageQuote,
    source?: "composer",
    discussionRounds?: DiscussionRounds,
    files?: MessageAttachment[],
  ) => Promise<SendOutcome>;
  sendAside?: (params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
    advisors?: AsideAdvisorSpec[];
    targetAgentIds?: string[];
    retryTargetsOnly?: boolean;
    quote?: MessageQuote;
  }) => Promise<AsideResult>;
  getAsideAnchorMessageId?: (asideId: string) => string | undefined;
  findAsideIdByAnchor?: (parentWorkspaceId: string, anchorMessageId: string) => string | undefined;
  hasAside?: (asideId: string) => boolean;
  cancelQueued: (wsId: string, messageId: string) => Promise<CancelQueuedOutcome>;
  showError: (message: string) => void;
  setNotice: (notice: string) => void;
  dismissSuggestions: () => void;
};

type ComposerDraft = {
  text: string;
  quote: QuotedComposerMessage | null;
  attachments: PendingAttachment[];
  target: string | null;
  rounds?: DiscussionRounds;
};
type VersionedDraft = ComposerDraft & { revision: number };
const EMPTY_AGENTS: AgentInfo[] = [];
const EMPTY_DRAFT: ComposerDraft = { text: "", quote: null, attachments: [], target: null };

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

// The composer keeps a single source model. Ordinary quotes and replies to an
// Aside use the scalar wire projection expected by existing server hydration.
function toWireQuote(
  quote: QuotedComposerMessage | null,
  inAside = false,
): MessageQuote | undefined {
  if (!quote) return undefined;
  const [first] = quote.sources;
  const { aside } = quote;
  const bundle = !!aside && !inAside;
  const sources = bundle
    ? quote.sources.map(({ from: _from, ...source }) => ({
        ...source,
        agentId: source.agentId ?? "",
        agentName: source.agentName ?? "Advisor",
      }))
    : undefined;
  return {
    messageId: first.messageId,
    agentId: first.agentId,
    content: sources
      ? sources.map((s) => `${s.agentName}: ${clipAsidePreview(s.content, 100)}`).join(" · ")
      : first.content,
    workspaceId: first.workspaceId || undefined,
    from: first.from,
    ...(aside && {
      asideId: aside.id,
      anchorMessageId: aside.anchorMessageId,
      anchorPreview: aside.anchorPreview,
    }),
    ...(sources && { sources }),
  };
}

function fromWireQuote(quote: MessageQuote): QuotedComposerMessage {
  const [first, ...rest] = quote.sources ?? [];
  return {
    sources: [
      first ?? {
        messageId: quote.messageId,
        agentId: quote.agentId,
        content: quote.content,
        workspaceId: quote.workspaceId ?? "",
        from: quote.from,
      },
      ...rest,
    ],
    ...(quote.asideId && {
      aside: {
        id: quote.asideId,
        anchorMessageId: quote.anchorMessageId,
        anchorPreview: quote.anchorPreview,
      },
    }),
  };
}

function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return (
    a.text === b.text &&
    a.target === b.target &&
    a.rounds === b.rounds &&
    a.quote === b.quote &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((attachment, index) => attachment === b.attachments[index])
  );
}

export class ComposerDraftStore {
  readonly textareaRef = { current: null as HTMLTextAreaElement | null };

  private readonly locks = new Map<string, string>();
  private readonly drafts = new Map<string, VersionedDraft>();
  private readonly draftPicksByAnchor = new Map<string, DraftAsidePick[]>();
  private retryByAside = new Map<string, { targets: string[]; draftRevision: number }>();
  private readonly asideRouteEpoch = new Map<string, number>();
  private readonly recoveredDrafts = new Map<string, ComposerDraft>();
  private readonly listeners = new Set<() => void>();
  private activeQuote: QuotedComposerMessage | null = null;
  private asideScope: AsideScope | null = null;
  private invitingKey: string | null = null;
  private revision = 0;
  private focusOnOpen: string | null = null;
  private visibleDraft = EMPTY_DRAFT;
  private snapshotTarget: ComposerDraftTarget | null = null;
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

  private presentActiveLiveDraft(liveKey: string): void {
    if (this.activeDraftKey() !== liveKey) return;
    const keepFocus =
      typeof document !== "undefined" && document.activeElement === this.textareaRef.current;
    this.presentDraft(this.drafts.get(liveKey) ?? EMPTY_DRAFT, keepFocus);
  }

  // Explicit retargeting invalidates both armed retries and in-flight receipts.
  private bumpAsideRoute(asideId: string): void {
    this.retryByAside.delete(asideId);
    this.asideRouteEpoch.set(asideId, (this.asideRouteEpoch.get(asideId) ?? 0) + 1);
  }

  // Retry is revision-pinned: any draft edit bumps revision and disarms it.
  private activeRetryFor(asideId: string): string[] | null {
    const retry = this.retryByAside.get(asideId);
    if (!retry) return null;
    return this.drafts.get(asideDraftKey(asideId))?.revision === retry.draftRevision
      ? retry.targets
      : null;
  }

  syncContext(ctx: ComposerDraftContext): void {
    this.context = ctx;
    if (this.asideScope && ctx.workspaceId !== this.asideScope.parentWorkspaceId)
      this.asideScope = null;
    const key = this.activeDraftKey();
    if (this.snapshotTarget?.key !== key) {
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
    const key = this.activeDraftKey();
    const { workspaceId } = this.context;
    if (key !== this.snapshotTarget?.key)
      this.snapshotTarget = key && workspaceId ? { workspaceId, key } : null;
    return {
      target: this.snapshotTarget,
      quotedMsg: inAside ? this.visibleDraft.quote : (this.activeQuote ?? this.visibleDraft.quote),
      attachments: this.visibleDraft.attachments,
      targetState: this.routing(this.visibleDraft),
      discussionRounds: this.visibleDraft.rounds ?? 0,
      mentionTarget: this.visibleDraft.text.match(/(?:^|\s)@(\S+)/)?.[1] ?? null,
      hasInput: this.visibleDraft.text.trim().length > 0,
      sending: this.sending,
      uploading: this.uploading,
      asideScope: inAside ? this.asideScope : null,
      asideRetryTargetIds:
        inAside && this.asideScope?.kind === "live"
          ? this.activeRetryFor(this.asideScope.asideId)
          : null,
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
      next.target === previous.target &&
      next.quotedMsg === previous.quotedMsg &&
      next.attachments === previous.attachments &&
      next.discussionRounds === previous.discussionRounds &&
      next.targetState.effectiveAgent === previous.targetState.effectiveAgent &&
      next.targetState.lockedAgent === previous.targetState.lockedAgent &&
      next.targetState.mentionedAgent === previous.targetState.mentionedAgent &&
      next.targetState.sendTarget === previous.targetState.sendTarget &&
      next.targetState.targetAgents.length === previous.targetState.targetAgents.length &&
      next.targetState.targetAgents.every(
        (agent, i) => agent === previous.targetState.targetAgents[i],
      ) &&
      next.mentionTarget === previous.mentionTarget &&
      next.hasInput === previous.hasInput &&
      next.sending === previous.sending &&
      next.uploading === previous.uploading &&
      next.asideScope === previous.asideScope &&
      next.asideRetryTargetIds === previous.asideRetryTargetIds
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
      input.focus({ preventScroll: true });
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
    this.presentDraft(this.drafts.get(key) ?? EMPTY_DRAFT, focus);
    this.publishSnapshot();
  }

  private stashCurrentDraft(parentWorkspaceId: string): void {
    if (this.context.workspaceId === parentWorkspaceId && this.textareaRef.current) {
      const currentKey = this.activeDraftKey();
      if (currentKey && !this.drafts.has(currentKey) && this.textareaRef.current.value.length > 0) {
        this.storeDraft(currentKey, { ...EMPTY_DRAFT, text: this.textareaRef.current.value });
      }
    }
  }

  enterDraftAsideScope = (parentWorkspaceId: string, anchorMessageId: string): void => {
    if (this.context.selectedWsId.current !== parentWorkspaceId || this.isAsideInviting) return;
    this.stashCurrentDraft(parentWorkspaceId);
    const key = draftAsideKey(parentWorkspaceId, anchorMessageId);
    const current = this.asideScope;
    const picks =
      current?.kind === "draft" &&
      current.parentWorkspaceId === parentWorkspaceId &&
      current.anchorMessageId === anchorMessageId
        ? current.picks
        : (this.draftPicksByAnchor.get(key) ?? []);
    this.asideScope = {
      kind: "draft",
      parentWorkspaceId,
      anchorMessageId,
      picks,
      pickerOpen: true,
    };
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

  toggleDraftPick = (target: ComposerDraftTarget, pick: DraftAsidePick): void => {
    if (this.asideScope?.kind !== "draft" || !this.isActiveTarget(target)) return;
    const exists = this.asideScope.picks.some((p) => sameLogicalModel(p.model, pick.model));
    const picks = exists
      ? this.asideScope.picks.filter((p) => !sameLogicalModel(p.model, pick.model))
      : [...this.asideScope.picks, pick];
    this.asideScope = { ...this.asideScope, picks };
    this.draftPicksByAnchor.set(
      draftAsideKey(this.asideScope.parentWorkspaceId, this.asideScope.anchorMessageId),
      picks,
    );
    this.publishSnapshot();
  };

  updateDraftPick = (
    target: ComposerDraftTarget,
    model: string,
    patch: Partial<DraftAsidePick>,
  ): void => {
    if (this.asideScope?.kind !== "draft" || !this.isActiveTarget(target)) return;
    let changed = false;
    const picks = this.asideScope.picks.map((p) => {
      if (!sameLogicalModel(p.model, model)) return p;
      changed = true;
      return { ...p, ...patch };
    });
    if (!changed) return;
    this.asideScope = { ...this.asideScope, picks };
    this.draftPicksByAnchor.set(
      draftAsideKey(this.asideScope.parentWorkspaceId, this.asideScope.anchorMessageId),
      picks,
    );
    this.publishSnapshot();
  };

  setAsidePickerOpen = (target: ComposerDraftTarget, open: boolean): void => {
    if (!this.isActiveTarget(target)) return;
    if (this.isAsideInviting && !open) return;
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
    if (this.context.selectedWsId.current !== parentWorkspaceId || this.isAsideInviting) return;
    this.stashCurrentDraft(parentWorkspaceId);
    if (targetAgentId != null) this.bumpAsideRoute(asideId);
    this.asideScope = {
      kind: "live",
      parentWorkspaceId,
      asideId,
      targetAgentId,
      pickerOpen: false,
    };
    const key = asideDraftKey(asideId);
    const asideDraft = this.drafts.get(key) ?? EMPTY_DRAFT;
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(asideDraft, true);
    }
    this.publishSnapshot();
  };

  setAsideTargetAgent = (target: ComposerDraftTarget, agentId: string | null): void => {
    if (this.asideScope?.kind !== "live" || !this.isActiveTarget(target)) return;
    if (this.asideScope.targetAgentId === agentId) return;
    // Changing the chip reroutes the next send; drop any pending or in-flight retry.
    this.bumpAsideRoute(this.asideScope.asideId);
    this.asideScope = { ...this.asideScope, targetAgentId: agentId };
    this.publishSnapshot();
  };

  // Move any unsent text from a draft aside key into the live aside's draft
  // slot, deleting the old draft key and updating the textarea only if that
  // live aside is currently active in the composer.
  private migrateDraftAsideToLive(draftKey: string, asideId: string): VersionedDraft {
    const draft = this.drafts.get(draftKey);
    this.drafts.delete(draftKey);
    this.draftPicksByAnchor.delete(draftKey);
    const liveKey = asideDraftKey(asideId);
    const existingLive = this.drafts.get(liveKey);
    const hasDraftPayload = Boolean(draft?.text || draft?.quote);
    let merged: VersionedDraft;
    if (!existingLive && hasDraftPayload && draft) {
      // Preserve the draft revision when moving into an empty live slot.
      this.drafts.set(liveKey, draft);
      merged = draft;
    } else {
      const live = this.captureDraft(liveKey);
      const nextText = live.text || draft?.text || "";
      const nextQuote = live.quote ?? draft?.quote ?? null;
      merged =
        nextText !== live.text || nextQuote !== live.quote
          ? this.storeDraft(liveKey, { ...live, text: nextText, quote: nextQuote })
          : live;
    }
    if (
      merged !== existingLive &&
      this.activeDraftKey() === liveKey &&
      this.context.selectedWsId.current === this.context.workspaceId &&
      this.context.hasComposer
    ) {
      this.presentActiveLiveDraft(liveKey);
    }
    return merged;
  }

  // A vanished live aside exits; a draft anchor with a live aside transitions to it.
  reconcileAsideScope = (): void => {
    const scope = this.asideScope;
    if (!scope || scope.parentWorkspaceId !== this.context.workspaceId) return;
    if (scope.kind === "live") {
      if (this.context.hasAside && !this.context.hasAside(scope.asideId)) {
        this.retryByAside.delete(scope.asideId);
        this.asideRouteEpoch.delete(scope.asideId);
        this.exitAsideScope(
          { workspaceId: scope.parentWorkspaceId, key: scopeDraftKey(scope) },
          true,
        );
      }
      return;
    }
    const asideId = this.context.findAsideIdByAnchor?.(
      scope.parentWorkspaceId,
      scope.anchorMessageId,
    );
    if (!asideId) return;
    const draftKey = draftAsideKey(scope.parentWorkspaceId, scope.anchorMessageId);
    this.migrateDraftAsideToLive(draftKey, asideId);
    this.asideScope = {
      kind: "live",
      parentWorkspaceId: scope.parentWorkspaceId,
      asideId,
      targetAgentId: null,
      pickerOpen: false,
    };
    const liveKey = asideDraftKey(asideId);
    if (this.context.hasComposer) {
      this.presentActiveLiveDraft(liveKey);
    }
    this.publishSnapshot();
  };

  setAsideInviting = (target: ComposerDraftTarget, inviting: boolean): void => {
    if (inviting && this.isActiveTarget(target)) this.invitingKey = target.key;
    else if (!inviting && this.invitingKey === target.key) this.invitingKey = null;
  };

  get isAsideInviting(): boolean {
    return this.invitingKey !== null && this.invitingKey === this.activeDraftKey();
  }

  private isActiveTarget({ workspaceId, key }: ComposerDraftTarget): boolean {
    return this.activeDraftKey() === key && this.context.selectedWsId.current === workspaceId;
  }

  focusDraft = (target: ComposerDraftTarget): void => {
    if (this.isActiveTarget(target)) this.textareaRef.current?.focus({ preventScroll: true });
  };

  exitAsideScope = (target: ComposerDraftTarget, force = false): boolean => {
    if (!this.asideScope || !this.isActiveTarget(target)) return false;
    if (this.isAsideInviting && !force) return false;
    if (force && this.invitingKey === target.key) this.invitingKey = null;
    const { parentWorkspaceId } = this.asideScope;
    this.asideScope = null;
    const mainDraft = this.captureDraft(parentWorkspaceId);
    if (this.context.workspaceId === parentWorkspaceId && this.context.hasComposer) {
      this.presentDraft(mainDraft, true);
    }
    this.publishSnapshot();
    return true;
  };

  recordTextEdit = ({ key }: ComposerDraftTarget, text: string): void => {
    // The revision bump disarms any retry pinned to the previous revision.
    this.storeDraft(key, { ...this.captureDraft(key), text, target: null });
    this.publishSnapshot();
  };

  replaceComposerText = ({ key }: ComposerDraftTarget, text: string): void => {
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

  setQuote = (target: ComposerDraftTarget, quote: QuotedComposerMessage): void => {
    if (this.isAsideInviting && target.key !== target.workspaceId) return;
    this.updateQuote(target, quote);
  };

  private quoteAt({ workspaceId, key }: ComposerDraftTarget): QuotedComposerMessage | null {
    const stored = this.drafts.get(key)?.quote ?? null;
    return key === workspaceId ? (this.activeQuote ?? stored) : stored;
  }

  setDiscussionRounds = (target: ComposerDraftTarget, rounds: DiscussionRounds) => {
    if (
      target.workspaceId !== this.context.workspaceId ||
      target.key !== target.workspaceId ||
      target.key !== this.activeDraftKey() ||
      this.context.sealed
    )
      return;
    this.storeDraft(target.key, { ...this.captureDraft(target.key), rounds });
    this.publishSnapshot();
  };

  handleSelectTarget = (target: ComposerDraftTarget, id: string | null) => {
    const { workspaceId, agents = EMPTY_AGENTS, sealed } = this.context;
    if (
      !workspaceId ||
      target.workspaceId !== workspaceId ||
      target.key !== workspaceId ||
      target.key !== this.activeDraftKey() ||
      sealed
    )
      return;
    if (id) this.locks.set(workspaceId, id);
    else this.locks.delete(workspaceId);
    const chosen = agents.find((a) => a.id === id) ?? getDefaultAgent(agents);
    const draft = this.captureDraft(workspaceId);
    if (chosen) {
      const text = clearConflictingMention(draft.text, chosen, agents);
      if (text !== draft.text || draft.target) this.replaceComposerText(target, text);
    }
    this.publishSnapshot();
    this.focusDraft(target);
  };

  handleMentionAgent = (agent: AgentInfo): void => {
    const { workspaceId, agents = EMPTY_AGENTS } = this.context;
    if (workspaceId && agents.some((entry) => entry.id === agent.id)) {
      this.handleSelectTarget(
        mainDraftTarget(workspaceId),
        getDefaultAgent(agents)?.id === agent.id ? null : agent.id,
      );
    }
  };

  private updateQuote(target: ComposerDraftTarget, quote: QuotedComposerMessage | null): void {
    const { workspaceId, key } = target;
    const draft = this.captureDraft(key);
    if (
      key === workspaceId &&
      this.context.selectedWsId.current === workspaceId &&
      (quote || this.activeQuote)
    ) {
      this.activeQuote = quote;
      // The quote travels, but this workspace's pending receipt must see the edit.
      this.storeDraft(key, draft, true);
    } else {
      this.storeDraft(key, { ...draft, quote });
    }
    this.publishSnapshot();
  }

  removeQuoteSource = (
    target: ComposerDraftTarget,
    quote: QuotedComposerMessage,
    messageId: string,
  ): void => {
    if (this.quoteAt(target) !== quote) return;
    const [first, ...rest] = quote.sources.filter((source) => source.messageId !== messageId);
    if (rest.length + 1 === quote.sources.length) return;
    this.updateQuote(target, first ? { ...quote, sources: [first, ...rest] } : null);
  };

  removeQuote = (target: ComposerDraftTarget, quote: QuotedComposerMessage): void => {
    if (this.quoteAt(target) === quote) this.updateQuote(target, null);
  };

  appendFiles = ({ workspaceId, key }: ComposerDraftTarget, files: readonly File[]): void => {
    if (key !== workspaceId || !files.length) return;
    const draft = this.captureDraft(key);
    const attachments = files.map((file): PendingAttachment =>
      file.type.startsWith("image/")
        ? { kind: "image", file, preview: URL.createObjectURL(file), uploaded: null }
        : { kind: "file", file, uploaded: null },
    );
    this.storeDraft(key, { ...draft, attachments: [...draft.attachments, ...attachments] });
    this.publishSnapshot();
  };

  removeAttachment = ({ key }: ComposerDraftTarget, attachment: PendingAttachment): void => {
    const draft = this.captureDraft(key);
    if (!draft.attachments.includes(attachment)) return;
    this.storeDraft(key, {
      ...draft,
      attachments: draft.attachments.filter((entry) => entry !== attachment),
    });
    if (attachment.kind === "image" && attachment.file) URL.revokeObjectURL(attachment.preview);
    this.publishSnapshot();
  };

  composerHasDraft = ({ workspaceId, key }: ComposerDraftTarget): boolean => {
    const draft = this.drafts.get(workspaceId);
    const scopedDraft = key !== workspaceId ? this.drafts.get(key) : undefined;
    return !!(
      this.activeQuote ||
      draft?.text.trim() ||
      draft?.quote ||
      draft?.attachments.length ||
      scopedDraft?.text.trim() ||
      scopedDraft?.quote
    );
  };

  onCancelQueued = (wsId: string, message: Message): void => {
    const { cancelQueued, showError, setNotice } = this.context;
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

      const { content: text, files = [] } = cancelled;
      const recovered: ComposerDraft = {
        text,
        quote: cancelled.quote ? fromWireQuote(cancelled.quote) : null,
        attachments: [
          ...(cancelled.images ?? []).map((uploaded): PendingAttachment => ({
            kind: "image",
            file: null,
            preview: uploaded.url,
            uploaded,
          })),
          ...files.map((uploaded): PendingAttachment => ({ kind: "file", file: null, uploaded })),
        ],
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
      for (const attachment of authorized.attachments) {
        if (attachment.kind === "image" && attachment.file) URL.revokeObjectURL(attachment.preview);
      }
      this.publishSnapshot();
    });
  };

  handleSend = async ({
    workspaceId: wsId,
    key: targetKey,
  }: ComposerDraftTarget): Promise<void> => {
    const { sealed, sendMessage, showError, selectedWsId } = this.context;
    if (
      this.activeDraftKey() !== targetKey ||
      selectedWsId.current !== wsId ||
      sealed ||
      this.sending
    )
      return;
    if (this.asideScope && scopeDraftKey(this.asideScope) === targetKey) {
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
        let settled = false;
        const wireQuote = toWireQuote(submitted.quote, true);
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
              ...(p.contextMode ? { contextMode: p.contextMode } : {}),
              carryForward: p.contextMode === "fork" ? false : p.carryForward,
            })),
            ...(wireQuote ? { quote: wireQuote } : {}),
          });
          if (!result.ok) {
            showError(result.error ?? "Failed to send aside message.");
            if (result.asideId) {
              // Aside created but some advisors missed it: move the unsent
              // text live and pin a retry to the submitted revision only.
              const asideId = result.asideId;
              const liveKey = asideDraftKey(asideId);
              const failedIds = [...new Set(result.failedAgentIds ?? [])];
              this.draftPicksByAnchor.delete(key);
              const draftEntry = this.drafts.get(key);
              const liveEntry = this.drafts.get(liveKey);
              if (draftEntry) {
                this.drafts.delete(key);
                if (!liveEntry && (draftEntry.text.trim().length > 0 || draftEntry.quote)) {
                  this.drafts.set(liveKey, draftEntry);
                }
              }
              if (
                failedIds.length > 0 &&
                this.drafts.get(liveKey)?.revision === submitted.revision &&
                (this.asideRouteEpoch.get(asideId) ?? 0) === 0
              ) {
                this.retryByAside.set(asideId, {
                  targets: failedIds,
                  draftRevision: submitted.revision,
                });
              }
              const currentScope = this.asideScope;
              if (
                currentScope?.kind === "draft" &&
                currentScope.parentWorkspaceId === scope.parentWorkspaceId &&
                currentScope.anchorMessageId === scope.anchorMessageId
              ) {
                this.asideScope = {
                  kind: "live",
                  parentWorkspaceId: scope.parentWorkspaceId,
                  asideId,
                  targetAgentId: null,
                  pickerOpen: false,
                };
              }
              if (this.activeDraftKey() === liveKey) this.presentActiveLiveDraft(liveKey);
              this.publishSnapshot();
            }
            return;
          }
          settled = true;
          const current = this.drafts.get(key);
          const sameDraftText = current?.revision === submitted.revision;
          const targetAsideId =
            result.asideId ??
            this.context.findAsideIdByAnchor?.(scope.parentWorkspaceId, scope.anchorMessageId);
          this.draftPicksByAnchor.delete(key);
          if (sameDraftText) this.drafts.delete(key);
          const liveKey = targetAsideId ? asideDraftKey(targetAsideId) : undefined;
          const liveCurrent = liveKey ? this.drafts.get(liveKey) : undefined;
          if (targetAsideId && !sameDraftText && (current?.text.trim().length || current?.quote)) {
            // Edited follow-up typed in flight: migrate it live, do not blank it.
            this.migrateDraftAsideToLive(key, targetAsideId);
          }
          const currentScope = this.asideScope;
          if (
            targetAsideId &&
            liveKey &&
            currentScope?.kind === "draft" &&
            currentScope.parentWorkspaceId === scope.parentWorkspaceId &&
            currentScope.anchorMessageId === scope.anchorMessageId
          ) {
            this.asideScope = {
              kind: "live",
              parentWorkspaceId: scope.parentWorkspaceId,
              asideId: targetAsideId,
              targetAgentId: null,
              pickerOpen: false,
            };
            if (liveCurrent?.revision === submitted.revision) {
              this.applyDraft(liveKey, EMPTY_DRAFT);
            } else if (this.activeDraftKey() === liveKey) {
              this.presentActiveLiveDraft(liveKey);
            }
          } else if (liveKey && liveCurrent?.revision === submitted.revision) {
            this.applyDraft(liveKey, EMPTY_DRAFT);
          } else if (liveKey && this.activeDraftKey() === liveKey) {
            this.presentActiveLiveDraft(liveKey);
          } else if (sameDraftText) {
            this.applyDraft(key, EMPTY_DRAFT);
          }
        } finally {
          this.sending = false;
          if (!settled) {
            const existingAsideId = this.context.findAsideIdByAnchor?.(
              scope.parentWorkspaceId,
              scope.anchorMessageId,
            );
            if (
              this.asideScope?.kind === "draft" &&
              this.asideScope.parentWorkspaceId === scope.parentWorkspaceId &&
              this.asideScope.anchorMessageId === scope.anchorMessageId
            ) {
              this.reconcileAsideScope();
            } else if (existingAsideId) {
              this.migrateDraftAsideToLive(key, existingAsideId);
            }
          }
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
      const retryIds = this.activeRetryFor(scope.asideId);
      const routeEpoch = this.asideRouteEpoch.get(scope.asideId) ?? 0;
      const wireQuote = toWireQuote(submitted.quote, true);
      this.sending = true;
      this.publishSnapshot();
      try {
        const result = await this.context.sendAside({
          parentWorkspaceId: scope.parentWorkspaceId,
          anchorMessageId,
          content: text,
          ...(retryIds?.length
            ? { targetAgentIds: retryIds, retryTargetsOnly: true }
            : scope.targetAgentId
              ? { targetAgentIds: [scope.targetAgentId] }
              : {}),
          ...(wireQuote ? { quote: wireQuote } : {}),
        });
        if (!result.ok) {
          showError(result.error ?? "Failed to send aside message.");
          if (
            result.failedAgentIds?.length &&
            this.drafts.get(key)?.revision === submitted.revision &&
            (this.asideRouteEpoch.get(scope.asideId) ?? 0) === routeEpoch &&
            submitted.text.trim().length > 0
          ) {
            this.retryByAside.set(scope.asideId, {
              targets: [...new Set(result.failedAgentIds)],
              draftRevision: submitted.revision,
            });
            this.publishSnapshot();
          }
          return;
        }
        this.retryByAside.delete(scope.asideId);
        if (this.drafts.get(key)?.revision === submitted.revision) {
          this.applyDraft(key, EMPTY_DRAFT);
        }
      } finally {
        this.sending = false;
        this.publishSnapshot();
      }
      return;
    }
    const submitted = this.captureDraft(wsId);
    const text = submitted.text.trim();
    const routing = this.routing(submitted);
    if (!text && !submitted.attachments.length) return;
    const pickedQuote = this.activeQuote;
    const quote = pickedQuote ?? submitted.quote;
    this.sending = true;
    this.publishSnapshot();
    try {
      const images: MessageAttachment[] = [];
      const files: MessageAttachment[] = [];
      if (submitted.attachments.length) {
        this.uploading = true;
        this.publishSnapshot();
        try {
          // A definitively failed send or a partial upload reuses completed uploads on retry.
          const uploaded = await Promise.allSettled(
            submitted.attachments.map(async (attachment) => {
              if (attachment.kind === "image") {
                attachment.uploaded ??= await uploadImage(attachment.file!);
                return { kind: "image" as const, value: attachment.uploaded };
              }
              attachment.uploaded ??= await uploadFile(attachment.file!);
              return { kind: "file" as const, value: attachment.uploaded };
            }),
          );
          for (const entry of uploaded) {
            if (entry.status === "rejected") throw entry.reason;
            if (entry.value.kind === "image") images.push(entry.value.value);
            else files.push(entry.value.value);
          }
        } catch (e) {
          showError(
            t("attachmentUploadFailed", { error: e instanceof Error ? e.message : String(e) }),
          );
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
        images.length ? images : undefined,
        toWireQuote(quote),
        "composer",
        routing.targetAgents.length > 1 ? (submitted.rounds ?? 0) : undefined,
        files.length ? files : undefined,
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
      for (const attachment of submitted.attachments) {
        if (
          attachment.kind === "image" &&
          attachment.file &&
          !recovered?.attachments.includes(attachment)
        )
          URL.revokeObjectURL(attachment.preview);
      }
    } finally {
      this.sending = false;
      this.publishSnapshot();
    }
  };
}
