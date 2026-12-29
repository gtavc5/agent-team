import { useEffect, useRef } from "react";
import type { TelemetryConfirmation } from "../../../shared/telemetry";
import { recordTelemetry } from "../ui/telemetry";
import { useWorkspaceT } from "../ui/i18n/workspace";
import { DialogFrame } from "./DialogFrame";

// Small modal confirmation used for destructive actions (purging archived
// workspaces). Enter confirms, Escape cancels.
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  danger = false,
  telemetryAction,
  onConfirm,
  onClose,
}: {
  title: string;
  body: string;
  confirmLabel?: string;
  danger?: boolean;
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
