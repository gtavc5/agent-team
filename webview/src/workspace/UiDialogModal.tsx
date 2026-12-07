import { QuestionForm } from "./QuestionForm";
import { useEffect, useState } from "react";
import { useWorkspaceT } from "../ui/i18n/workspace";
import type { UiDialogAnswer, UiDialogRequest } from "../domain/client";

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
  const tr = useWorkspaceT();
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
      {tr("cancel")}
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
          className={`ui-dialog-countdown${remainingMs === 0 ? " expired" : ""}`}
          aria-label={tr("timeRemainingLabel")}
        >
          {remainingMs > 0 ? tr("secondsRemaining", { seconds: remaining }) : tr("expired")}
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
        <div className="ui-dialog-options" role="group" aria-label={tr("choicesLabel")}>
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
            {tr("confirm")}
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
              {tr("submit")}
            </button>
          </div>
        </form>
      )}

      {dialog.method === "select" && <div className="dialog-actions">{cancel}</div>}
      {(answered || dialog.rejection) && (
        <div className="ui-dialog-sent" role="status">
          {answered ? tr("answerSentWaiting") : dialog.rejection}
        </div>
      )}
    </DialogFrame>
  );
}
