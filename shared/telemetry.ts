// Semantic UI actions only. Never add free text or entity identifiers here.
export const TELEMETRY_LAYOUTS = ["narrow", "wide"] as const;
export const TELEMETRY_OUTCOMES = [
  "trigger",
  "open",
  "confirm",
  "cancel",
  "activate",
  "stayed",
  "switched",
] as const;
export const ACTIVE_TELEMETRY_ACTIONS = [
  "confirm.clear_context",
  "confirm.remove_agent",
  "confirm.delete_session",
  "panel.files",
  "panel.diff",
  "panel.agents",
  "panel.stats",
  "panel.board",
  "panel.notes",
  "panel.issues",
  "panel.close",
  "workspace.switch",
  "workspace.sidebar_switch",
  "workspace.archive",
  "workspace.restore",
  "workspace.purge_archived",
  "project.rename",
  "project.archive",
  "project.seal",
  "project.unseal",
  "project.delete",
  "agent.effort",
  "agent.reporting",
  "aside.send",
  "aside.invite",
  "aside.effort_override",
  "schedule.create",
  "schedule.cancel",
  "schedule.send_now",
  "schedule.dismiss",
  "chat.file_link",
  "chat.send",
  "context.step_select",
  "context.raw_view",
  "context.load_older",
  "chat.send_quote_same",
  "chat.send_quote_cross",
  "chat.stop",
  "chat.jump_latest",
  "chat.quote",
  "chat.quote_jump",
  "chat.history_page",
  "chat.diagram_preview",
  "chat.cancel_queued",
  "chat.steer_queued",
  "trace.step_toggle",
  "trace.subagent_toggle",
  "trace.subagent_page",
  "trace.tool_toggle",
  "trace.load_details",
  "search.start",
  "search.jump",
  "usage.open",
  "sidebar.archive_toggle",
  "quota.refresh",
  "dialog.add_agent",
  "dialog.add_project",
  "dialog.add_session",
  "dialog.respond",
  "needs.dismiss",
] as const;
// Older clients and stored history still use these names.
export const LEGACY_TELEMETRY_ACTIONS = [
  "sidebar.search",
  "stats.turn_toggle",
  "stats.step_toggle",
  "usage.records",
] as const;
export const TELEMETRY_ACTIONS = [
  ...ACTIVE_TELEMETRY_ACTIONS,
  ...LEGACY_TELEMETRY_ACTIONS,
] as const;
export const TELEMETRY_BATCH_MAX = 50;
export const TELEMETRY_MAX_ACTION_GAP = 60_000;

export const NEEDS_DISMISS_ROLES = [
  "lead",
  "worker",
  "worker_unreported",
  "worker_isolated",
  "chat",
] as const;
export const NEEDS_DISMISS_REASONS = [
  "Ask",
  "Confirm",
  "Failed",
  "Input",
  "Missed",
  "Review",
  "Select",
] as const;
export const NEEDS_DISMISS_WORKSPACE_STATES = ["idle", "working", "waiting", "error"] as const;
export const NEEDS_DISMISS_DIALOG_METHODS = [
  "questions",
  "confirm",
  "select",
  "input",
  "editor",
] as const;

export type TelemetryLayout = (typeof TELEMETRY_LAYOUTS)[number];
export type TelemetryOutcome = (typeof TELEMETRY_OUTCOMES)[number];
export type TelemetryAction = (typeof TELEMETRY_ACTIONS)[number];
export type TelemetryConfirmation = Extract<TelemetryAction, `confirm.${string}`>;
export type NeedsDismissRole = (typeof NEEDS_DISMISS_ROLES)[number];
export type NeedsDismissReason = (typeof NEEDS_DISMISS_REASONS)[number];
export type NeedsDismissWorkspaceState = (typeof NEEDS_DISMISS_WORKSPACE_STATES)[number];
export type NeedsDismissDialogMethod = (typeof NEEDS_DISMISS_DIALOG_METHODS)[number];

// Structured local-debug context for `needs.dismiss`: opaque IDs and state
// enums only — no display names, chat text, or filesystem paths.
export interface NeedsDismissalDetail {
  workspace_id: string;
  project_id: string | null;
  role: NeedsDismissRole;
  reasons: NeedsDismissReason[];
  workspace_state: NeedsDismissWorkspaceState;
  unread: number;
  is_active: boolean;
  pending_lead_review: boolean;
  has_terminal_failure: boolean;
  failed_aside_count: number;
  missed_count: number;
  dialog_methods: NeedsDismissDialogMethod[];
  idle_ms: number;
}

export interface TelemetryEvent {
  ts: number;
  layout: TelemetryLayout;
  action: TelemetryAction;
  outcome: TelemetryOutcome;
  detail?: NeedsDismissalDetail;
}

export interface TelemetryBatch {
  tab_run_id: string;
  events: TelemetryEvent[];
}
