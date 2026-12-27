import type { selectUiDialogs } from "../state/uiDialogs";
import { Toast } from "../ui/Toast";

export function WorkspaceDialogAlert({
  requests: { currentDialog, otherDialog, otherDialogCount },
  onSelectWorkspace,
}: {
  requests: ReturnType<typeof selectUiDialogs>;
  onSelectWorkspace: (id: string) => void;
}) {
  if (currentDialog || !otherDialog) return null;
  return (
    <Toast
      role="alert"
      tone="warning"
      title={
        otherDialogCount === 1 ? "1 session needs you" : `${otherDialogCount} sessions need you`
      }
    >
      <button
        type="button"
        className="btn-inline btn-quiet"
        onClick={() => onSelectWorkspace(otherDialog.workspaceId)}
      >
        Open session
      </button>
    </Toast>
  );
}
