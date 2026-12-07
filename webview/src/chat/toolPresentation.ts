import { t } from "../ui/i18n/chat";
import type { StreamEvent } from "../domain/client";

// Tools that schedule the session's own future (ScheduleWakeup, cron, schedule_message) get a
// distinct chip so a schedule step reads differently from ordinary work.
const SCHEDULE_TOOLS = new Set([
  "ScheduleWakeup",
  "CronCreate",
  "CronDelete",
  "mcp__panel__schedule_message",
]);

export function chipClassFor(toolName: string | null, kind: string): string {
  if (toolName && SCHEDULE_TOOLS.has(toolName)) return "chip-schedule";
  if (toolName?.startsWith("mcp__panel__")) return "chip-panel";
  return kind === "tool_use" ? "chip-tool" : `chip-${kind}`;
}

// MCP tools arrive as mcp__<server>__<tool>; the panel's own read as plain
// names.
export function chipLabelFor(toolName: string): string {
  if (toolName === "ScheduleWakeup") return t("wakeupChip");
  if (toolName === "mcp__panel__schedule_message") return t("scheduleTool");
  const mcp = toolName.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) return mcp[1] === "panel" ? mcp[2] : `${mcp[1]}/${mcp[2]}`;
  return toolName;
}

export function isRunningTool(e: StreamEvent): boolean {
  return (
    e.kind === "tool_use" && e.toolResult == null && e.resultLength == null && e.durationMs == null
  );
}
