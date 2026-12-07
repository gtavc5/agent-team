import { t } from "../ui/i18n/chat";
import type { DiscussionRounds } from "../../../shared/room-targets";
import type { AgentInfo } from "../domain/client";
import { getDefaultAgent, clearConflictingMention, resolveTargetState } from "./targetRouting";
import type { RefObject } from "react";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";
import type {
  CancelQueuedOutcome,
  Message,
  MessageImage,
  MessageOrigin,
  MessageQuote,
  SendOutcome,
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
  }

  private readSnapshot(): ComposerDraftSnapshot {
    return {
      quotedMsg: this.activeQuote ?? this.visibleDraft.quote,
      pendingImages: this.visibleDraft.images,
      targetState: this.routing(this.visibleDraft),
      discussionRounds: this.visibleDraft.rounds ?? 0,
      mentionTarget: this.visibleDraft.text.match(/(?:^|\s)@(\S+)/)?.[1] ?? null,
      hasInput: this.visibleDraft.text.trim().length > 0,
      sending: this.sending,
      uploading: this.uploading,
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
      next.uploading === previous.uploading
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
    if (workspaceId === wsId && selectedWsId.current === wsId) this.visibleDraft = stored;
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
    if (selectedWsId.current !== wsId) return;
    if (workspaceId === wsId) this.presentDraft(stored, focus);
    else if (focus) this.focusOnOpen = wsId;
  }

  presentActiveDraft(): void {
    const { workspaceId, hasComposer } = this.context;
    if (!workspaceId || !hasComposer) return;
    const focus = this.focusOnOpen === workspaceId;
    this.focusOnOpen = null;
    this.presentDraft(this.captureDraft(workspaceId), focus);
    this.publishSnapshot();
  }

  recordTextEdit = (text: string): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    this.storeDraft(wsId, { ...this.captureDraft(wsId), text, target: null });
    this.publishSnapshot();
  };

  replaceComposerText = (text: string): void => {
    const wsId = this.context.workspaceId;
    if (!wsId) return;
    this.applyDraft(wsId, { ...this.captureDraft(wsId), text, target: null }, true);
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
    if (wsId === this.context.workspaceId) this.replaceComposerText(text);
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
    const draft = wsId ? this.drafts.get(wsId) : undefined;
    return (
      !!wsId && !!(this.activeQuote || draft?.text.trim() || draft?.quote || draft?.images.length)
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
              messageId: quote.id,
              agentId: quote.agentId,
              content: quote.content,
              workspaceId: quote.wsId,
              from: quote.from,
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
