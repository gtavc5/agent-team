import { useEffect, useRef } from "react";
import type { TelemetryConfirmation } from "../../../shared/telemetry";
import { recordTelemetry } from "../ui/telemetry";
import { useWorkspaceT } from "../ui/i18n/workspace";
import { DialogFrame } from "./DialogFrame";

// For destructive actions, focus Cancel so Enter cannot confirm on open.
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger = false,
  disabledReason,
  telemetryAction,
  onConfirm,
  onClose,
}: {
  title: string;
  body: string;
  confirmLabel?: string;
  danger?: boolean;
  disabledReason?: string;
  telemetryAction?: TelemetryConfirmation;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const tr = useWorkspaceT();
  const resolvedConfirmLabel = confirmLabel ?? tr("confirm");
  const opened = useRef<TelemetryConfirmation>(undefined);
  useEffect(() => {
    if (telemetryAction && opened.current !== telemetryAction)
      recordTelemetry(telemetryAction, "open");
    opened.current = telemetryAction;
  }, [telemetryAction]);
  const cancel = () => {
    if (telemetryAction) recordTelemetry(telemetryAction, "cancel");
    onClose();
  };
  return (
    <DialogFrame title={title} className="dialog-confirm" onClose={cancel}>
      <p className="dialog-body">{body}</p>
      {disabledReason && (
        <p className="dialog-body" role="status">
          {disabledReason}
        </p>
      )}
      <div className="dialog-actions">
        <button
          data-dialog-focus={danger ? "" : undefined}
          type="button"
          className="btn-secondary"
          onClick={cancel}
        >
          {tr("cancel")}
        </button>
        <button
          data-dialog-focus={danger ? undefined : ""}
          type="button"
          disabled={!!disabledReason}
          className={danger ? "btn-danger" : "btn-primary"}
          onClick={() => {
            if (telemetryAction) recordTelemetry(telemetryAction, "confirm");
            onConfirm();
            onClose();
          }}
        >
          {resolvedConfirmLabel}
        </button>
      </div>
    </DialogFrame>
  );
}
