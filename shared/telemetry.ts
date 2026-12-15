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
  "project.delete",
  "agent.effort",
  "agent.reporting",
  "aside.send",
  "aside.invite",
  "aside.promote",
  "aside.effort_override",
  "schedule.create",
  "schedule.cancel",
  "schedule.send_now",
  "schedule.dismiss",
  "chat.file_link",
  "chat.send",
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
  "files.ask",
  "board.ask_lead",
  "usage.open",
  "sidebar.archive_toggle",
  "quota.refresh",
  "dialog.add_agent",
  "dialog.add_project",
  "dialog.add_session",
  "dialog.respond",
] as const;
// Older clients and stored history still use these names.
export const LEGACY_TELEMETRY_ACTIONS = [
  "chat.cancel_wakeup",
  "sidebar.search",
  "stats.turn_toggle",
  "stats.step_toggle",
  "stats.load_more",
  "usage.records",
] as const;
export const TELEMETRY_ACTIONS = [
  ...ACTIVE_TELEMETRY_ACTIONS,
  ...LEGACY_TELEMETRY_ACTIONS,
] as const;
export const TELEMETRY_BATCH_MAX = 50;
export const TELEMETRY_MAX_ACTION_GAP = 60_000;

export type TelemetryLayout = (typeof TELEMETRY_LAYOUTS)[number];
export type TelemetryOutcome = (typeof TELEMETRY_OUTCOMES)[number];
export type TelemetryAction = (typeof TELEMETRY_ACTIONS)[number];
export type TelemetryConfirmation = Extract<TelemetryAction, `confirm.${string}`>;

export interface TelemetryEvent {
  ts: number;
  layout: TelemetryLayout;
  action: TelemetryAction;
  outcome: TelemetryOutcome;
}

export interface TelemetryBatch {
  tab_run_id: string;
  events: TelemetryEvent[];
}
