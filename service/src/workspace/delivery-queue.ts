import { routeMessage } from "../../../shared/mentions";
import type { DispatchAttempt, PromptEnvelope } from "../session/types";
import type { AgentEntry, Message, MessageOrigin, TurnInput } from "./types";

export type DispatchResult = "done" | "error" | "outcome_unknown";

export function isLeadInput(from: MessageOrigin | undefined): boolean {
  return from?.role === "lead" || from?.role === "panel";
}

export function pairedPanelMessageId(userMessageId: string): string {
  return `${userMessageId}:panel`;
}

export interface PromotionOptions {
  agents?: ReadonlyMap<string, AgentEntry>;
  unreported?: boolean;
}

// The browser gets this predicate, not the stored prompt (which can contain private panel context).
export function canPromoteQueued(msg: Message, opts?: PromotionOptions): boolean {
  const envelope = msg.queuedEnvelope;
  return !!(
    msg.kind === "user" &&
    msg.status === "queued" &&
    msg.queuedFor &&
    (!msg.from || (msg.from.role === "lead" && !opts?.unreported)) &&
    !msg.steering &&
    !msg.roomInputs &&
    !msg.roomParent &&
    !msg.roomAutomatic &&
    !msg.localCommand &&
    !msg.dispatchAttempt &&
    envelope &&
    !envelope.reportId &&
    envelope.panelContext === undefined &&
    !envelope.text.trimStart().startsWith("/") &&
    !routeMessage(
      msg.content,
      [...(opts?.agents?.values() ?? [])].map(({ info }) => info),
    )
      .content.trimStart()
      .startsWith("/")
  );
}

export function isInboxReport(msg: Message): boolean {
  return !!msg.queuedEnvelope?.reportId && msg.queuedEnvelope.panelContext === undefined;
}

export function isUnsentInboxRow(msg: Message | undefined): msg is Message {
  return (
    !!msg && msg.status === "queued" && !msg.steering && !msg.dispatchAttempt && isInboxReport(msg)
  );
}

// Only a fresh, unfinished input can be retried after process isolation. Progress and
// report receipts require continuation on the new process so accepted work is never replayed.
export function decideIsolationResume(
  input: TurnInput | undefined,
  envelope: PromptEnvelope | undefined,
  { available, repeated, progress }: { available: boolean; repeated: boolean; progress: boolean },
): PromptEnvelope | "continue" | undefined {
  if (
    !available ||
    repeated ||
    !envelope ||
    !input ||
    input.stopped ||
    input.finished ||
    input.recovery
  )
    return;
  return progress || envelope.reportId ? "continue" : envelope;
}

function setOptional<K extends keyof Message>(msg: Message, key: K, value: Message[K]): void {
  if (value !== undefined) msg[key] = value;
  else delete msg[key];
}

// Single write path for persistable delivery fields on queued/in-flight Messages,
// paired with runtime-only turn promotion bindings (`expectedTurnIds`).
export class DeliveryQueue {
  private readonly expectedTurnIds = new Map<string, string>();

  constructor(private readonly getMessages: () => readonly Message[]) {}

  refreshRoomDelivery(parent: Message): void {
    const slots = parent.roomInputs!;
    const pending =
      slots.find((m) => m.status === "queued") ??
      slots.find((m) => m.status === "dispatching") ??
      slots.find((m) => m.status === "starting");
    parent.status =
      pending?.status ??
      (slots.some((m) => m.status === "outcome_unknown")
        ? "outcome_unknown"
        : slots.some((m) => m.status === "done")
          ? "done"
          : "error");
    parent.queuedFor = pending?.queuedFor;
    parent.pendingDelivery = pending?.pendingDelivery;
    if (!pending) {
      delete parent.roomInputs;
      delete parent.quote;
    }
  }

  private snapshot(msg: Message): () => void {
    const status = msg.status;
    const { queuedFor, to } = msg;
    const queuedEnvelope = msg.queuedEnvelope;
    const dispatchAttempt = msg.dispatchAttempt;
    const steering = msg.steering;
    const pendingDelivery = msg.pendingDelivery;
    const quote = msg.quote;
    const hadTurnId = this.expectedTurnIds.has(msg.id);
    const expectedTurnId = this.expectedTurnIds.get(msg.id);
    return () => {
      msg.status = status;
      setOptional(msg, "queuedFor", queuedFor);
      setOptional(msg, "to", to);
      setOptional(msg, "queuedEnvelope", queuedEnvelope);
      setOptional(msg, "dispatchAttempt", dispatchAttempt);
      setOptional(msg, "steering", steering);
      setOptional(msg, "pendingDelivery", pendingDelivery);
      setOptional(msg, "quote", quote);
      if (hadTurnId) this.expectedTurnIds.set(msg.id, expectedTurnId!);
      else this.expectedTurnIds.delete(msg.id);
    };
  }

  admit(
    msg: Message,
    agentId: string | undefined,
    envelope: PromptEnvelope,
    mode: "queued" | "starting" | "steering",
  ): void {
    this.expectedTurnIds.delete(msg.id);
    msg.queuedEnvelope = envelope;
    if (agentId) msg.to = agentId;
    setOptional(msg, "queuedFor", agentId);
    delete msg.pendingDelivery;
    delete msg.dispatchAttempt;
    if (mode === "starting") {
      msg.status = "starting";
      delete msg.steering;
    } else {
      msg.status = "queued";
      if (mode === "steering") msg.steering = true;
      else delete msg.steering;
    }
  }

  assignAgent(msg: Message, agentId: string | undefined): () => void {
    const rollback = this.snapshot(msg);
    if (agentId) msg.to = agentId;
    setOptional(msg, "queuedFor", agentId);
    return rollback;
  }

  markStarting(msg: Message): boolean {
    if (msg.status !== "queued" || msg.steering) return false;
    msg.status = "starting";
    delete msg.pendingDelivery;
    return true;
  }

  promote(
    msg: Message,
    expectedTurnId: string,
    directWrite: boolean,
    opts?: PromotionOptions,
  ): (() => void) | null {
    if (msg.status !== "queued" || !canPromoteQueued(msg, opts)) return null;
    const rollback = this.snapshot(msg);
    msg.steering = true;
    this.expectedTurnIds.set(msg.id, expectedTurnId);
    if (directWrite) msg.status = "dispatching";
    return rollback;
  }

  claimWrite(msg: Message, attempt?: DispatchAttempt): () => void {
    const rollback = this.snapshot(msg);
    // Preserve any already-revealed pendingDelivery across starting -> dispatching.
    msg.status = "dispatching";
    if (attempt !== undefined) msg.dispatchAttempt = attempt;
    return rollback;
  }

  revealPending(msg: Message): boolean {
    if (msg.pendingDelivery) return false;
    if (msg.status === "starting") msg.pendingDelivery = "starting";
    else if (msg.status === "dispatching") msg.pendingDelivery = "sending";
    else return false;
    return true;
  }

  requeue(msg: Message): void {
    this.expectedTurnIds.delete(msg.id);
    msg.status = "queued";
    delete msg.steering;
    delete msg.pendingDelivery;
    delete msg.dispatchAttempt;
  }

  settle(msg: Message, status: DispatchResult): { quote?: { quote: null }; reportId?: string } {
    this.expectedTurnIds.delete(msg.id);
    const reportId = msg.dispatchAttempt?.reportId ?? msg.queuedEnvelope?.reportId;
    const quote = msg.quote ? { quote: null } : undefined;
    msg.status = status;
    delete msg.pendingDelivery;
    delete msg.pendingSubmission;
    delete msg.queuedEnvelope;
    if (msg.queuedFor) msg.to ??= msg.queuedFor;
    delete msg.queuedFor;
    delete msg.quote;
    delete msg.steering;
    return { quote, reportId };
  }

  cancel(msg: Message, evenSteered: boolean | "unclaimed" = false): boolean {
    if (msg.status !== "queued") return false;
    if (msg.steering && evenSteered !== true) {
      if (evenSteered !== "unclaimed" || !this.expectedTurnIds.has(msg.id)) return false;
    }
    this.expectedTurnIds.delete(msg.id);
    return true;
  }

  clearRuntimeState(): void {
    this.expectedTurnIds.clear();
  }

  isPromotedForTurn(msg: Message, turnId: string | null | undefined): boolean {
    return (
      !!turnId &&
      msg.status === "queued" &&
      !!msg.steering &&
      this.expectedTurnIds.get(msg.id) === turnId
    );
  }

  matchesActiveSteer(msg: Message, expectedTurnId?: string): boolean {
    return (
      !!msg.steering &&
      (msg.status === "queued" || msg.status === "dispatching") &&
      this.getMessages().includes(msg) &&
      this.expectedTurnIds.get(msg.id) === expectedTurnId
    );
  }

  canReceiveSteerRead(agentId: string, msg: Message | undefined): boolean {
    return !!msg && msg.queuedFor === agentId && (msg.status === "dispatching" || !!msg.steering);
  }

  stalePromotions(agentId: string, currentTurnId: string | null | undefined): Message[] {
    return this.getMessages().filter((m) => {
      if (m.status !== "queued" || m.queuedFor !== agentId || !m.steering) return false;
      const expected = this.expectedTurnIds.get(m.id);
      return expected !== undefined && expected !== currentTurnId;
    });
  }

  steeredWithIds(ids: ReadonlyArray<string>): Message[] {
    const idSet = new Set(ids);
    return this.getMessages().filter(
      (m) =>
        idSet.has(m.id) && !!m.steering && (m.status === "queued" || m.status === "dispatching"),
    );
  }

  hasQueued(
    agentId: string,
    opts?: { includeSteered?: boolean; skipInboxReports?: boolean },
  ): boolean {
    const includeSteered = opts?.includeSteered ?? true;
    const skipInboxReports = opts?.skipInboxReports ?? false;
    return this.getMessages().some(
      (m) =>
        m.queuedFor === agentId &&
        m.status === "queued" &&
        (includeSteered || !m.steering) &&
        !(skipInboxReports && isInboxReport(m)),
    );
  }

  hasAnyQueued(): boolean {
    // An automatic discussion turn has no editable transcript row.
    return this.getMessages().some(
      (m) => m.kind === "user" && m.status === "queued" && !m.roomAutomatic,
    );
  }

  hasActiveForAgent(agentId: string): boolean {
    return this.getMessages().some(
      (m) =>
        m.queuedFor === agentId &&
        (m.status === "queued" || m.status === "starting" || m.status === "dispatching"),
    );
  }

  hasDispatchingReportForAgent(agentId: string): boolean {
    return this.getMessages().some(
      (m) => m.queuedFor === agentId && m.status === "dispatching" && !!m.dispatchAttempt?.reportId,
    );
  }

  nextForDequeue(agentId: string, leadOutageBatchId?: string): Message | undefined {
    let paired: Message | undefined;
    let first: Message | undefined;
    for (const m of this.getMessages()) {
      if (m.queuedFor !== agentId || m.status !== "queued" || m.steering) continue;
      if (leadOutageBatchId !== undefined) {
        if (
          m.queuedEnvelope?.panelContext !== undefined &&
          m.queuedEnvelope.reportId === leadOutageBatchId
        ) {
          return m;
        }
        continue;
      }
      first ??= m;
      if (!paired && m.queuedEnvelope?.panelContext !== undefined) paired = m;
    }
    return leadOutageBatchId !== undefined ? undefined : (paired ?? first);
  }

  nextForBoundarySteer(
    agentId: string,
    turnId: string | null | undefined,
    explicitOnly = false,
    excludeLead = false,
  ): Message | undefined {
    let promoted: Message | undefined;
    let head: Message | undefined;
    for (const m of this.getMessages()) {
      if (m.queuedFor !== agentId || m.status !== "queued") continue;
      if (excludeLead && isLeadInput(m.from)) continue;
      head ??= m;
      if (!promoted && this.isPromotedForTurn(m, turnId)) {
        promoted = m;
      }
    }
    // An ACP steer invalidates its prompt cache binding, so only user promotions cross its boundary.
    const candidate = promoted ?? (explicitOnly ? undefined : head);
    if (!candidate) return undefined;
    const isPromoted = candidate === promoted;
    const envelope = candidate.queuedEnvelope ?? { inputId: candidate.id, text: candidate.content };
    if (
      (!candidate.from && !isPromoted) ||
      envelope.reportId ||
      envelope.panelContext !== undefined ||
      envelope.text.trimStart().startsWith("/")
    ) {
      return undefined;
    }
    return candidate;
  }

  listQueuedForAgent(agentId: string, includeSteered = true): Message[] {
    return this.getMessages().filter(
      (m) => m.queuedFor === agentId && m.status === "queued" && (includeSteered || !m.steering),
    );
  }

  findByReportId(reportId: string): Message | undefined {
    return this.getMessages().find(
      (m) => (m.dispatchAttempt?.reportId ?? m.queuedEnvelope?.reportId) === reportId,
    );
  }

  // Drops orphaned non-report queued rows, unassigns orphaned queued reports, and
  // clears runtime-only turn promotion bindings on restore.
  pruneOrphanedQueue(
    messages: Message[],
    validAgentIds: ReadonlySet<string>,
    onTouch?: (ids: Iterable<string>) => void,
  ): Message[] {
    this.expectedTurnIds.clear();
    return messages.filter((m) => {
      if (m.status !== "queued" || !m.queuedFor || validAgentIds.has(m.queuedFor)) return true;
      if (!m.queuedEnvelope?.reportId) return false;
      delete m.queuedFor;
      onTouch?.([m.id]);
      return true;
    });
  }
}
