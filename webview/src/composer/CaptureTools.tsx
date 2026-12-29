import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { Workspace, AgentInfo } from "../domain/client";
import { useServerSelector, useWorkspaceAsides } from "../state/serverContext";
import type { TranscriptReader } from "../viewport/transcriptReader";

import { type PickItem } from "./multiSelect";
import type { ComposerDraftStore, ComposerDraftTarget } from "./draftStore";
import { useMessagePicks } from "./useMessagePicks";
import { SelectionBar, AttachedPicksBar } from "./SelectionBar";
import { VoiceBar, VoiceErrorBanner } from "./VoiceRecorder";
import { useVoiceRecorder, appendTranscriptToDraft } from "./useVoiceRecorder";

export type Activation = { kind: "mic" | "pen" | "box" | "toggle"; ws: string };
export default function CaptureTools({
  workspace,
  draftStore,
  messagesContainerRef,
  activation,
  onNotice,
  setPicking,
  setCapturing,
  annotations,
  note,
  draftTarget,
  onJumpToMark,
  targetAgent,
  hasDraftPicks,
  canSend,
  targetBusy,
  onSend,
  disabled,
  inAside,
}: {
  workspace: Workspace;
  draftStore: ComposerDraftStore;
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  activation: Activation | null;
  onNotice: (text: string) => void;
  setPicking: (value: boolean) => void;
  setCapturing: (value: boolean) => void;
  annotations: PickItem[];
  note: string;
  draftTarget: ComposerDraftTarget;
  onJumpToMark?: TranscriptReader["jumpToMark"];
  targetAgent: AgentInfo | null;
  hasDraftPicks: boolean;
  canSend: boolean;
  targetBusy: boolean;
  onSend: () => void;
  disabled: boolean;
  inAside: boolean;
}) {
  const workspaces = useServerSelector((s) => s.workspaces);
  const asides = useWorkspaceAsides(workspace.id);
  const { key } = draftTarget;
  const picks = useMessagePicks(
    workspace,
    draftStore,
    annotations,
    messagesContainerRef,
    asides,
    onJumpToMark,
  );
  const {
    pickMode,
    activeIntent,
    setActiveIntent,
    boxArmed,
    toggleBoxArmed,
    handleCaptureBox,
    editingPick,
    edit,
    adjustEdge,
    setAdjustEdge,
    liveExcerpt,
    canUndo,
    handleUndo,
    pickTrayOpen,
    setPickTrayOpen,
    enterPickMode,
    activate,
    exitPickMode,
    handleRecolorPick,
    handleRemoveDraftPick,
    handleMoveDraftPick,
    handleClearDraftPicks,
    handleExpandPick,
    handleEditPagePick,
    handleJumpToPick,
  } = picks;

  // A transcript can add a mention. Submit only after the composer displays that revision.
  const spokenSend = useRef<ReturnType<typeof draftStore.getSnapshot> | null>(null);
  useLayoutEffect(() => {
    if (!spokenSend.current) return;
    const current = spokenSend.current === draftStore.getSnapshot();
    spokenSend.current = null;
    if (current) onSend();
  });
  const voice = useVoiceRecorder({
    context: () => {
      const { quotedMsg } = draftStore.getSnapshot();
      return [
        draftStore.textFor(key),
        note,
        ...annotations.map((p) => p.preview),
        ...(quotedMsg?.sources.map((s) => s.content) ?? []),
      ].join(" ");
    },
    // The snapshot changes on chip and advisor edits as well as draft edits.
    sendRevision: draftStore.getSnapshot,
    allowSend: hasDraftPicks,
    contextWs: workspace.id,
    draftKey: key,
    note: pickMode,
    resolveDraftKey: draftStore.resolveDraftKey,
    workspaces,
    disabled,
    onBeforeStart: () => {
      draftStore.textareaRef.current?.blur();
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== draftStore.textareaRef.current &&
        (active instanceof HTMLInputElement ||
          active instanceof HTMLTextAreaElement ||
          active.isContentEditable)
      ) {
        active.blur();
      }
    },
    onNotice,
    onTranscript: (text, id, mode, asNote) => {
      if (asNote) draftStore.setNote(id, appendTranscriptToDraft(draftStore.noteFor(id), text));
      else draftStore.appendTranscript(id, appendTranscriptToDraft(draftStore.textFor(id), text));
      if (id === key && mode === "send" && hasDraftPicks)
        spokenSend.current = draftStore.getSnapshot();
    },
  });
  const wasSending = useRef(false);
  const { sending } = draftStore.getSnapshot();
  useLayoutEffect(() => {
    if (wasSending.current && !sending && !canSend && pickMode) exitPickMode();
    wasSending.current = sending;
  }, [sending, canSend, pickMode, exitPickMode]);
  const consumed = useRef<Activation | null>(null);
  useEffect(() => {
    if (!activation || consumed.current === activation) return;
    consumed.current = activation;
    if (activation.ws !== key) return;
    if (activation.kind === "mic") voice.start();
    else activate(activation.kind);
  }, [activation, key, voice, activate]);
  useLayoutEffect(() => {
    setPicking(pickMode);
    setCapturing(!pickMode && (voice.phase !== "idle" || voice.requesting));
  }, [pickMode, voice.phase, voice.requesting, setPicking, setCapturing]);
  const setPicks = (items: PickItem[]) => draftStore.attachAnnotations(key, items);
  const pending = voice.pending ? <span data-ui-busy="" hidden /> : null;

  return (
    <>
      {voice.phase === "idle" && !voice.requesting && !voice.error && pending}
      {!pickMode && (annotations.length > 0 || note) && (
        <AttachedPicksBar
          picks={annotations}
          note={note}
          onRemove={(key) => setPicks(annotations.filter((p) => p.key !== key))}
          onClear={() => {
            setPicks([]);
            draftStore.setNote(key, "");
          }}
          onPickMore={enterPickMode}
        />
      )}
      {!pickMode && <VoiceErrorBanner voice={voice} />}
      {!pickMode && (
        <VoiceBar voice={voice} targetBusy={targetBusy} onEnterPickMode={enterPickMode} />
      )}
      {pickMode && (
        <SelectionBar
          picks={annotations}
          activeIntent={activeIntent}
          onSelectIntent={setActiveIntent}
          boxArmed={boxArmed}
          onToggleBox={toggleBoxArmed}
          onCaptureBox={handleCaptureBox}
          editingPick={editingPick}
          onCancelEdit={() => edit(null)}
          adjustEdge={adjustEdge}
          onSetAdjustEdge={setAdjustEdge}
          liveExcerpt={liveExcerpt}
          canUndo={canUndo}
          onUndo={handleUndo}
          trayOpen={pickTrayOpen}
          onToggleTray={() => setPickTrayOpen((v) => !v)}
          onRecolor={handleRecolorPick}
          onRemove={handleRemoveDraftPick}
          onMove={handleMoveDraftPick}
          onExpand={handleExpandPick}
          onEditPagePick={handleEditPagePick}
          onJump={handleJumpToPick}
          onClear={handleClearDraftPicks}
          onExit={exitPickMode}
          onSendNow={onSend}
          canSend={!disabled && hasDraftPicks && canSend}
          disabled={disabled}
          targetBusy={targetBusy}
          recipient={!inAside && workspace.agents.length > 1 ? targetAgent : null}
          workspace={workspace}
          asides={asides}
          draftTarget={draftTarget}
          store={draftStore}
          voice={voice}
          annotationNote={note}
          onClearNote={() => draftStore.setNote(key, "")}
        />
      )}
    </>
  );
}
