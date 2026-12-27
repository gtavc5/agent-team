import { randomUUID } from "node:crypto";
import type { ScheduledMessage } from "../../../shared/schedule";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import {
  ensurePrivateDir,
  restrictPrivateFile,
  yaatLayout,
  type YaatLayout,
} from "../storage/layout";

export type NewScheduledMessage = Pick<
  ScheduledMessage,
  "workspaceId" | "agentId" | "text" | "trigger" | "createdBy"
>;

export interface ScheduleStoreOptions {
  /** Project changes synchronously; defer any dispatch that might reenter the store. */
  onWake: (workspaceId: string) => void;
  now?: () => number;
  heartbeatMs?: number;
  beforeRename?: () => void;
}

type ScheduleSnapshot = { version: 1; entries: ScheduledMessage[] };

function pending({ status }: ScheduledMessage): boolean {
  return status === "scheduled" || status === "due_waiting";
}

function actionable(entry: ScheduledMessage): boolean {
  return pending(entry) || entry.status === "missed";
}

function compareDue(a: ScheduledMessage, b: ScheduledMessage): number {
  return a.trigger.runAt - b.trigger.runAt || a.createdAt - b.createdAt;
}

export class ScheduleStore {
  private readonly layout: YaatLayout;
  private readonly now: () => number;
  private readonly heartbeatMs: number;
  private entries: ScheduledMessage[];
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private lastObserved: number;

  constructor(
    instanceDir: string,
    private readonly options: ScheduleStoreOptions,
  ) {
    this.layout = yaatLayout(instanceDir);
    this.now = options.now ?? Date.now;
    this.heartbeatMs = options.heartbeatMs ?? 30_000;
    const { schedulesFile, root } = this.layout;
    restrictPrivateFile(schedulesFile, root);
    const snapshot = readJson<ScheduleSnapshot>(schedulesFile);
    if (snapshot !== undefined && (snapshot?.version !== 1 || !Array.isArray(snapshot.entries)))
      throw new Error("Invalid schedule store snapshot");
    this.entries = snapshot?.entries ?? [];
    const now = (this.lastObserved = this.now());
    this.updateMany((entry) => {
      if (entry.status === "dispatching") return { ...entry, status: "outcome_unknown" };
      if (
        entry.status === "due_waiting" ||
        (entry.status === "scheduled" && entry.trigger.runAt <= now)
      )
        return { ...entry, status: "missed" };
      return entry;
    }, false);
    this.arm();
  }

  create(input: NewScheduledMessage): ScheduledMessage {
    const now = this.now();
    const start = input.trigger?.runAt;
    if (
      input.trigger?.kind !== "once" ||
      !Number.isInteger(start) ||
      start <= now ||
      start > 8.64e15
    )
      throw new Error("Schedule time must be a valid future timestamp");
    if (typeof input.text !== "string" || !input.text.trim())
      throw new Error("Schedule text is required");
    const id = randomUUID();
    const entry: ScheduledMessage = {
      workspaceId: input.workspaceId,
      ...(input.agentId && { agentId: input.agentId }),
      text: input.text,
      trigger: { kind: "once", runAt: start },
      createdBy: input.createdBy,
      createdAt: now,
      id,
      triggerId: `schedule-${id}`,
      status: "scheduled",
    };
    this.observeClock(now);
    this.commit([...this.entries, entry], [entry.workspaceId]);
    return structuredClone(entry);
  }

  list(workspaceId: string): ScheduledMessage[] {
    return structuredClone(
      this.entries
        .filter((entry) => entry.workspaceId === workspaceId && actionable(entry))
        .sort(compareDue),
    );
  }

  hasPending(workspaceId: string): boolean {
    return this.entries.some((entry) => entry.workspaceId === workspaceId && pending(entry));
  }

  cancel(workspaceId: string, id: string): ScheduledMessage | undefined {
    const entry = this.byId(workspaceId, id);
    if (entry && pending(entry)) return this.replace(entry, { status: "cancelled" });
  }

  sendNow(workspaceId: string, id: string): ScheduledMessage | undefined {
    const entry = this.byId(workspaceId, id);
    if (entry?.status !== "missed") return;
    this.observeClock(this.now());
    return this.replace(entry, {
      status: "due_waiting",
      trigger: { kind: "once", runAt: Math.min(entry.trigger.runAt, this.now()) },
    });
  }

  dismiss(workspaceId: string, id: string): boolean {
    const entry = this.byId(workspaceId, id);
    if (entry?.status !== "missed") return false;
    this.commit(
      this.entries.filter((row) => row !== entry),
      [workspaceId],
    );
    return true;
  }

  invalidate(workspaceId: string, agentId?: string): void {
    this.updateMany((entry) =>
      entry.workspaceId === workspaceId &&
      (agentId === undefined || entry.agentId === agentId) &&
      actionable(entry)
        ? { ...entry, status: "cancelled" }
        : entry,
    );
  }

  claim(
    workspaceId: string,
    agentId: string,
    defaultAgentId?: string,
  ): ScheduledMessage | undefined {
    const now = this.now();
    this.observeClock(now);
    const entry = this.entries
      .filter(
        (row) =>
          row.workspaceId === workspaceId &&
          (row.agentId ?? defaultAgentId) === agentId &&
          pending(row) &&
          row.trigger.runAt <= now,
      )
      .sort(compareDue)[0];
    // Persist the fence and message identity before the caller may write to a backend.
    if (entry) return this.replace(entry, { status: "dispatching", messageId: entry.triggerId });
  }

  markDispatched(workspaceId: string, triggerId: string): ScheduledMessage | undefined {
    const entry = this.byTrigger(workspaceId, triggerId);
    if (entry?.status === "dispatching" || entry?.status === "outcome_unknown")
      return this.replace(entry, { status: "dispatched", dispatchedAt: this.now() });
  }

  markOutcomeUnknown(workspaceId: string, triggerId: string): ScheduledMessage | undefined {
    const entry = this.byTrigger(workspaceId, triggerId);
    if (entry?.status === "dispatching") return this.replace(entry, { status: "outcome_unknown" });
  }

  markCancelled(workspaceId: string, triggerId: string): ScheduledMessage | undefined {
    const entry = this.byTrigger(workspaceId, triggerId);
    if (entry?.status === "dispatching") return this.replace(entry, { status: "cancelled" });
  }

  complete(workspaceId: string, triggerId: string): ScheduledMessage | undefined {
    const entry = this.byTrigger(workspaceId, triggerId);
    if (entry?.status === "dispatched" && entry.turnCompletedAt === undefined)
      return this.replace(entry, { turnCompletedAt: this.now() });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private byId(workspaceId: string, id: string): ScheduledMessage | undefined {
    return this.entries.find((entry) => entry.workspaceId === workspaceId && entry.id === id);
  }

  private byTrigger(workspaceId: string, triggerId: string): ScheduledMessage | undefined {
    return this.entries.find(
      (entry) => entry.workspaceId === workspaceId && entry.triggerId === triggerId,
    );
  }

  private replace(entry: ScheduledMessage, patch: Partial<ScheduledMessage>): ScheduledMessage {
    const updated = { ...entry, ...patch };
    this.commit(
      this.entries.map((row) => (row === entry ? updated : row)),
      [entry.workspaceId],
    );
    return structuredClone(updated);
  }

  private updateMany(update: (entry: ScheduledMessage) => ScheduledMessage, notify = true): void {
    const changed = new Set<string>();
    const next = this.entries.map((entry) => {
      const updated = update(entry);
      if (updated !== entry) changed.add(entry.workspaceId);
      return updated;
    });
    if (changed.size) this.commit(next, notify ? changed : []);
  }

  private commit(entries: ScheduledMessage[], wake: Iterable<string>): void {
    const { root, stateDir, schedulesFile } = this.layout;
    ensurePrivateDir(stateDir, root);
    writeAtomicJson(
      schedulesFile,
      { version: 1, entries } satisfies ScheduleSnapshot,
      this.options.beforeRename,
    );
    this.entries = entries;
    this.arm();
    for (const workspaceId of wake) {
      try {
        this.options.onWake(workspaceId);
      } catch (error) {
        // A projection failure must not make the caller mistake a durable claim for a failed write.
        console.error(`[schedule] Unable to wake workspace ${workspaceId}`, error);
      }
    }
  }

  // A turn can settle on resume before the overdue timer gets an event-loop turn. Check the
  // same wall-clock fence on both paths, before allowing any handoff or explicit Send now.
  private observeClock(now: number): void {
    if (now - this.lastObserved > 3 * this.heartbeatMs) {
      this.updateMany((entry) =>
        entry.status === "due_waiting" ||
        (entry.status === "scheduled" && entry.trigger.runAt <= now)
          ? { ...entry, status: "missed" }
          : entry,
      );
    }
    this.lastObserved = now;
  }

  private arm(retry = false): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    const now = this.now();
    let delay = Infinity;
    for (const entry of this.entries) {
      if (pending(entry))
        delay = Math.min(
          delay,
          this.heartbeatMs,
          retry ? Infinity : this.lastObserved + this.heartbeatMs - now,
        );
      if (entry.status === "scheduled" && !retry)
        delay = Math.min(delay, entry.trigger.runAt - now);
    }
    if (delay === Infinity) return;
    this.timer = setTimeout(
      () => {
        try {
          const now = this.now();
          this.observeClock(now);
          this.updateMany((entry) => {
            if (!pending(entry)) return entry;
            const status = entry.trigger.runAt <= now ? "due_waiting" : "scheduled";
            return status === entry.status ? entry : { ...entry, status };
          });
        } catch (error) {
          console.error("[schedule] Unable to advance schedules; will retry", error);
          this.arm(true);
          return;
        }
        this.arm();
      },
      Math.max(1, delay),
    ).unref();
  }
}

export function scheduleAction(
  store: ScheduleStore,
  workspace: {
    id: string;
    isArchived: boolean;
    agents: ReadonlyMap<string, unknown>;
    resolveAgent(id?: string): unknown;
  },
  action: string,
  args: { id?: unknown; agentId?: unknown; runAt?: unknown; text?: unknown },
  createdBy: "user" | "agent",
) {
  const { id: wsId } = workspace;
  if (workspace.isArchived) throw new Error("Archived workspace cannot manage schedules");
  switch (action) {
    case "list":
      return store.list(wsId);
    case "create": {
      const { agentId, text, runAt } = args;
      if (agentId !== undefined && (typeof agentId !== "string" || !workspace.agents.has(agentId)))
        throw new Error("Schedule target agent not found");
      const target = workspace.resolveAgent(agentId);
      if (!target) throw new Error("A schedule needs a writable agent");
      if (typeof runAt !== "number" || typeof text !== "string")
        throw new Error("Expected a message and a future time");
      return store.create({
        workspaceId: wsId,
        agentId,
        text,
        trigger: { kind: "once", runAt },
        createdBy,
      });
    }
    case "cancel":
    case "send_now":
    case "dismiss": {
      if (typeof args.id !== "string") throw new Error("Expected a schedule ID");
      const result =
        action === "cancel"
          ? store.cancel(wsId, args.id)
          : action === "dismiss"
            ? store.dismiss(wsId, args.id)
            : store.sendNow(wsId, args.id);
      if (!result) throw new Error("Schedule is no longer available for this action");
      return result;
    }
    default:
      throw new Error("Unknown schedule action");
  }
}
