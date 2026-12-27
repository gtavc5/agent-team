import type { UiDialogIdentity } from "../../../shared/workspace-types";
import type { UiDialogRequest, Workspace } from "../domain/client";

export function uiDialogKey(dialog: UiDialogIdentity): string {
  return [dialog.workspaceId, dialog.agentId, dialog.processGeneration, dialog.requestId].join(":");
}

export function compareUiDialogs(a: UiDialogRequest, b: UiDialogRequest): number {
  return a.createdAt - b.createdAt || a.requestId.localeCompare(b.requestId);
}

// Navigate to the parent, but keep the request identity intact for response and Stop.
export function dialogSessionId(id: string, asides: readonly Workspace[]) {
  return asides.find((a) => a.id === id)?.aside?.parentWorkspaceId ?? id;
}

export function selectUiDialogs(
  dialogs: readonly UiDialogRequest[],
  workspaceId: string | null,
  asides: readonly Workspace[] = [],
) {
  let currentDialog: UiDialogRequest | undefined;
  let otherDialog: UiDialogRequest | undefined;
  const otherWorkspaces = new Set<string>();
  for (const dialog of dialogs) {
    const sessionId = dialogSessionId(dialog.workspaceId, asides);
    if (sessionId === workspaceId) {
      if (!currentDialog || compareUiDialogs(dialog, currentDialog) < 0) currentDialog = dialog;
    } else {
      otherWorkspaces.add(sessionId);
      if (!otherDialog || compareUiDialogs(dialog, otherDialog) < 0) otherDialog = dialog;
    }
  }
  return { currentDialog, otherDialog, otherDialogCount: otherWorkspaces.size };
}
