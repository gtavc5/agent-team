import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { Workspace } from "../domain/client";
import { useServerSelector } from "../state/serverContext";
import { agentQueues } from "../workspace/agents";
import { recipientFor, type PickItem } from "./multiSelect";
import type { ComposerDraftStore } from "./draftStore";
import { useMessagePicks } from "./useMessagePicks";
import { SelectionBar, AttachedPicksBar } from "./SelectionBar";
import { VoiceBar, VoiceErrorBanner } from "./VoiceRecorder";
import { useVoiceRecorder, appendTranscriptToDraft } from "./useVoiceRecorder";

type Activation = { kind: "mic" | "pen"; ws: string };
export default function CaptureTools({
  workspace,
  draftStore,
  messagesContainerRef,
  activation,
  onNotice,
  setPicking,
  setCapturing,
  annotations: attachedPicks,
  targetBusy,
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
  targetBusy: boolean;
  disabled: boolean;
  inAside: boolean;
}) {
  const workspaces = useServerSelector((s) => s.workspaces);
  const picks = useMessagePicks(
    inAside ? undefined : workspace,
    draftStore,
    attachedPicks,
    messagesContainerRef,
  );
  const {
    pickMode,
    activeIntent,
    setActiveIntent,
    boxArmed,
    toggleBoxArmed,
    handleCaptureBox,
    draftPicks,
    editingPick,
    setEditingKey,
    adjustEdge,
    setAdjustEdge,
    liveExcerpt,
    canUndo,
    handleUndo,
    pickTrayOpen,
    setPickTrayOpen,
    annotationNote,
    setAnnotationNote,
    enterPickMode,
    exitPickMode,
    handleRecolorPick,
    handleRemoveDraftPick,
    handleMoveDraftPick,
    handleClearDraftPicks,
    handleExpandPickToBlock,
    handleExpandPickToWhole,
    handleJumpToPick,
    handleAttachPicks,
    handleSendPicksNow,
  } = picks;

  const { agent: targetAgent } = recipientFor(workspace.agents, annotationNote);
  const selectionRevision = useRef(Symbol());
  useLayoutEffect(() => {
    selectionRevision.current = Symbol();
  }, [pickMode, draftPicks, annotationNote]);
  const voice = useVoiceRecorder({
    context: () => {
      if (pickMode) return [annotationNote, ...draftPicks.map((p) => p.preview)].join(" ");
      const { quotedMsg } = draftStore.getSnapshot();
      return [
        draftStore.textFor(workspace.id),
        ...attachedPicks.map((p) => p.preview),
        ...(quotedMsg?.sources.map((s) => s.content) ?? []),
      ].join(" ");
    },
    sendRevision: () =>
      pickMode ? selectionRevision.current : draftStore.revisionFor(workspace.id),
    workspaceId: inAside ? null : workspace.id,
    workspaces,
    disabled: disabled || inAside,
    onBeforeStart: () => draftStore.textareaRef.current?.blur(),
    onNotice,
    onTranscript: (text, id, mode) => {
      if (!id) return;
      const active = id === workspace.id && !inAside;
      if (active && pickMode) {
        if (mode === "send") void handleSendPicksNow(text);
        else picks.appendAnnotationNote(text);
        return;
      }
      draftStore.appendTranscript(id, appendTranscriptToDraft(draftStore.textFor(id), text));
      if (active && mode === "send")
        void draftStore.handleSend({ workspaceId: id, key: id }, workspace.agents);
    },
  });
  const consumed = useRef<Activation | null>(null);
  useEffect(() => {
    if (!activation || consumed.current === activation) return;
    consumed.current = activation;
    if (activation.ws !== workspace.id || inAside) return;
    if (activation.kind === "mic") voice.start();
    else if (pickMode) exitPickMode();
    else enterPickMode();
  }, [activation, workspace.id, inAside, voice, pickMode, exitPickMode, enterPickMode]);
  useLayoutEffect(() => {
    setPicking(pickMode);
    setCapturing(!inAside && !pickMode && (voice.phase !== "idle" || voice.requesting));
  }, [pickMode, voice.phase, voice.requesting, inAside, setPicking, setCapturing]);
  const setPicks = (items: PickItem[]) => draftStore.attachAnnotations(workspace.id, items);
  const pending = voice.pending ? <span data-ui-busy="" hidden /> : null;
  if (inAside) return pending;
  return (
    <>
      {voice.phase === "idle" && !voice.requesting && !voice.error && pending}
      {attachedPicks.length > 0 && (
        <AttachedPicksBar
          picks={attachedPicks}
          onRemove={(key) => setPicks(attachedPicks.filter((p) => p.key !== key))}
          onClear={() => setPicks([])}
          onPickMore={enterPickMode}
        />
      )}
      {!pickMode && <VoiceErrorBanner voice={voice} />}
      {!pickMode && (
        <VoiceBar voice={voice} targetBusy={targetBusy} onEnterPickMode={enterPickMode} />
      )}
      {pickMode && (
        <SelectionBar
          picks={draftPicks}
          activeIntent={activeIntent}
          onSelectIntent={setActiveIntent}
          boxArmed={boxArmed}
          onToggleBox={toggleBoxArmed}
          onCaptureBox={handleCaptureBox}
          editingPick={editingPick}
          onCancelEdit={() => {
            setEditingKey(null);
            setAdjustEdge(null);
          }}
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
          onExpandBlock={handleExpandPickToBlock}
          onExpandWhole={handleExpandPickToWhole}
          onJump={handleJumpToPick}
          onClear={handleClearDraftPicks}
          onExit={exitPickMode}
          onAttach={handleAttachPicks}
          onSendNow={() => {
            void handleSendPicksNow();
          }}
          canSend={!disabled}
          targetBusy={!!targetAgent && agentQueues(targetAgent)}
          targetName={targetAgent?.name}
          voice={voice}
          annotationNote={annotationNote}
          onClearNote={() => setAnnotationNote("")}
        />
      )}
    </>
  );
}
