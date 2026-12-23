import { useT } from "../ui/i18n/chat";
import { useEffect, useRef, useState } from "react";
import { Icon } from "../ui/Icon";
import type { Message } from "../domain/client";
import { canRestoreQueuedDraft } from "../../../shared/queued-draft";

export function PendingDeliveryStatus({ label }: { label: string }) {
  return (
    <span className="delivery-inline" role="status">
      <span className="streaming-dot" aria-hidden="true" /> {label}
    </span>
  );
}

export function QueuedBadge({
  msg,
  hasDraft,
  onCancel,
  onSteer,
  steerPending,
}: {
  msg: Message;
  hasDraft: () => boolean;
  onCancel?: (message: Message) => void;
  onSteer?: () => void;
  steerPending?: boolean;
}) {
  const tr = useT();
  const [confirming, setConfirming] = useState(false);
  const confirmAction = useRef<HTMLButtonElement>(null);
  const cancelAction = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);

  useEffect(() => {
    if (msg.steering) setConfirming(false);
  }, [msg.steering]);
  useEffect(() => {
    if (confirming) confirmAction.current?.focus({ preventScroll: true });
    else if (wasConfirming.current) cancelAction.current?.focus({ preventScroll: true });
    wasConfirming.current = confirming;
    if (!confirming) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setConfirming(false);
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [confirming]);

  const cancellable = onCancel && !msg.steering;
  const canSteer = onSteer && !msg.steering;
  const hasActions = cancellable || canSteer;
  const abort = () => setConfirming(false);
  const request = () => {
    if (!onCancel) return;
    if (hasDraft() && canRestoreQueuedDraft(msg)) setConfirming(true);
    else onCancel(msg);
  };
  return (
    <span
      className={`queued-badge${hasActions ? " queued-badge-actions" : ""}${canSteer ? " queued-badge-steerable" : ""}${confirming && cancellable ? " queued-badge-confirm" : ""}`}
      title={msg.steering ? tr("sentRunning") : undefined}
      aria-busy={steerPending && !msg.steering ? true : undefined}
    >
      <span
        className="queued-label"
        title={confirming && cancellable ? tr("composerHasDraft") : undefined}
      >
        {msg.steering ? tr("steeringBadge") : confirming && cancellable ? "!" : tr("queuedBadge")}
      </span>
      {canSteer && !(confirming && cancellable) ? (
        <button
          key="steer"
          className="queued-cancel queued-steer"
          title={tr("steerAction")}
          aria-label={tr("steerAction")}
          disabled={steerPending}
          onClick={onSteer}
        >
          <Icon name="up" />
        </button>
      ) : cancellable ? (
        <button
          key="confirm"
          ref={confirmAction}
          className="queued-cancel queued-confirm-action"
          title={tr("cancelQueuedReplace")}
          aria-label={tr("cancelQueuedReplace")}
          aria-hidden={!confirming}
          tabIndex={confirming ? 0 : -1}
          disabled={steerPending}
          onClick={() => {
            setConfirming(false);
            onCancel(msg);
          }}
        >
          <span className="queued-confirm-glyph" aria-hidden="true">
            <Icon name="check" />
          </span>
        </button>
      ) : null}
      {cancellable && (
        <button
          ref={cancelAction}
          className="queued-cancel"
          title={confirming ? tr("keepQueued") : tr("removeQueue")}
          aria-label={confirming ? tr("keepQueued") : tr("removeQueue")}
          disabled={steerPending}
          onClick={confirming ? abort : request}
        >
          <Icon name="close" />
        </button>
      )}
    </span>
  );
}
