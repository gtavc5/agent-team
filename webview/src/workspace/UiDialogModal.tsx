import { QuestionForm } from "./QuestionForm";
import type { UiDialogAnswer, UiDialogRequest } from "../domain/client";
import { CopyButton } from "../ui/CopyButton";
import { formatDialogCountdown, useCountdownNow } from "../ui/useCountdownNow";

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
  const now = useCountdownNow(dialog.expiresAt);
  const countdown = formatDialogCountdown(dialog.expiresAt, now);
  const expired = Boolean(dialog.expired || countdown.expired);
  const submitDisabled = answered || expired;
  const respond = (answer: UiDialogAnswer) => {
    if (answered) return;
    if (expired && !answer.cancelled) return;
    onRespond(dialog, answer);
  };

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
          className={`ui-dialog-countdown${expired ? " expired" : ""}`}
          aria-label="Time remaining"
        >
          {expired ? "Expired" : countdown.label}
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
          expired={expired}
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
              disabled={submitDisabled}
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
            disabled={submitDisabled}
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
                readOnly={expired}
                onChange={(event) => onDraftChange(dialog, event.target.value)}
              />
            ) : (
              <textarea
                className="ui-dialog-editor"
                value={value}
                placeholder={dialog.placeholder}
                disabled={answered}
                readOnly={expired}
                rows={8}
                onChange={(event) => onDraftChange(dialog, event.target.value)}
              />
            )}
          </label>
          <div className="dialog-actions">
            {expired && value && (
              <CopyButton
                className="btn-secondary icon-btn"
                label="Copy draft"
                text={() => value}
                source={value}
              />
            )}
            {cancel}
            <button type="submit" className="btn-primary" disabled={submitDisabled}>
              Submit
            </button>
          </div>
        </form>
      )}

      {dialog.method === "select" && <div className="dialog-actions">{cancel}</div>}
      {(answered || expired || dialog.rejection) && (
        <div className="ui-dialog-sent" role="status">
          {answered
            ? "Answer sent; waiting for the session…"
            : (dialog.rejection ?? "This request has expired.")}
        </div>
      )}
    </DialogFrame>
  );
}
