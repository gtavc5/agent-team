import type { ScheduleStore } from "./schedule-store";
import type { AgentEntry, Message } from "./workspace";

// The transcript is persisted before a receipt is mirrored to the schedule ledger. A crash in
// that gap can lose a mirror update, but cannot create another turn for the same trigger.
export function mirrorScheduleRow(store: ScheduleStore, workspaceId: string, row: Message): void {
  if (!row.triggerId) return;
  try {
    if (row.status === "done") store.markDispatched(workspaceId, row.triggerId);
    else if (row.status === "error") store.markCancelled(workspaceId, row.triggerId);
    else if (row.status === "outcome_unknown") store.markOutcomeUnknown(workspaceId, row.triggerId);
  } catch (error) {
    // A failed mirror cannot undo the durable row or change a backend receipt into a rejection.
    console.error(`[schedule] Could not mirror receipt for ${row.triggerId}`, error);
  }
}

// A fast backend can finish before its start receipt. Only stamp completion when both arrived.
export class ScheduledTurns {
  private readonly active = new WeakMap<AgentEntry, { row: Message; ended: boolean }>();

  begin(entry: AgentEntry, row?: Message): void {
    if (row?.triggerId) this.active.set(entry, { row, ended: false });
    else this.active.delete(entry);
  }

  observe(
    store: ScheduleStore | undefined,
    workspaceId: string,
    entry: AgentEntry,
    ended: boolean,
  ): void {
    const turn = this.active.get(entry);
    if (!turn || !store) return;
    turn.ended ||= ended;
    if (!turn.ended || turn.row.status !== "done") return;
    try {
      store.complete(workspaceId, turn.row.triggerId!);
    } catch (error) {
      console.error(`[schedule] Could not record turn completion for ${turn.row.triggerId}`, error);
    }
    this.active.delete(entry);
  }
}
