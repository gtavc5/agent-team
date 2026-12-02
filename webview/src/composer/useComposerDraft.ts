import { t } from "../i18n/chat";
import type { DiscussionRounds } from "../../../shared/room-targets";
import { getDefaultAgent, resolveTargetState, clearConflictingMention } from "./targetRouting";
import { useCallback, useMemo, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";
import type {
  AgentInfo,
  Message,
  MessageImage,
  MessageOrigin,
  useServer,
} from "../state/useServer";
import { uploadImage } from "./uploadImage";

type PendingImage = {
  file: File | null;
  preview: string;
  uploaded: MessageImage | null;
};

type QuotedComposerMessage = {
  id: string;
  wsId?: string;
  agentId: string | null;
  content: string;
  from?: MessageOrigin;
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

export function fitComposer(input: HTMLTextAreaElement) {
  input.style.height = "36px";
  input.style.height = Math.min(input.scrollHeight, 120) + "px";
}

type DraftConnection = Pick<
  ReturnType<typeof useServer>,
  "sendMessage" | "cancelQueued" | "showError"
>;

export function useComposerDraft({
  workspaceId,
  agents = EMPTY_AGENTS,
  selectedWsId,
  hasComposer,
  sealed,
  sendMessage,
  cancelQueued,
  showError,
  setNotice,
  dismissSuggestions,
}: DraftConnection & {
  agents?: AgentInfo[];
  workspaceId: string | null;
  selectedWsId: RefObject<string | null>;
  hasComposer: boolean;
  sealed: boolean;
  setNotice: (notice: string) => void;
  dismissSuggestions: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const activeRef = useRef(workspaceId);
  activeRef.current = workspaceId;
  const sealedRef = useRef(sealed);
  sealedRef.current = sealed;
  const draftsRef = useRef(new Map<string, VersionedDraft>());
  const recoveredDraftsRef = useRef(new Map<string, ComposerDraft>());
  const activeQuoteRef = useRef<QuotedComposerMessage | null>(null);
  const [activeQuote, setActiveQuote] = useState<QuotedComposerMessage | null>(null);
  const revisionRef = useRef(0);
  const focusOnOpen = useRef<string | null>(null);
  const [visibleDraft, setVisibleDraft] = useState(EMPTY_DRAFT);
  const [lockedTargets, setLockedTargets] = useState<Record<string, string>>({});
  const lockedId = workspaceId ? lockedTargets[workspaceId] : undefined;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const targetState = useMemo(
    () => draftRouting(agents, lockedId, visibleDraft),
    [agents, lockedId, visibleDraft],
  );
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const sendingRef = useRef(false);

  // Commit in the input action, not a React effect: an ack may arrive in the
  // same batch as a field edit or a workspace switch.
  const storeDraft = useCallback(
    (wsId: string, draft: ComposerDraft, activeQuoteEdited = false): VersionedDraft => {
      if (
        draft.rounds &&
        activeRef.current === wsId &&
        resolveTargetState(agentsRef.current, null, draft.text).targetAgents.length < 2
      )
        draft = { ...draft, rounds: 0 };
      const previous = draftsRef.current.get(wsId);
      if (!activeQuoteEdited && previous && sameDraft(previous, draft)) return previous;
      const stored = { ...draft, revision: ++revisionRef.current };
      draftsRef.current.set(wsId, stored);
      if (activeRef.current === wsId && selectedWsId.current === wsId) setVisibleDraft(stored);
      return stored;
    },
    [selectedWsId],
  );
  const captureDraft = useCallback(
    (wsId: string) => draftsRef.current.get(wsId) ?? storeDraft(wsId, EMPTY_DRAFT),
    [storeDraft],
  );
  const setDiscussionRounds = (rounds: DiscussionRounds) => {
    const wsId = activeRef.current;
    if (wsId) storeDraft(wsId, { ...captureDraft(wsId), rounds });
  };
  const presentDraft = useCallback(
    (draft: ComposerDraft, focus: boolean) => {
      setVisibleDraft(draft);
      dismissSuggestions();
      const input = textareaRef.current;
      if (!input) return;
      input.value = draft.text;
      fitComposer(input);
      if (focus) {
        input.focus();
        input.setSelectionRange(draft.text.length, draft.text.length);
      }
    },
    [dismissSuggestions],
  );
  const applyDraft = useCallback(
    (wsId: string, draft: ComposerDraft, focus = false) => {
      const stored = storeDraft(wsId, draft);
      if (selectedWsId.current !== wsId) return;
      if (activeRef.current === wsId) presentDraft(stored, focus);
      else if (focus) focusOnOpen.current = wsId;
    },
    [presentDraft, selectedWsId, storeDraft],
  );

  useLayoutEffect(() => {
    if (!workspaceId || !hasComposer) return;
    const focus = focusOnOpen.current === workspaceId;
    focusOnOpen.current = null;
    presentDraft(captureDraft(workspaceId), focus);
  }, [workspaceId, hasComposer, captureDraft, presentDraft]);

  const recordTextEdit = useCallback(
    (text: string) => {
      const wsId = activeRef.current;
      if (wsId) storeDraft(wsId, { ...captureDraft(wsId), text, target: null });
    },
    [captureDraft, storeDraft],
  );

  const replaceComposerText = useCallback(
    (text: string) => {
      const wsId = activeRef.current;
      if (wsId) applyDraft(wsId, { ...captureDraft(wsId), text, target: null }, true);
    },
    [applyDraft, captureDraft],
  );

  const handleSelectTarget = useCallback(
    (id: string | null) => {
      const wsId = activeRef.current;
      if (!wsId || sealedRef.current) return;
      setLockedTargets((prev) => {
        const next = { ...prev };
        if (id) next[wsId] = id;
        else delete next[wsId];
        return next;
      });
      const agents = agentsRef.current;
      const chosen = agents.find((a) => a.id === id) ?? getDefaultAgent(agents);
      const draft = captureDraft(wsId);
      if (chosen) {
        const text = clearConflictingMention(draft.text, chosen, agents);
        if (text !== draft.text || draft.target) replaceComposerText(text);
      }
      textareaRef.current?.focus();
    },
    [captureDraft, replaceComposerText],
  );
  const handleMentionAgent = useCallback(
    (agent: AgentInfo) => {
      const agents = agentsRef.current;
      if (agents.some((a) => a.id === agent.id))
        handleSelectTarget(getDefaultAgent(agents)?.id === agent.id ? null : agent.id);
    },
    [handleSelectTarget],
  );

  const appendTextForWorkspace = useCallback(
    (wsId: string, append: (text: string) => string) => {
      const draft = captureDraft(wsId);
      const text = append(draft.text);
      if (wsId === activeRef.current) replaceComposerText(text);
      else {
        storeDraft(wsId, { ...draft, text });
        focusOnOpen.current = wsId;
      }
    },
    [captureDraft, replaceComposerText, storeDraft],
  );

  const updateActiveQuote = useCallback((quote: QuotedComposerMessage | null) => {
    activeQuoteRef.current = quote;
    setActiveQuote(quote);
  }, []);
  const handleQuote = useCallback(
    (msg: Message) => {
      const wsId = activeRef.current;
      if (!wsId) return;
      const { id, agentId, content, from } = msg;
      updateActiveQuote({ id, wsId, agentId, content, from });
      // The quote travels, but editing it is a newer edit in this workspace.
      storeDraft(wsId, captureDraft(wsId), true);
    },
    [captureDraft, storeDraft, updateActiveQuote],
  );
  const removeQuote = useCallback(() => {
    const wsId = activeRef.current;
    if (!wsId) return;
    const draft = captureDraft(wsId);
    if (activeQuoteRef.current) {
      updateActiveQuote(null);
      storeDraft(wsId, draft, true);
    } else storeDraft(wsId, { ...draft, quote: null });
  }, [captureDraft, storeDraft, updateActiveQuote]);

  const appendImages = useCallback(
    (files: File[]) => {
      const wsId = activeRef.current;
      if (!wsId || !files.length) return;
      const draft = captureDraft(wsId);
      const previews = files.map((file) => ({
        file,
        preview: URL.createObjectURL(file),
        uploaded: null,
      }));
      storeDraft(wsId, { ...draft, images: [...draft.images, ...previews] });
    },
    [captureDraft, storeDraft],
  );
  const removePendingImage = useCallback(
    (index: number) => {
      const wsId = activeRef.current;
      if (!wsId) return;
      const draft = captureDraft(wsId);
      const image = draft.images[index];
      if (!image) return;
      storeDraft(wsId, { ...draft, images: draft.images.filter((_, i) => i !== index) });
      if (image.file) URL.revokeObjectURL(image.preview);
    },
    [captureDraft, storeDraft],
  );

  const composerHasDraft = useCallback(() => {
    const wsId = activeRef.current;
    const draft = wsId ? draftsRef.current.get(wsId) : undefined;
    return (
      !!wsId &&
      !!(activeQuoteRef.current || draft?.text.trim() || draft?.quote || draft?.images.length)
    );
  }, []);

  const onCancelQueued = useCallback(
    (message: Message) => {
      const wsId = activeRef.current;
      if (!wsId) return;
      const authorized = captureDraft(wsId);
      const authorizedQuote = activeQuoteRef.current;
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
        if (draftsRef.current.get(wsId)?.revision !== authorized.revision) {
          recoveredDraftsRef.current.set(wsId, recovered);
          setNotice(t("newerDraftKept"));
          return;
        }
        recoveredDraftsRef.current.delete(wsId);
        // A background recovery must not dismiss the quote in another composer.
        if (selectedWsId.current === wsId && activeQuoteRef.current === authorizedQuote)
          updateActiveQuote(null);
        applyDraft(wsId, recovered, true);
        for (const image of authorized.images) {
          if (image.file && !recovered.images.includes(image)) URL.revokeObjectURL(image.preview);
        }
      });
    },
    [applyDraft, cancelQueued, captureDraft, selectedWsId, setNotice, showError, updateActiveQuote],
  );

  const handleSend = useCallback(async () => {
    const wsId = activeRef.current;
    if (!wsId || sealedRef.current || sendingRef.current) return;
    const submitted = captureDraft(wsId);
    const text = submitted.text.trim();
    const routing = draftRouting(agentsRef.current, lockedId, submitted);
    if (!text && !submitted.images.length) return;
    const pickedQuote = activeQuoteRef.current;
    const quote = pickedQuote ?? submitted.quote;
    sendingRef.current = true;
    setSending(true);
    let outcome: Awaited<ReturnType<typeof sendMessage>>;
    try {
      let images: Array<{ name: string; url: string }> | undefined;
      if (submitted.images.length > 0) {
        setUploading(true);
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
          setUploading(false);
        }
      }
      outcome = await sendMessage(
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
        routing.targetAgents.length > 1 ? (submitted.rounds ?? 0) : undefined,
      );
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
    // Retain only a definitively unsent draft. An unknown delivery may
    // already be in the conversation; don't leave it ready for a double-send.
    if (outcome === "not_sent" || outcome === "rejected") return;
    const current = draftsRef.current.get(wsId);
    // A slow send must not clear a newer or concurrently recovered draft.
    if (current?.revision !== submitted.revision) return;
    if (pickedQuote && activeQuoteRef.current === pickedQuote) updateActiveQuote(null);
    const recovered = recoveredDraftsRef.current.get(wsId);
    recoveredDraftsRef.current.delete(wsId);
    // A picked quote shadows the recovered quote; it does not send it.
    applyDraft(wsId, recovered ?? { ...EMPTY_DRAFT, quote: pickedQuote ? submitted.quote : null });
    for (const image of submitted.images) {
      if (image.file && !recovered?.images.includes(image)) URL.revokeObjectURL(image.preview);
    }
  }, [applyDraft, captureDraft, sendMessage, showError, updateActiveQuote, lockedId]);

  return {
    textareaRef,
    recordTextEdit,
    replaceComposerText,
    appendTextForWorkspace,
    handleQuote,
    removeQuote,
    appendImages,
    removePendingImage,
    composerHasDraft,
    onCancelQueued,
    handleSend,
    sending,
    uploading,
    quotedMsg: activeQuote ?? visibleDraft.quote,
    pendingImages: visibleDraft.images,
    targetState,
    discussionRounds: visibleDraft.rounds ?? 0,
    setDiscussionRounds,
    handleSelectTarget,
    handleMentionAgent,
    hasInput: visibleDraft.text.trim().length > 0,
  };
}
