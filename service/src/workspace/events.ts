import type { UiDialogIdentity } from "../../../shared/workspace-types";
import type {
  CommandInfo,
  ExtensionUiEvent,
  RunState,
  UiDialogRequest,
  UiDialogResolveReason,
} from "../session/types";
import type { Message } from "./types";

export type ExtensionUiNotification =
  | { type: "extension_ui"; event: ExtensionUiEvent }
  | { type: "ui_dialog_request"; dialog: UiDialogRequest }
  | { type: "ui_dialog_resolved"; dialog: UiDialogIdentity; reason?: UiDialogResolveReason };

// Workspace binds W at the composition boundary; this module has no dependency on it.
export type WorkspaceEvent<W = { readonly id: string }> =
  | ExtensionUiNotification
  | {
      type: "agent_busy";
      workspaceId: string;
      agentId: string;
      streamAt: number;
      clearedFailure: boolean;
    }
  | { type: "agent_idle"; workspaceId: string; agentId: string }
  | { type: "agent_state"; workspaceId: string; agentId: string; state: RunState }
  | { type: "agent_activity"; workspaceId: string; agentId: string; activity: string | null }
  | { type: "commands_update"; workspaceId: string; agentId: string; commands: CommandInfo[] }
  | { type: "session_capabilities"; workspaceId: string; agentId: string }
  | { type: "background_settled"; workspace: W }
  | {
      type: "lead_terminal";
      workspace: W;
      agentId: string;
      reply: Message;
      interrupted: boolean;
      liveTurn: boolean;
    }
  | { type: "lead_stop"; workspace: W; agentId?: string }
  | { type: "user_input"; workspace: W };
