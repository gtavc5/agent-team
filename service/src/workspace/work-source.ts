import type { Message } from "./types";

export interface WorkProbe {
  leadId: string;
  workerId: string;
  messageId: string;
  receipt?: { reportId: string; batch: boolean };
}

// Jump links need only the matching receipt. Only pre-upgrade journals
// without text still read the indicated range of the Lead message.
export function reportRange(
  row: Message,
  leadId: string,
  workerId: string,
  receipt: NonNullable<WorkProbe["receipt"]>,
) {
  if (!receipt.batch) {
    if (
      row.from?.role === "worker" &&
      row.from.workspaceId === workerId &&
      row.reportKind === "final"
    )
      return { start: 0, end: row.content.length };
    return;
  }
  if (row.from?.role !== "panel" || row.from.workspaceId !== leadId) return;
  const parts = row.reportBatch?.parts.filter((p) => p.reportId === receipt.reportId);
  if (parts?.length !== 1 || parts[0].workerWsId !== workerId) return;
  // slice silently clamps corrupt offsets and can return a neighbouring report.
  const { start, end } = parts[0];
  if (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    start <= end &&
    end <= row.content.length
  )
    return parts[0];
}
