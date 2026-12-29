import { createHash } from "node:crypto";
import type { Message } from "./types";

export interface ReportReceipt {
  reportId: string;
  digest: string;
  batch: boolean;
}

// A recovery message may contain several reports from the same author.
// Validate the exact saved slice, never search by text or worker name.
export function reportText(row: Message, leadId: string, workerId: string, receipt: ReportReceipt) {
  if (row.kind !== "user") return;
  let text = row.content;
  if (receipt.batch) {
    const parts = row.reportBatch?.parts.filter((p) => p.reportId === receipt.reportId);
    if (
      row.from?.role !== "panel" ||
      row.from.workspaceId !== leadId ||
      parts?.length !== 1 ||
      parts[0].workerWsId !== workerId
    )
      return;
    text = text.slice(parts[0].start, parts[0].end);
  } else if (
    row.from?.role !== "worker" ||
    row.from.workspaceId !== workerId ||
    row.reportKind !== "final"
  )
    return;
  if (createHash("sha256").update(text).digest("hex") === receipt.digest) return text;
}

export interface WorkProbe {
  leadId: string;
  workerId: string;
  messageId: string;
  receipt?: ReportReceipt;
}
