import {
  TRACE_MAX_BYTES,
  TRACE_MAX_EVENTS,
  traceBytes,
  type TracePage,
} from "../../../shared/subagent-trace";
import type {
  AsideResult,
  CancelQueuedOutcome,
  Message,
  ScheduleCreateResult,
  SendOutcome,
} from "../domain/client";

class PendingRegistry<T> {
  private readonly pending = new Map<string, { entry: T; timer: ReturnType<typeof setTimeout> }>();

  register(key: string, entry: T, timeoutMs: number, onTimeout: (entry: T) => void): void {
    this.take(key);
    const timer = setTimeout(() => {
      const pending = this.take(key);
      if (pending !== undefined) onTimeout(pending);
    }, timeoutMs);
    this.pending.set(key, { entry, timer });
  }

  take(key: string): T | undefined {
    const pending = this.pending.get(key);
    if (!pending) return;
    this.pending.delete(key);
    clearTimeout(pending.timer);
    return pending.entry;
  }

  get(key: string): T | undefined {
    return this.pending.get(key)?.entry;
  }

  has(key: string): boolean {
    return this.pending.has(key);
  }

  *values(): IterableIterator<T> {
    for (const { entry } of this.pending.values()) yield entry;
  }

  keys(): IterableIterator<string> {
    return this.pending.keys();
  }

  drain(): T[] {
    const entries = [...this.values()];
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    return entries;
  }
}

export const RECONNECT_RECONCILE_TIMEOUT_MS = 10_000;

function createIntentId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  // randomUUID needs a secure context; getRandomValues also works on plain HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type PendingSend = {
  workspaceId: string;
  onDone: (outcome: SendOutcome, conversational?: boolean) => void;
  expiresAt: number;
  disconnected?: true;
};

export class SendTracker {
  private readonly pending = new PendingRegistry<PendingSend>();

  nextId(): string {
    return createIntentId();
  }

  track(
    requestId: string,
    workspaceId: string,
    onDone: PendingSend["onDone"],
    timeoutMs = 120_000,
  ): void {
    this.pending.register(
      requestId,
      { workspaceId, onDone, expiresAt: Date.now() + timeoutMs },
      timeoutMs,
      (send) => send.onDone("unknown"),
    );
  }

  markDisconnected(): void {
    const now = Date.now();
    for (const id of [...this.pending.keys()]) {
      const send = this.pending.get(id)!;
      if (send.disconnected) continue;
      send.disconnected = true;
      const ms = Math.max(0, Math.min(send.expiresAt - now, RECONNECT_RECONCILE_TIMEOUT_MS));
      this.pending.register(id, send, ms, (entry) => entry.onDone("unknown"));
    }
  }

  reconcileInit(admittedRequestIds: Record<string, Record<string, boolean>> | undefined): void {
    if (!admittedRequestIds) return;
    for (const id of [...this.pending.keys()]) {
      const send = this.pending.get(id);
      const conversational = send && admittedRequestIds[send.workspaceId]?.[id];
      // The snapshot is bounded and may precede admission. A later page can still prove it.
      if (typeof conversational === "boolean") this.accept(id, conversational);
    }
  }

  reconcileMessage(workspaceId: string, message: Message): void {
    const id = message.clientRequestId;
    if (!id || message.kind !== "user") return;
    if (this.pending.get(id)?.workspaceId === workspaceId) {
      this.accept(id, message.clientRequestConversational);
    }
  }

  accept(requestId: string, conversational?: boolean): void {
    this.pending.take(requestId)?.onDone("accepted", conversational);
  }

  reject(requestId: string): void {
    this.pending.take(requestId)?.onDone("rejected");
  }

  notSent(requestId: string): void {
    this.pending.take(requestId)?.onDone("not_sent");
  }

  failAll(): void {
    for (const send of this.pending.drain()) send.onDone("unknown");
  }
}

type CancelQueuedWaiter = {
  workspaceId: string;
  messageId: string;
  removed: boolean;
  onDone: (outcome: CancelQueuedOutcome) => void;
};

export class CancelQueuedTracker {
  private next = 0;
  private readonly pending = new PendingRegistry<CancelQueuedWaiter>();

  nextId(): string {
    return `cancel:${++this.next}`;
  }

  track(
    requestId: string,
    workspaceId: string,
    messageId: string,
    onDone: (outcome: CancelQueuedOutcome) => void,
    timeoutMs = 10_000,
  ): void {
    this.pending.register(
      requestId,
      { workspaceId, messageId, removed: false, onDone },
      timeoutMs,
      (waiter) => this.finishUnknown(waiter),
    );
  }

  noteMessageRemoved(workspaceId: string, messageId: string): void {
    for (const waiter of this.pending.values()) {
      if (waiter.workspaceId === workspaceId && waiter.messageId === messageId) {
        waiter.removed = true;
      }
    }
  }

  resolve(requestId: string, cancelled: unknown, message?: Message): void {
    const waiter = this.pending.take(requestId);
    if (!waiter) return;
    if (cancelled === true) waiter.onDone({ kind: "cancelled", message });
    else if (cancelled === false) waiter.onDone({ kind: "refused" });
    else this.finishUnknown(waiter);
  }

  reject(requestId: string): void {
    this.pending.take(requestId)?.onDone({ kind: "refused" });
  }

  failAll(): void {
    for (const waiter of this.pending.drain()) this.finishUnknown(waiter);
  }

  private finishUnknown(waiter: CancelQueuedWaiter): void {
    waiter.onDone({ kind: "unknown", removed: waiter.removed });
  }
}

export const steerKey = (workspaceId: string, messageId: string): string =>
  `${workspaceId}/${messageId}`;
export const UNKNOWN_STEER_ERROR =
  "Could not confirm steering. Check the message status before trying again.";

type PendingSteer = {
  expectedTurnId: string;
  requestId: string;
  onDone: (error?: string) => void;
};

export class SteerQueuedTracker {
  private next = 0;
  private readonly pending = new PendingRegistry<PendingSteer>();

  constructor(private readonly onPendingChange: (keys: ReadonlySet<string>) => void) {}

  nextId(): string {
    return `steer:${++this.next}`;
  }

  has(workspaceId: string, messageId: string): boolean {
    return this.pending.has(steerKey(workspaceId, messageId));
  }

  pendingKeys(): ReadonlySet<string> {
    return new Set(this.pending.keys());
  }

  track(
    workspaceId: string,
    messageId: string,
    expectedTurnId: string,
    requestId: string,
    onDone: (error?: string) => void,
    timeoutMs = 10_000,
  ): void {
    const key = steerKey(workspaceId, messageId);
    if (this.pending.has(key)) return;
    this.pending.register(key, { expectedTurnId, requestId, onDone }, timeoutMs, (waiter) =>
      this.complete(waiter, UNKNOWN_STEER_ERROR),
    );
    this.onPendingChange(this.pendingKeys());
  }

  resolve(
    workspaceId: string,
    messageId: string,
    requestId: unknown,
    expectedTurnId: unknown,
    ok: unknown,
    error?: unknown,
  ): void {
    const key = steerKey(workspaceId, messageId);
    const waiter = this.pending.get(key);
    if (!waiter || waiter.requestId !== requestId || waiter.expectedTurnId !== expectedTurnId)
      return;
    if (ok === true) this.finish(key);
    else if (ok === false) {
      this.finish(key, typeof error === "string" ? error : "Could not steer the queued message.");
    }
  }

  rejectByRequestId(requestId: string): void {
    for (const key of this.pending.keys()) {
      if (this.pending.get(key)?.requestId === requestId) this.finish(key);
    }
  }

  failAll(error?: string): void {
    for (const key of this.pending.keys()) this.finish(key, error);
  }

  private finish(key: string, error?: string): void {
    const waiter = this.pending.take(key);
    if (waiter) this.complete(waiter, error);
  }

  private complete(waiter: PendingSteer, error?: string): void {
    this.onPendingChange(this.pendingKeys());
    if (error === undefined) waiter.onDone();
    else waiter.onDone(error);
  }
}

export class ScheduleCreateTracker {
  private next = 0;
  private readonly pending = new PendingRegistry<(result: ScheduleCreateResult) => void>();

  nextId(): string {
    return `schedule:${++this.next}`;
  }

  track(
    requestId: string,
    onDone: (result: ScheduleCreateResult) => void,
    timeoutMs = 10_000,
  ): void {
    this.pending.register(requestId, onDone, timeoutMs, (finish) => finish({ kind: "unknown" }));
  }

  resolveCreated(requestId: string, runAt: number): void {
    this.pending.take(requestId)?.({ kind: "created", runAt });
  }

  reject(requestId: string, message: string): void {
    this.pending.take(requestId)?.({ kind: "rejected", message });
  }

  failAll(): void {
    for (const finish of this.pending.drain()) finish({ kind: "unknown" });
  }
}

export class AsideResultTracker {
  private next = 0;
  private readonly pending = new PendingRegistry<(result: AsideResult) => void>();

  nextId(): string {
    return `aside:${++this.next}`;
  }

  track(requestId: string, onDone: (result: AsideResult) => void, timeoutMs = 30_000): void {
    this.pending.register(requestId, onDone, timeoutMs, (finish) =>
      finish({ ok: false, error: "Aside request timed out." }),
    );
  }

  resolve(requestId: string, result: AsideResult): void {
    this.pending.take(requestId)?.(result);
  }

  reject(requestId: string, error: string): void {
    this.pending.take(requestId)?.({ ok: false, error });
  }

  failAll(error = "Connection lost before aside confirmation."): void {
    for (const finish of this.pending.drain()) finish({ ok: false, error });
  }
}

export class TraceTracker {
  private next = 0;
  private readonly receivers = new Map<number, (page: TracePage) => void>();

  nextId(): number {
    return ++this.next;
  }

  track(id: number, receive: (page: TracePage) => void): () => void {
    this.receivers.set(id, receive);
    return () => {
      this.receivers.delete(id);
    };
  }

  deliver(msg: TracePage): boolean {
    if (typeof msg.requestId !== "number") return false;
    const receive = this.receivers.get(msg.requestId);
    if (!receive) return false;
    this.receivers.delete(msg.requestId);
    if (
      !Array.isArray(msg.events) ||
      msg.events.length > TRACE_MAX_EVENTS ||
      traceBytes(msg) > TRACE_MAX_BYTES
    )
      return false;
    receive(msg);
    return true;
  }

  dispose(): void {
    this.receivers.clear();
  }
}
