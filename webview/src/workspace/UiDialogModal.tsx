import { QuestionForm } from "./QuestionForm";
import { useWorkspaceT } from "../ui/i18n/workspace";
import type { UiDialogAnswer, UiDialogRequest } from "../domain/client";
import { Icon } from "../ui/Icon";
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
  onRespond: (dialog: UiDialogRequest, answer: UiDialogAnswer, optionIndex?: number) => boolean;
}) {
  const tr = useWorkspaceT();
  const value = dialog.draft ?? dialog.prefill ?? "";
  const answered = dialog.answeredEpoch !== undefined;
  const cancelling = answered && !!dialog.cancelling;
  const submitting = answered && !dialog.cancelling;
  const now = useCountdownNow(dialog.expiresAt);
  const countdown = formatDialogCountdown(dialog.expiresAt, now);
  const expired = Boolean(dialog.expired || countdown.expired);
  const submitDisabled = answered || expired;
  const rejection = expired && dialog.rejection === "Expired" ? undefined : dialog.rejection;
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
      aria-busy={cancelling}
      onClick={() => respond({ cancelled: true })}
    >
      {cancelling ? "Cancelling…" : tr("cancel")}
    </button>
  );

  return (
    <DialogFrame
      title={
        dialog.method === "questions" && dialog.title === "Questions"
          ? tr("questions")
          : dialog.title
      }
      titleAside={
        <span
          className={`ui-dialog-countdown${expired ? " expired" : ""}`}
          aria-label={expired ? undefined : tr("timeRemainingLabel")}
          role={expired ? "status" : undefined}
        >
          {expired ? tr("expiredTitle") : countdown.label}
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
        <div className="ui-dialog-options" role="group" aria-label={tr("choicesLabel")}>
          {(dialog.options ?? []).map((option, index) => (
            <button
              key={`${index}:${option}`}
              type="button"
              className="ui-dialog-option"
              data-dialog-primary={index === 0 ? "" : undefined}
              disabled={submitDisabled}
              aria-busy={submitting && dialog.answeredOption === index}
              onClick={() => onRespond(dialog, { value: option }, index)}
            >
              {option}
              {submitting && dialog.answeredOption === index && (
                <Icon name="refresh" className="action-spinning" />
              )}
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
            aria-busy={submitting}
            disabled={submitDisabled}
            onClick={() => respond({ confirmed: true })}
          >
            {submitting ? "Waiting…" : tr("confirm")}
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
            <span>{tr("responseLabel")}</span>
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
                label={tr("copyDraft")}
                text={() => value}
                source={value}
              />
            )}
            {cancel}
            <button
              type="submit"
              className="btn-primary"
              disabled={submitDisabled}
              aria-busy={submitting}
            >
              {submitting ? "Waiting…" : tr("submit")}
            </button>
          </div>
        </form>
      )}

      {dialog.method === "select" && <div className="dialog-actions">{cancel}</div>}
      <div className="ui-dialog-status" role="status">
        {answered ? (
          <span>{cancelling ? "Waiting for cancellation…" : tr("answerSentWaiting")}</span>
        ) : (
          rejection || (expired ? tr("requestExpired") : null)
        )}
      </div>
    </DialogFrame>
  );
}
