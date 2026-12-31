import { estimatedContext } from "../../../shared/context-usage";
import { ACP_COMPACTION_FAILURE, ACP_REPLAY_BUDGET_FAILURE } from "./acp/capabilities";
import type { StreamEvent } from "./types";
import { entries, type NativeSession } from "./pi-storage";
import { optional } from "../storage/regular";
import { row, string, type Row } from "./lf-json";
// Unreadable history cannot prove a lifecycle marker.
export const compactionEntries = (session: NativeSession | undefined, cwd: string) =>
  session && optional(() => entries(session, cwd, "append"));

// Pi emits the hook's notify on the same RPC stream before compaction_end,
// but removes errorMessage when the hook returns { cancel: true }.
export function compactionFailure(message: string) {
  return (
    message.startsWith(ACP_COMPACTION_FAILURE) ||
    message === "Antigravity compaction cancelled." ||
    message.startsWith("Compaction failed: ")
  );
}

export const replayBudgetFailure = ACP_COMPACTION_FAILURE + ACP_REPLAY_BUDGET_FAILURE;

// Pi appends the native compaction before emitting compaction_end. A legacy
// compaction with the same kept entry is not evidence for the current operation.
export function completedCompaction(
  frame: Row,
  window: number | undefined,
  history: () => ReturnType<typeof compactionEntries>,
  floor?: number,
  failure?: string,
) {
  const result = row(frame.result);
  const { tokensBefore: before, estimatedTokensAfter: after, firstKeptEntryId, summary } = result;
  const success = !!frame.result && !frame.aborted && !frame.errorMessage;
  const estimate = typeof after === "number" ? ` → ~${after}` : "";
  const count = typeof before === "number" ? `: ${before}${estimate} tokens` : "";
  const status = frame.aborted
    ? "Compaction aborted"
    : success
      ? row(result.details).mode === "minimal"
        ? "Minimal checkpoint — earlier context omitted. Original history kept."
        : "Context compacted"
      : "Compaction ended";
  const detail = frame.aborted && failure ? `: ${failure}` : "";
  const content =
    string(frame.errorMessage) ?? `${status} (${String(frame.reason)})${count}${detail}`;
  const event: StreamEvent = { kind: "compact", content, phase: success ? "completed" : "failed" };
  if (success) event.context = estimatedContext(after, window);
  const evidence = { type: "compaction", firstKeptEntryId, summary, tokensBefore: before };
  const matches = (entry: unknown) =>
    Object.entries(evidence).every(([k, v]) => row(entry)[k] === v);
  const identifiable = typeof firstKeptEntryId === "string" && typeof summary === "string";
  const found =
    success && identifiable && floor !== undefined
      ? history()?.slice(floor).filter(matches)
      : undefined;
  const piCompactionEntryId = found?.length === 1 ? string(found[0].id) : undefined;
  return { event, marker: success ? { piCompactionEntryId } : undefined };
}
