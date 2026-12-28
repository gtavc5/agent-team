import type { ExpiredDialogNotice, UiDialogRequest } from "../domain/client";
import { expiredDraftText } from "../state/questionDrafts";
import { useExpiredDialogs, useServerClient, useServerSelector } from "../state/serverContext";
import { dialogSessionId, uiDialogKey, type selectUiDialogs } from "../state/uiDialogs";
import { CopyButton } from "../ui/CopyButton";
import { Toast } from "../ui/Toast";
import { formatDialogCountdown, useCountdownNow } from "../ui/useCountdownNow";

export function DialogPreview({
  dialog,
  session,
  onOpen,
}: {
  dialog: UiDialogRequest;
  session?: string;
  onOpen: () => void;
}) {
  const now = useCountdownNow(dialog.expiresAt);
  const countdown = formatDialogCountdown(dialog.expiresAt, now);
  return (
    <div className="dialog-preview">
      <div className="dialog-preview-head">
        {session ? (
          <strong className="clip">{session}</strong>
        ) : (
          <span className="decision-tag">decision</span>
        )}
        <span
          className={`ui-dialog-countdown${countdown.expired ? " expired" : ""}`}
          aria-label="Time remaining"
          aria-live="off"
        >
          {countdown.label}
        </span>
        <button
          type="button"
          className={session ? "btn-inline btn-quiet" : "panel-btn"}
          onClick={onOpen}
        >
          {session ? "Open session" : "Open & answer"}
        </button>
      </div>
      {dialog.questions?.length ? (
        dialog.questions.map((q) => (
          <div key={q.id}>
            <div>{q.question}</div>
            {q.options.length > 0 && (
              <div className="dialog-preview-options">
                {q.options.map((o) => (
                  <span key={o.label}>{o.label}</span>
                ))}
              </div>
            )}
          </div>
        ))
      ) : (
        <div>
          {dialog.title}
          {dialog.message && <div>{dialog.message}</div>}
        </div>
      )}
    </div>
  );
}

export function DraftNotice({
  notice,
  session,
  onDismiss,
}: {
  notice: ExpiredDialogNotice;
  session?: string;
  onDismiss: (key: string) => void;
}) {
  const text = expiredDraftText(notice.questions, notice.draft, notice.textDraft);
  return (
    <div className="dialog-preview draft-notice">
      <div>
        <strong>
          {session && `${session}: `}
          {notice.title}
        </strong>
        <div>{notice.reason}</div>
      </div>
      {text && (
        <CopyButton
          className="btn-inline icon-btn"
          label="Copy draft"
          text={() => text}
          source={text}
        />
      )}
      <button type="button" className="btn-inline btn-quiet" onClick={() => onDismiss(notice.key)}>
        Dismiss
      </button>
    </div>
  );
}

export function WorkspaceDialogAlert({
  requests: { currentDialog, otherDialogs, otherDialogCount },
  onSelectWorkspace,
}: {
  requests: ReturnType<typeof selectUiDialogs>;
  onSelectWorkspace: (id: string) => void;
}) {
  const client = useServerClient();
  const expired = useExpiredDialogs();
  const visible = !currentDialog && (otherDialogs.length > 0 || expired.length > 0);
  const workspaces = useServerSelector((s) => (visible ? s.workspaces : null));
  if (!workspaces) return null;
  const name = (id: string) => {
    const root = dialogSessionId(id, client.getState().asides);
    return workspaces.find((w) => w.id === root)?.name || "Session";
  };
  return (
    <Toast
      role="alert"
      tone="warning"
      title={
        otherDialogCount === 0
          ? "Request closed"
          : otherDialogCount === 1
            ? "1 session needs you"
            : `${otherDialogCount} sessions need you`
      }
    >
      <div className="ui-dialog-alert">
        {otherDialogs.map((dialog) => (
          <DialogPreview
            key={uiDialogKey(dialog)}
            dialog={dialog}
            session={name(dialog.workspaceId)}
            onOpen={() => onSelectWorkspace(dialog.workspaceId)}
          />
        ))}
        {expired.map((notice) => (
          <DraftNotice
            key={notice.key}
            notice={notice}
            session={name(notice.workspaceId)}
            onDismiss={client.dismissExpiredDialog}
          />
        ))}
      </div>
    </Toast>
  );
}
