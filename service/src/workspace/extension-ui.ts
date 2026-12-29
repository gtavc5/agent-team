import { applyExtensionUi } from "../../../shared/extension-ui";
import type { HostSessionHandle } from "../session/handle";
import type {
  ExtensionUiEvent,
  ExtensionUiSnapshot,
  UiDialogRequest,
  UiDialogResolveReason,
  UiDialogResponder,
  UiDialogResponse,
} from "../session/types";
import type { ExtensionUiNotification } from "./events";
import type { AgentEntry } from "./types";

function dialogKey(agentId: string, generation: number, requestId: string): string {
  return `${agentId}:${generation}:${requestId}`;
}

export class ExtensionUiState {
  private readonly pendingDialogs = new Map<string, UiDialogRequest>();

  constructor(
    private readonly workspaceId: string,
    private readonly emit: (event: ExtensionUiNotification) => void,
  ) {}

  get hasPendingDialogs(): boolean {
    return this.pendingDialogs.size > 0;
  }

  getExtensionUi(agents: Iterable<AgentEntry>): ExtensionUiSnapshot[] {
    const snapshots: ExtensionUiSnapshot[] = [];
    for (const entry of agents) {
      if (entry.live.extensionUi) snapshots.push(entry.live.extensionUi);
    }
    return snapshots;
  }

  getPendingDialogs(): UiDialogRequest[] {
    return [...this.pendingDialogs.values()];
  }

  publish(
    entry: AgentEntry,
    change: ExtensionUiEvent["change"],
    processGeneration = entry.live.extensionUi?.processGeneration ?? 0,
  ): void {
    if (processGeneration < (entry.live.extensionUi?.processGeneration ?? 0)) return;
    const event = {
      workspaceId: this.workspaceId,
      agentId: entry.info.id,
      processGeneration,
      change,
    };
    entry.live.extensionUi = applyExtensionUi(entry.live.extensionUi, event);
    this.emit({ type: "extension_ui", event });
  }

  attachSession(
    agentId: string,
    session: HostSessionHandle,
    getEntry: () => AgentEntry | undefined,
  ): void {
    session.on("extension_ui", ({ processGeneration, change }: ExtensionUiEvent) => {
      const entry = getEntry();
      if (entry?.session === session) this.publish(entry, change, processGeneration);
    });
    session.on("ui_dialog_request", (dialog: UiDialogRequest) => {
      if (getEntry()?.session !== session) return;
      const normalized = { ...dialog, workspaceId: this.workspaceId, agentId };
      this.pendingDialogs.set(
        dialogKey(agentId, normalized.processGeneration, normalized.requestId),
        normalized,
      );
      this.emit({ type: "ui_dialog_request", dialog: normalized });
    });
    session.on("ui_dialog_resolved", (dialog: UiDialogRequest, reason?: UiDialogResolveReason) => {
      const key = dialogKey(agentId, dialog.processGeneration, dialog.requestId);
      const pending = this.pendingDialogs.get(key);
      if (pending) this.dropDialog(key, pending, reason);
    });
  }

  respondToUiDialog(
    agentId: string,
    generation: number,
    requestId: string,
    response: UiDialogResponse,
    actor: UiDialogResponder,
    getSession: () => HostSessionHandle | undefined,
  ) {
    if (actor !== "user") return "forbidden";
    if (!this.pendingDialogs.has(dialogKey(agentId, generation, requestId))) return "not_found";
    return getSession()?.respondToUiDialog?.(requestId, response, actor) ?? "not_found";
  }

  private dropDialog(key: string, dialog: UiDialogRequest, reason?: UiDialogResolveReason): void {
    this.pendingDialogs.delete(key);
    const { workspaceId, agentId, processGeneration, requestId } = dialog;
    this.emit({
      type: "ui_dialog_resolved",
      reason,
      dialog: { workspaceId, agentId, processGeneration, requestId },
    });
  }

  flushPendingDialogs(agentId?: string): void {
    for (const [key, dialog] of this.pendingDialogs) {
      if (agentId === undefined || dialog.agentId === agentId)
        this.dropDialog(key, dialog, "stopped");
    }
  }
}
