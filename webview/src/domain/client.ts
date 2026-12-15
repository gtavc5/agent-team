import type {
  AgentHandoffSeed,
  AsideAdvisorLastReply,
  AsideAdvisorSpec,
  AsideContextMode,
  AsideDisplayItem,
  AsideDividerMeta,
  AsideForkOrigin,
  AsideForwardRefSource,
  AsideGuestPersona,
  AsideInfo,
  AsideMessageMeta,
  AsideParentAgent,
  AsidePersonaPreset,
  AsidePersonaResolution,
  AsideQuoteSource,
  AsideState,
  ReadOnlyEnforcement,
  ResolvedAsidePersona,
} from "../../../shared/aside";
import type { UiDialogRequest as WireDialog } from "../../../shared/ui-dialog";
import type {
  UserProfile,
  WireAgentInfo,
  WireMessage,
  WireProjectInfo,
  WireWorkspaceInfo,
} from "../../../shared/workspace-types";

export {
  ASIDE_GUEST_LIMIT,
  ASIDE_GUEST_POOL,
  asidePrimaryModelId,
  clipAsidePreview,
  countAsideOtherAdvisors,
  countAsideTurns,
  defaultAsideTargetId,
  extractAsideMentions,
  hasInterruptedReplyMarker,
  isAcceptedAsideReply,
  isAsideGuestName,
  isAsideModelCapped,
  isForkableAnchorReply,
  isInterruptedMessage,
  projectAsideDisplayItems,
  resolveAsidePersona,
} from "../../../shared/aside";
export type {
  AgentHandoffSeed,
  AsideAdvisorLastReply,
  AsideAdvisorSpec,
  AsideContextMode,
  AsideDisplayItem,
  AsideDividerMeta,
  AsideForkOrigin,
  AsideForwardRefSource,
  AsideGuestPersona,
  AsideInfo,
  AsideMessageMeta,
  AsideParentAgent,
  AsidePersonaPreset,
  AsidePersonaResolution,
  AsideQuoteSource,
  AsideState,
  ReadOnlyEnforcement,
  ResolvedAsidePersona,
};
export type { OutputSpeed, OutputSpeedBasis } from "../../../shared/output-speed";
export type {
  CompactPhase,
  NoticeLevel,
  StreamEvent,
  SubAgentInfo,
  ThinkingStats,
  ToolInput,
} from "../../../shared/stream-events";
export { isContextClearedMessage, originLabel } from "../../../shared/workspace-types";
export type {
  AgentPreset,
  AsideResult,
  Backend,
  BackgroundTask,
  BrokenIssueModule,
  BrokenObjective,
  CheckState,
  CodexAuthState,
  CodexAuthStatus,
  CommandInfo,
  CommandsByAgent,
  Evidence,
  ForwardRef,
  GitInfo,
  HostInfo,
  Issue,
  IssueGroup,
  IssueModule,
  IssueModules,
  IssueState,
  MessageImage,
  MessageKind,
  MessageOrigin,
  MessageQuote,
  MessageStatus,
  ModelOption,
  Objective,
  ObjectiveDecision,
  ObjectiveStatus,
  ObjectiveTask,
  PrInfo,
  Priority,
  ProjectLead,
  ProjectLink,
  ProjectRole,
  PrState,
  RunState,
  SearchHit,
  SystemMessageKind,
  SystemStatus,
  TaskState,
  UserProfile,
} from "../../../shared/workspace-types";
export type { UiDialogAnswer, UiDialogMethod } from "../../../shared/ui-dialog";

// One quote-jump contract for composer bars and transcript forward
// references: `messageId` is the anchor (parent) message used as the
// fallback landing row, `asideMessageId` is the quoted aside reply.
// `rootWorkspaceId` is the aside's parent session; an empty value means
// the caller does not know it and the shell resolves it from the aside
// record (never from whichever workspace happens to be active).
export interface AsideJumpTarget {
  rootWorkspaceId: string;
  messageId: string;
  asideId?: string;
  asideMessageId?: string;
}

export type Project = WireProjectInfo;

export interface Message extends WireMessage {
  // Keep the body in place until the separately batched thinking event arrives.
  closingThinking?: string;
}

export type AgentInfo = WireAgentInfo;

// Set before the page reloads itself for a new build: nobody asked for that
// load, so it is no sign that someone is at the screen.
export const AUTO_RELOAD = "agentTeamAutoReload";
// Tracks the target buildId of the last auto-reload so a proxy serving stale
// HTML cannot trap the client in an infinite reload loop.
export const AUTO_RELOAD_TARGET = "agentTeamAutoReloadTarget";

export interface Workspace extends Omit<WireWorkspaceInfo, "messages"> {
  messages: Message[];
  hasMore?: boolean;
  messagesLoaded?: boolean;
  // Connection epoch of the last unpaged history fetch for this workspace:
  // an open aside whose stamp lags the current epoch is stale across a
  // reconnect and must refetch even though cached messages are retained.
  messagesEpoch?: number;
  // An older page has been requested and not yet arrived.
  loadingOlder?: boolean;
}

export type ScheduleAction = "schedule_cancel" | "schedule_send_now" | "schedule_dismiss";

export type ScheduleCreateResult =
  { kind: "created"; runAt: number } | { kind: "rejected"; message: string } | { kind: "unknown" };

export type UserIdentity = UserProfile;

export const DEFAULT_USER: UserIdentity = { name: "You", avatar: "avatars/header.jpg" };

export interface DialogClientState {
  answeredEpoch?: number;
  draft?: string;
  rejection?: string;
}
export type UiDialogRequest = WireDialog & DialogClientState;

export type SendOutcome = "not_sent" | "rejected" | "accepted" | "unknown";

export type CancelQueuedOutcome =
  | { kind: "cancelled"; message?: Message }
  | { kind: "refused" }
  | { kind: "unknown"; removed: boolean };
