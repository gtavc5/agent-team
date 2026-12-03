import { QuestionForm } from "./QuestionForm";
import { useEffect, useState } from "react";
import type { UiDialogAnswer, UiDialogRequest } from "../state/useServer";

import { DialogFrame } from "./DialogFrame";

export function UiDialogModal({
  dialog,
  onRespond,
  onDraftChange,
  onStop,
}: {
  dialog: UiDialogRequest;
  onDraftChange: (dialog: UiDialogRequest, value: string) => void;
  onStop?: () => void;
  onRespond: (dialog: UiDialogRequest, answer: UiDialogAnswer) => boolean;
}) {
  const value = dialog.draft ?? dialog.prefill ?? "";
  const answered = dialog.answeredEpoch !== undefined;
  const [now, setNow] = useState(() => Date.now());
  const respond = (answer: UiDialogAnswer) => {
    if (!answered) onRespond(dialog, answer);
  };
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const remainingMs = Math.max(0, dialog.expiresAt - now);
  const remaining = Math.ceil(remainingMs / 1000);
  const cancel = (
    <button
      type="button"
      className="btn-secondary"
      disabled={answered}
      onClick={() => respond({ cancelled: true })}
    >
      Cancel
    </button>
  );

  return (
    <DialogFrame
      title={dialog.title}
      titleAside={
        <span
          className={`ui-dialog-countdown${remainingMs === 0 ? " expired" : ""}`}
          aria-label="Time remaining"
        >
          {remainingMs > 0 ? `${remaining}s remaining` : "expired"}
        </span>
      }
      className={`ui-dialog ui-dialog-${dialog.method}`}
      overlayClass="ui-dialog-overlay"
      priority={2}
      onClose={() => respond({ cancelled: true })}
      closeOnOverlay={false}
      initialFocus="input, textarea, [data-dialog-primary]"
    >
      {dialog.message && <p className="dialog-body ui-dialog-message">{dialog.message}</p>}

      {dialog.method === "questions" && onStop && (
        <QuestionForm
          dialog={dialog}
          disabled={answered}
          cancel={cancel}
          stop={onStop}
          submit={(answers) => respond({ answers })}
        />
      )}

      {dialog.method === "select" && (
        <div className="ui-dialog-options" role="group" aria-label="Choices">
          {(dialog.options ?? []).map((option, index) => (
            <button
              key={`${index}:${option}`}
              type="button"
              className="ui-dialog-option"
              data-dialog-primary={index === 0 ? "" : undefined}
              disabled={answered}
              onClick={() => respond({ value: option })}
            >
              {option}
            </button>
          ))}
        </div>
      )}

      {dialog.method === "confirm" && (
        <div className="dialog-actions">
          {cancel}
          <button
            type="button"
            className="btn-primary"
            data-dialog-primary
            disabled={answered}
            onClick={() => respond({ confirmed: true })}
          >
            Confirm
          </button>
        </div>
      )}

      {(dialog.method === "input" || dialog.method === "editor") && (
        <form
          className="ui-dialog-response"
          onSubmit={(event) => {
            event.preventDefault();
            respond({ value });
          }}
        >
          <label className="dialog-field">
            <span>Response</span>
            {dialog.method === "input" ? (
              <input
                value={value}
                placeholder={dialog.placeholder}
                disabled={answered}
                onChange={(event) => onDraftChange(dialog, event.target.value)}
              />
            ) : (
              <textarea
                className="ui-dialog-editor"
                value={value}
                placeholder={dialog.placeholder}
                disabled={answered}
                rows={8}
                onChange={(event) => onDraftChange(dialog, event.target.value)}
              />
            )}
          </label>
          <div className="dialog-actions">
            {cancel}
            <button type="submit" className="btn-primary" disabled={answered}>
              Submit
            </button>
          </div>
        </form>
      )}

      {dialog.method === "select" && <div className="dialog-actions">{cancel}</div>}
      {(answered || dialog.rejection) && (
        <div className="ui-dialog-sent" role="status">
          {answered ? "Answer sent; waiting for the session…" : dialog.rejection}
        </div>
      )}
    </DialogFrame>
  );
}
