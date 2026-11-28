const statuses = [
  "queued",
  "running",
  "completed",
  "failed",
  "partial",
  "paused",
  "stopped",
  "rejected",
] as const;
export type SubagentStatus = (typeof statuses)[number];
export const isSubagentStatus = (value: unknown): value is SubagentStatus =>
  statuses.some((s) => s === value);

export function isOutstandingSubagentStatus(status: SubagentStatus | undefined): boolean {
  return status === "queued" || status === "running";
}
