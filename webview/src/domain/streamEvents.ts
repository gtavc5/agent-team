import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import type { StreamEvent, SubAgentInfo } from "./client";

export const SUBAGENT_KINDS = new Set([
  "subagent_start",
  "subagent_progress",
  "subagent_done",
  "subagent_enrichment",
]);
export function isSubagentEvent(e: StreamEvent): boolean {
  return SUBAGENT_KINDS.has(e.kind);
}

export function findSubagentEvent(
  events: readonly StreamEvent[],
  kind: "subagent_start" | "subagent_progress",
  taskId: string,
): number {
  return events.findIndex((e) => e.kind === kind && e.subagent?.taskId === taskId);
}

export function upsertSubagentProgress(
  events: readonly StreamEvent[],
  progress: StreamEvent,
  taskId: string,
): StreamEvent[] {
  const next = [...events];
  const i = findSubagentEvent(next, "subagent_progress", taskId);
  if (i < 0) next.push(progress);
  else next[i] = { ...progress, subagent: mergeSubagentInfo(next[i].subagent, progress.subagent!) };
  return next;
}

export function mergeSubagentInfo(
  prev: SubAgentInfo | undefined,
  next: SubAgentInfo,
): SubAgentInfo {
  if (!prev) return next;
  return {
    ...prev,
    ...next,
    // Lifecycle frames are sparse, and a stripped terminal frame may say 0.
    description: prev.description || next.description,
    agentType: next.agentType ?? prev.agentType,
    model: next.model ?? prev.model,
    effort: next.effort ?? prev.effort,
    taskType: next.taskType ?? prev.taskType,
    lastTool: next.lastTool ?? prev.lastTool,
    summary: next.summary ?? prev.summary,
    eventCount: next.eventCount ?? prev.eventCount,
    transcriptRevision: next.transcriptRevision ?? prev.transcriptRevision,
  };
}

export function isTerminalSubagent(e: StreamEvent): boolean {
  return (
    e.kind === "subagent_done" ||
    (e.subagent?.status != null && !isOutstandingSubagentStatus(e.subagent.status))
  );
}

export function attachToolResult(events: readonly StreamEvent[], result: StreamEvent) {
  if (result.kind !== "tool_result" || !result.toolUseId) return undefined;
  const index = events.findIndex((e) => e.kind === "tool_use" && e.toolUseId === result.toolUseId);
  if (index < 0) return undefined;
  return {
    index,
    event: {
      ...events[index],
      toolResult: result.content,
      ...(result.isMarkdown && { toolResultIsMarkdown: true }),
      ...(result.isError && { toolResultIsError: true }),
      ...(result.durationMs != null && { durationMs: result.durationMs }),
    },
  };
}
