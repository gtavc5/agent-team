import { useEffect, useRef, useState } from "react";
import type { Message } from "../state/useServer";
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
}: {
  msg: Message;
  hasDraft: () => boolean;
  onCancel?: (message: Message) => void;
}) {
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
  const abort = () => setConfirming(false);
  const request = () => {
    if (!onCancel) return;
    if (hasDraft() && canRestoreQueuedDraft(msg)) setConfirming(true);
    else onCancel(msg);
  };
  return (
    <span
      className={`queued-badge${cancellable ? " queued-badge-actions" : ""}${confirming ? " queued-badge-confirm" : ""}`}
      title={msg.steering ? "Sent into the running turn" : undefined}
    >
      <span
        className="queued-label"
        title={confirming ? "Composer already has a draft" : undefined}
      >
        {confirming ? "!" : "queued"}
      </span>
      {cancellable && (
        <>
          <button
            ref={confirmAction}
            className="queued-cancel queued-confirm-action"
            title="Cancel queued message and replace composer draft"
            aria-label="Cancel queued message and replace composer draft"
            aria-hidden={!confirming}
            tabIndex={confirming ? 0 : -1}
            onClick={() => {
              setConfirming(false);
              onCancel(msg);
            }}
          >
            <span className="queued-confirm-glyph" aria-hidden="true">
              ✓
            </span>
          </button>
          <button
            ref={cancelAction}
            className="queued-cancel"
            title={confirming ? "Keep queued message and composer draft" : "Remove from queue"}
            aria-label={confirming ? "Keep queued message and composer draft" : "Remove from queue"}
            onClick={confirming ? abort : request}
          >
            ✕
          </button>
        </>
      )}
    </span>
  );
}
