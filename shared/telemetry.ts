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
export const TELEMETRY_ACTIONS = [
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
  "chat.cancel_wakeup", // Legacy event; current clients do not emit it.
  "trace.step_toggle",
  "trace.subagent_toggle",
  "trace.subagent_page",
  "trace.tool_toggle",
  "trace.load_details",
  "stats.turn_toggle",
  "stats.step_toggle",
  "stats.load_more",
  "sidebar.search", // Legacy focus event; current clients do not emit it.
  "search.start",
  "search.jump",
  "files.ask",
  "board.ask_lead",
  "usage.open",
  "usage.records",
  "sidebar.archive_toggle",
  "quota.refresh",
  "dialog.add_agent",
  "dialog.add_project",
  "dialog.add_session",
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
