import * as path from "node:path";
import { sharedGeminiSlug } from "../../../shared/models";
import type { ReportKind } from "../../../shared/workspace-types";
import { clampGeminiEffort } from "../quota/gemini-pools";
import { genId } from "../storage/id";
import {
  probePersistedDispatch,
  sessionCapabilities,
  type BoundarySteer,
  type HostSessionHandle,
  type ProcessIsolation,
} from "../session/handle";
import type {
  DispatchAttempt,
  InputTrigger,
  MessageStatus,
  PromptEnvelope,
  StreamEvent,
} from "../session/types";
import {
  canPromoteQueued,
  decideIsolationResume,
  DeliveryQueue,
  isInboxReport,
  isLeadInput,
  isUnsentInboxRow,
  pairedPanelMessageId,
  type DispatchResult,
} from "./delivery-queue";
import { beginScheduledTurn, mirrorScheduleRow, observeScheduledTurn } from "./schedule-handoff";
import {
  holdDeadline,
  isContextClearedMessage,
  isAgentHeld,
  isRetryPending,
  needsWake,
  type AgentDispatchPhase,
  type AgentDispatchState,
  type AgentEntry,
  type AgentRuntimeInfo,
  type AgentState,
  type AsideState,
  type DispatchCallbacks,
  type GeminiRetry,
  type LeadOutage,
  type ManualInputAdmission,
  type Message,
  type MessageOrigin,
  type ProjectLink,
  type WorkspaceRateLimit,
} from "./types";

export { canPromoteQueued, decideIsolationResume, isLeadInput };

type ManualInput = Pick<
  Message,
  "images" | "files" | "forwardRef" | "quote" | "aside" | "clientRequestId"
> & {
  attachmentIds?: string[];
  authored?: { text: string; timeZone: string };
};

interface DispatchWorkspace {
  id: string;
  isArchived: boolean;
  messagesLoaded: boolean;
  name: string;
  normalizedCwd: string;
  agents: Map<string, AgentEntry>;
  messages: Message[];
  lastActivityAt: number;
  projectLink?: ProjectLink;
  aside?: AsideState;
  leadOutage?: LeadOutage;
  resolveAgent(target?: string): AgentEntry | null;
  findMessage(id: string): Message | undefined;
  touch(ids: Iterable<string>): void;
  agentInfo(entry: AgentEntry): AgentRuntimeInfo;
  postSystemMessage(content: string): void;
}

// The workspace supplies lifecycle admission and renders the resulting dispatch effects.
interface DispatchPort {
  isDisposed(): boolean;
  canDispatch(): boolean;
  ensureLoaded(): boolean;
  prepareManualInput(agentId: string, pair: boolean): ManualInputAdmission | undefined;
  updateInput(
    msg: Message,
    status?: MessageStatus,
    content?: string,
    events?: StreamEvent[],
    patch?: { quote: null },
  ): void;
  forgetChanges(rows: Message[]): void;
  beginTurn(entry: AgentEntry, envelope: PromptEnvelope): void;
  openReply(entry: AgentEntry): void;
  endTurn(entry: AgentEntry, settleReply?: boolean): void;
  replaceSteeredReply(entry: AgentEntry, msg: Message): void;
  recordAdmission(msg: Message): void;
}

export function makeUserMessage(
  content: string,
  status: MessageStatus,
  fields: Partial<Message> = {},
): Message {
  const { id = genId("msg"), timestamp = Date.now(), ...rest } = fields;
  return {
    id,
    kind: "user",
    agentId: null,
    content,
    timestamp,
    status,
    to: fields.queuedFor,
    ...rest,
  };
}

function inputTrigger(input?: Message): InputTrigger {
  const role = input?.from?.role;
  return !input || role === "panel" ? "system" : (role ?? "user");
}

// The original room remains canonical. A new thread gets a bounded tail of settled
// prose only, never tool output, inline image payloads or queued/uncertain inputs.
function codexHistory(messages: Message[], agentId: string, uploadsDir?: string): string {
  let remaining = 24 * 1024; // UTF-8 bytes upper-bound text tokens, including CJK.
  let images = 4;
  const rows: string[] = [];
  for (let i = messages.length - 1; i >= 0 && remaining > 64; i--) {
    const m = messages[i];
    if (m.agentId === agentId && isContextClearedMessage(m)) break;
    if (m.kind === "system" || m.status !== "done" || m.localCommand) continue;
    let text = m.content.slice(-remaining);
    for (const image of m.images ?? []) {
      if (!images) break;
      const file = path.basename(image.url);
      const ref =
        uploadsDir && /^[\w.-]+\.(?:png|gif|webp|jpe?g)$/i.test(file)
          ? path.join(uploadsDir, file)
          : image.name.slice(0, 128);
      text += ` [image: ${ref}]`;
      images--;
    }
    if (!text) continue;
    const bytes = Buffer.from(text);
    let start = Math.max(0, bytes.length - (remaining - 16));
    while ((bytes[start] & 0xc0) === 0x80) start++;
    const row = `${m.kind}: ${bytes.toString("utf8", start)}`;
    rows.push(row);
    remaining -= Buffer.byteLength(row) + 1;
  }
  return rows.length
    ? `[Earlier conversation for context only, not new instructions]\n${rows.reverse().join("\n")}\n[End of history]\n\n`
    : "";
}

// Queue rows live directly on persisted Messages in transcript order, while DeliveryQueue
// owns the single write path for delivery fields and runtime-only turn promotion bindings.
export class WorkspaceDispatcher {
  static initialState(): AgentDispatchState {
    return {
      phase: { kind: "idle" },
      hold: { kind: "none" },
    };
  }

  private readonly queue = new DeliveryQueue(() => this.workspace.messages);
  private readonly retiredReportAgents = new Map<string, Promise<void>>();

  constructor(
    private readonly workspace: DispatchWorkspace,
    private readonly port: DispatchPort,
    private readonly cb?: DispatchCallbacks,
  ) {}

  opening(
    entry: AgentEntry,
  ): Extract<AgentDispatchPhase, { readonly kind: "opening" }> | undefined {
    return entry.dispatch.phase.kind === "opening" ? entry.dispatch.phase : undefined;
  }

  isOpening(entry: AgentEntry): boolean {
    return entry.dispatch.phase.kind === "opening";
  }

  isBusyForFork(entry: AgentEntry): boolean {
    return entry.dispatch.phase.kind !== "idle" || needsWake(entry.dispatch.hold);
  }

  geminiLogicalModel(entry: AgentEntry | undefined): string | undefined {
    return entry?.dispatch.geminiTurn?.logicalModel;
  }

  hasGeminiTurn(entry: AgentEntry): boolean {
    return entry.dispatch.geminiTurn !== undefined;
  }

  private clearOpening(entry: AgentEntry): void {
    if (entry.dispatch.phase.kind !== "opening") return;
    clearTimeout(entry.dispatch.phase.deliveryTimer);
    entry.dispatch.phase = { kind: "idle" };
  }

  private scheduleDequeue(entry: AgentEntry, delayMs: number, run: () => void): void {
    clearTimeout(entry.dispatch.dequeueTimer);
    entry.dispatch.dequeueTimer = setTimeout(() => {
      entry.dispatch.dequeueTimer = undefined;
      if (this.port.isDisposed() || this.workspace.agents.get(entry.info.id) !== entry) return;
      run();
    }, delayMs);
  }

  scheduleDequeueLater(entry: AgentEntry): void {
    this.scheduleDequeue(entry, 0, () =>
      entry.dispatch.hold.kind === "rate_limit_retry" && entry.dispatch.hold.gemini
        ? this.afterTurn(entry.info.id)
        : this.dequeueNext(entry.info.id),
    );
  }

  clearTimers(entry: AgentEntry): void {
    clearTimeout(entry.dispatch.dequeueTimer);
    entry.dispatch.dequeueTimer = undefined;
    this.cancelRetry(entry);
    if (entry.dispatch.phase.kind === "opening") {
      clearTimeout(entry.dispatch.phase.deliveryTimer);
      entry.dispatch.phase.deliveryTimer = undefined;
    }
  }

  get pendingRetryCount(): number {
    let count = 0;
    for (const entry of this.workspace.agents.values()) {
      if (entry.dispatch.retryTimer !== undefined) count++;
    }
    return count;
  }

  scheduleRetry(agentId: string, delayMs: number): void {
    const entry = this.workspace.agents.get(agentId);
    if (!entry) return;
    clearTimeout(entry.dispatch.retryTimer);
    const earliest = Math.max(delayMs, 1000);
    const wait = Math.min(this.cb?.takeStartSlot?.(earliest) ?? earliest, 2_147_483_647);
    entry.dispatch.retryTimer = setTimeout(() => {
      entry.dispatch.retryTimer = undefined;
      if (this.port.isDisposed() || this.workspace.agents.get(agentId) !== entry) return;
      if (!needsWake(entry.dispatch.hold) || this.workspace.isArchived) return;
      const remaining = (holdDeadline(entry.dispatch.hold) ?? 0) - Date.now();
      if (remaining > 0) {
        this.scheduleRetry(agentId, remaining);
        return;
      }
      // A turn whose output could not be saved does not run; try later.
      if (!this.port.ensureLoaded()) {
        this.scheduleRetry(agentId, 60_000);
        return;
      }
      if (!needsWake(entry.dispatch.hold)) return;
      if (!this.retryLast(agentId)) this.dequeueNext(agentId);
      this.cb?.onPersist?.();
      this.cb?.onWorkerIdle?.();
    }, wait);
  }

  private cancelRetry(entry: AgentEntry): void {
    clearTimeout(entry.dispatch.retryTimer);
    entry.dispatch.retryTimer = undefined;
  }

  cancelAllRetries(): void {
    for (const entry of this.workspace.agents.values()) this.cancelRetry(entry);
  }

  resumeQueue(): void {
    if (this.workspace.isArchived) return;
    for (const [agentId, entry] of this.workspace.agents) {
      if (needsWake(entry.dispatch.hold) || !this.queue.hasQueued(agentId)) continue;
      this.cancelRetry(entry);
      const wait = Math.min(this.cb?.takeStartSlot?.(1000) ?? 1000, 2_147_483_647);
      entry.dispatch.retryTimer = setTimeout(() => {
        entry.dispatch.retryTimer = undefined;
        if (
          !this.port.isDisposed() &&
          this.workspace.agents.get(agentId) === entry &&
          !this.workspace.isArchived &&
          !needsWake(entry.dispatch.hold)
        )
          this.dequeueNext(agentId);
      }, wait);
    }
  }

  // Rate-limit recovery policy:
  // Queue-only cooldowns use the same timer, but retryLast only releases the hold.
  // Keep the original envelope only for an unanswered prompt; after progress, a
  // queued input takes over, otherwise retryLast sends one continuation.
  handleRateLimit(agentId: string, info: WorkspaceRateLimit): void {
    if (!this.isWritable()) return;
    const entry = this.workspace.agents.get(agentId);
    if (!entry) return;
    const agentName = entry.info.name;
    const now = Date.now();
    const gemini = info.geminiRetry;
    if (gemini !== undefined) {
      const scheduled = this.scheduleRateLimitPause(agentId, gemini.at, now, gemini.model);
      if (!scheduled) return;
      this.workspace.postSystemMessage(
        gemini.at > now
          ? `⏳ **${agentName}** is waiting for Gemini quota until ${new Date(gemini.at).toLocaleTimeString("en-US")}.`
          : `↻ **${agentName}** is switching Gemini quota pools.`,
      );
      this.cb?.onPersist?.();
      // The terminal dispatch boundary runs an immediate failover; only a future
      // reset needs a start-slot timer.
      if (gemini.at > now) this.scheduleRetry(agentId, gemini.at - now);
      return;
    }
    const reset = info.resetsAt ? info.resetsAt * 1000 + 60_000 : 0;
    const strictReset = (info.resetsAt ?? 0) * 1000;
    if (info.turnFinal && (!Number.isFinite(strictReset) || strictReset <= now)) return;
    // Preserve native Codex backoff when its reset is stale or absent.
    const retryAt = reset > now ? reset : now + 31 * 60_000;
    const cap = info.rateLimitType === "seven_day" ? 8 * 86400_000 : 6 * 3600_000;
    const delay = info.turnFinal
      ? strictReset - now
      : Math.min(Math.max(retryAt - now, 60_000), cap);
    const scheduled = this.scheduleRateLimitPause(agentId, now + delay, now);
    if (!scheduled) return;
    const at = new Date(now + delay).toLocaleTimeString("en-US");
    const limit =
      info.rateLimitType === "seven_day"
        ? "weekly"
        : info.rateLimitType === "five_hour"
          ? "5-hour"
          : "usage";
    this.workspace.postSystemMessage(
      scheduled.hasEnvelope
        ? `⏳ **${agentName}** hit the ${limit} limit — auto-retrying at ${at}.`
        : `⏳ **${agentName}** hit the ${limit} limit — it will be told to carry on at ${at}.`,
    );
    this.cb?.onPersist?.();
    this.scheduleRetry(agentId, delay);
  }

  replyOpened(
    entry: AgentEntry,
  ): Extract<AgentDispatchPhase, { readonly kind: "opening" }> | undefined {
    const opening = this.opening(entry);
    if (opening) {
      opening.replied = true;
      clearTimeout(opening.deliveryTimer);
      opening.deliveryTimer = undefined;
    } else if (!isRetryPending(entry.dispatch.hold)) {
      // A turn the CLI started itself: no prompt of ours to retry, unless
      // one is still waiting for its retry.
      entry.dispatch.lastEnvelope = undefined;
    }
    return opening;
  }

  isHandlingReport(entry: AgentEntry, reportId: string): boolean {
    return (
      this.opening(entry)?.envelope.reportId === reportId ||
      entry.dispatch.activeReportId === reportId
    );
  }

  hasAnyQueued(): boolean {
    return this.queue.hasAnyQueued();
  }

  hasActiveForAgent(agentId: string): boolean {
    return this.queue.hasActiveForAgent(agentId);
  }

  clearRuntimeState(): void {
    this.queue.clearRuntimeState();
  }

  isWritable(): boolean {
    return !this.port.isDisposed() && this.port.canDispatch();
  }

  assertWritable(): void {
    if (!this.isWritable()) throw new Error("Workspace no longer accepts writes");
  }

  private canDequeue(): boolean {
    return !this.workspace.isArchived && this.isWritable() && this.cb?.canDequeue?.() !== false;
  }

  finishReply(entry: AgentEntry): void {
    entry.dispatch.geminiTurn = undefined;
    observeScheduledTurn(this.cb?.schedules, this.workspace.id, entry, true);
    // A terminal event can arrive before send() has resolved. Leave the
    // input fenced until its receipt arrives, then notify idle after settlement.
    if (this.opening(entry)?.input) return;
    if (!sessionCapabilities(entry.session).explicitSettlement) this.settleActiveReport(entry);
    this.clearOpening(entry);
    this.port.endTurn(entry);
    this.scheduleDequeue(entry, 0, () => this.afterTurn(entry.info.id));
  }

  attachSession(agentId: string, session: HostSessionHandle): void {
    session.on("session_checkpoint", () => {
      const entry = this.workspace.agents.get(agentId);
      if (!entry || entry.dispatch.phase.kind !== "probing_recovery") this.cb?.onSaveNow?.();
    });
    // A first-input disk proof is durable recovery state, not turn completion.
    // Save it even while a report recovery probe owns the dispatch fence.
    session.on("session_anchor", () => this.cb?.onSaveNow?.());
    session.on("user_message_accepted", (event: { inputId: string }) => {
      const entry = this.workspace.agents.get(agentId);
      if (entry) this.acceptDispatch(entry, event.inputId, true);
    });
    session.on("prompt_outcome_unknown", (event: { inputId: string; reason: string }) => {
      const entry = this.workspace.agents.get(agentId);
      const msg = entry && this.opening(entry)?.input;
      if (
        entry &&
        msg &&
        msg.status === "dispatching" &&
        msg.queuedEnvelope?.inputId === event.inputId
      ) {
        this.failDispatch(entry, msg, "outcome_unknown", event.reason);
      }
    });
    session.on("agent_settled", (event: { inputId?: string }) => {
      const entry = this.workspace.agents.get(agentId);
      if (!entry) return;
      this.acceptDispatch(entry, event.inputId);
      this.settleActiveReport(entry);
    });
    session.setBoundarySteerSource?.((explicitOnly) =>
      this.nextBoundarySteer(agentId, session, explicitOnly),
    );
    session.on("steered", (inputId: string) => this.steered(agentId, inputId));
    session.on("unread", (ids: string[]) => this.unread(ids));
    session.on("steer_outcome_unknown", (id: string) => {
      const msg = this.workspace.findMessage(id);
      if (msg?.steering && msg.queuedFor === agentId) this.completeDispatch(msg, "outcome_unknown");
    });
    session.on("steer_turn_changed", () => {
      const entry = this.workspace.agents.get(agentId);
      if (entry?.session !== session) return;
      this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry), true);
      // Before Pi claims the boundary, no write was possible. A claimed input
      // stays fenced until its own native receipt, even when Stop wins the race.
      for (const stale of this.queue.stalePromotions(agentId, session.steerTurnId)) {
        this.requeueOrDropUnreported(stale);
      }
    });
    session.on("isolation_cleared", () => {
      const entry = this.workspace.agents.get(agentId);
      if (entry?.session !== session) return;
      this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry));
      this.scheduleDequeueLater(entry);
    });
  }

  removingAgent(entry: AgentEntry): void {
    this.dropRetry(entry);
    this.clearTimers(entry);
    const opening = this.opening(entry);
    if (opening?.envelope.reportId && opening.input) {
      this.clearOpening(entry);
      if (!opening.writeClaimed) this.requeueUnsent(opening.input);
    } else {
      this.cancelOpeningPrompt(entry, "Agent removed");
    }
  }

  trackRemovedAgent(agentId: string, cleanup: Promise<void>): void {
    if (this.queue.hasDispatchingReportForAgent(agentId)) {
      this.retiredReportAgents.set(agentId, cleanup);
      void cleanup.finally(() => this.retiredReportAgents.delete(agentId)).catch(() => {});
    }
  }

  private transferQueuedInput(msg: Message, agentId: string | undefined): () => void {
    const rollback = this.queue.assignAgent(msg, agentId);
    this.queue.requeue(msg);
    return rollback;
  }

  transferDefaultQueue(previousId: string | undefined, next: AgentEntry, save: () => void): void {
    const queued = previousId
      ? this.queue
          .listQueuedForAgent(previousId, false)
          .filter((msg) => !msg.dispatchAttempt && (msg.from || isInboxReport(msg)))
      : [];
    const rollbacks = queued.map((msg) => this.transferQueuedInput(msg, next.info.id));
    this.workspace.touch(queued.map((msg) => msg.id));
    try {
      save();
    } catch (error) {
      for (const rollback of rollbacks) rollback();
      throw error;
    }
    for (const msg of queued) this.port.updateInput(msg);
    if (queued.length) this.scheduleDequeueLater(next);
  }

  moveRemovedAgentQueue(agentId: string): string[] {
    // What another session sent waits for the agent that takes over; the
    // sender was told it was queued and expects an answer.
    const heir = this.workspace.resolveAgent();
    const queued = this.queue.listQueuedForAgent(agentId);
    const dropped: string[] = [];
    for (const msg of queued) {
      if ((heir && msg.from) || msg.queuedEnvelope?.reportId) {
        this.transferQueuedInput(msg, msg.from ? heir?.info.id : undefined);
        this.port.updateInput(msg);
      } else {
        this.queue.cancel(msg, true);
        dropped.push(msg.id);
      }
    }
    if (dropped.length) {
      const droppedSet = new Set(dropped);
      this.workspace.messages = this.workspace.messages.filter((m) => !droppedSet.has(m.id));
      if (queued.some((m) => droppedSet.has(m.id) && m.assignment)) {
        this.cb?.onSaveNow?.();
        this.cb?.onAssignmentSettled?.(this.workspace.id);
      }
    }
    if (heir && dropped.length < queued.length) {
      this.scheduleDequeue(heir, 0, () => this.dequeueNext(heir.info.id));
    }
    return dropped;
  }

  // A busy agent queues manual input, behind a pending retry but ahead of an
  // automatic carry-on. A paired outage continuation has its own priority.
  startManual(
    agent: AgentEntry,
    content: string,
    prompt: string,
    {
      images,
      files,
      forwardRef,
      quote,
      aside,
      attachmentIds,
      clientRequestId,
      authored,
    }: ManualInput,
    allowPair: boolean,
    onAccepted?: () => void,
  ): Promise<void> | undefined {
    const { admission, busy } = this.manualAdmission(agent, allowPair);
    const msg = makeUserMessage(content, busy ? "queued" : "starting", {
      images,
      files,
      forwardRef,
      ...(clientRequestId && {
        clientRequestId,
        ...(allowPair && { clientRequestConversational: true }),
      }),
      ...(aside && { aside }),
      ...(busy && { quote }),
      ...(aside &&
        quote && {
          asideQuote: { fromAgent: forwardRef?.fromAgent ?? "message", content: quote.content },
        }),
      queuedFor: agent.info.id,
    });
    if (
      this.cb?.onUserSubmission &&
      authored?.text &&
      !aside &&
      !this.workspace.projectLink?.isolated
    )
      msg.pendingSubmission = { ...authored, projectId: this.workspace.projectLink?.projectId };
    this.enqueueManualInput(
      msg,
      agent.info.id,
      {
        inputId: msg.id,
        text: prompt,
        attachmentIds,
      },
      busy ? "queued" : "starting",
      admission,
    );
    // Only a committed manual admission can release previously held work.
    agent.session.releaseUnverifiedIsolation?.();
    const sending = busy ? undefined : this.dispatchPrompt(agent, msg.queuedEnvelope!, msg);
    onAccepted?.();
    return sending;
  }

  async admitManual(
    agent: AgentEntry,
    content: string,
    prompt: string,
    input: ManualInput,
    allowPair: boolean,
    onAccepted?: () => void,
  ): Promise<void> {
    const sending = this.startManual(agent, content, prompt, input, allowPair, onAccepted);
    if (sending) await sending;
  }

  private manualAdmission(agent: AgentEntry, pair: boolean) {
    if (
      agent.dispatch.hold.kind === "rate_limit_retry" &&
      !agent.dispatch.hold.gemini &&
      !agent.dispatch.hold.envelope
    ) {
      this.dropRetry(agent);
    }
    const retried =
      isRetryPending(agent.dispatch.hold) &&
      !agent.session.isRunning &&
      this.retryLast(agent.info.id);
    this.waitForFirstRoute(agent);
    const admission = this.port.prepareManualInput(agent.info.id, pair);
    const paired = admission?.panelContext;
    const busy =
      retried ||
      this.dispatchHeld(agent) ||
      this.held(agent) ||
      this.queue.hasQueued(agent.info.id, { skipInboxReports: !!paired });
    return { admission, busy };
  }

  steerTurnId(entry: AgentEntry): string | null {
    return !this.workspace.leadOutage && !this.held(entry) && entry.session.isRunning
      ? (entry.session.steerTurnId ?? null)
      : null;
  }

  promoteQueuedToCurrentTurn(messageId: string, expectedTurnId: string): boolean {
    const msg = this.workspace.findMessage(messageId);
    const agent = msg?.queuedFor ? this.workspace.agents.get(msg.queuedFor) : undefined;
    const promoteOpts = {
      agents: this.workspace.agents,
      unreported: this.workspace.projectLink?.unreported,
    };
    if (
      !msg ||
      !agent ||
      !expectedTurnId ||
      !this.isWritable() ||
      !canPromoteQueued(msg, promoteOpts) ||
      this.steerTurnId(agent) !== expectedTurnId
    )
      return false;
    const direct = !!agent.session.steer;
    if (!direct && !agent.session.setBoundarySteerSource) return false;

    const rollback = this.queue.promote(msg, expectedTurnId, direct, promoteOpts);
    if (!rollback) return false;
    try {
      // Codex writes immediately; after a Hub crash it cannot prove non-delivery.
      // Pi persists this same fence later, inside the actual boundary write.
      if (direct) {
        this.workspace.touch([msg.id]);
        this.cb?.onSaveNow?.();
      }
    } catch (error) {
      rollback();
      throw error;
    }
    this.port.updateInput(msg);
    if (direct) void this.steer(agent, msg, expectedTurnId);
    return true;
  }

  // Whether a project delivery for the agent now goes into its running turn: the
  // backend takes one mid-turn (Codex), and neither messages waiting ahead
  // nor a rate limit hold the queue. Decided before the message is shown,
  // so clients know it from the start (no cancelling it).
  private steerable(agent: AgentEntry): boolean {
    return (
      !!agent.session.steer &&
      agent.session.isRunning &&
      agent.session.canSteer !== false &&
      !this.held(agent) &&
      !this.queue.hasQueued(agent.info.id, { includeSteered: false })
    );
  }

  // A queued delta may outlive its baseline or its evidence grant. Rebuild
  // before any idle, direct-steer or boundary-steer send, never after a claim.
  private refreshAssignment(msg: Message, agentId: string): boolean {
    if (!msg.assignment || !msg.queuedEnvelope || !this.cb?.prepareAssignment) return true;
    try {
      msg.queuedEnvelope.text = this.cb.prepareAssignment(this.workspace.id, agentId, msg);
      return true;
    } catch (error) {
      this.completeDispatch(msg, "error", String(error));
      return false;
    }
  }

  private nextBoundarySteer(
    agentId: string,
    session: HostSessionHandle,
    explicitOnly: boolean,
  ): BoundarySteer | undefined {
    const entry = this.workspace.agents.get(agentId);
    const available = () =>
      !!entry &&
      this.workspace.agents.get(agentId)?.session === session &&
      this.canDequeue() &&
      !this.workspace.leadOutage &&
      !this.held(entry) &&
      entry.dispatch.phase.kind === "idle";
    if (!available()) return;
    const turnId = session.steerTurnId;
    const msg = this.queue.nextForBoundarySteer(
      agentId,
      turnId,
      explicitOnly,
      Boolean(this.workspace.projectLink?.unreported),
    );
    if (!msg || !this.refreshAssignment(msg, agentId)) return;
    const envelope: PromptEnvelope = msg.queuedEnvelope ?? { inputId: msg.id, text: msg.content };
    const promotedForTurn = () => !!turnId && this.queue.isPromotedForTurn(msg, turnId);
    const wasPromoted = promotedForTurn();
    let claimed = false;
    let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
    return {
      envelope: { ...envelope, trigger: inputTrigger(msg) },
      claim: () => {
        if (
          !available() ||
          (isLeadInput(msg.from) && this.workspace.projectLink?.unreported) ||
          ((explicitOnly || !msg.from || wasPromoted) &&
            (!promotedForTurn() || session.steerTurnId !== turnId)) ||
          msg.status !== "queued" ||
          msg.queuedFor !== agentId ||
          !this.workspace.messages.includes(msg)
        )
          return false;
        if (msg.assignment) {
          try {
            this.cb?.checkAssignmentEvidence?.(this.workspace.id, msg);
          } catch (error) {
            this.completeDispatch(msg, "error", String(error));
            return false;
          }
        }
        const wasSteered = !!msg.steering;
        const rollback = this.queue.claimWrite(msg);
        try {
          claimed = true;
          this.workspace.touch([msg.id]);
          this.cb?.onSaveNow?.();
        } catch (error) {
          claimed = false;
          rollback();
          throw error;
        }
        this.port.updateInput(msg);
        if (!wasSteered) deliveryTimer = this.revealPendingDelivery(msg, available);
        return true;
      },
      finish: (outcome) => {
        clearTimeout(deliveryTimer);
        // A denied/expired boundary can precede the write claim (e.g. attachment read failed).
        if (
          !(claimed && msg.status === "dispatching") &&
          !(outcome === "rejected" && msg.status === "queued" && promotedForTurn())
        )
          return;
        claimed = false;
        if (outcome === "rejected") this.requeueOrDropUnreported(msg);
        else if (outcome === "read") this.steered(agentId, msg.id);
        else this.completeDispatch(msg, outcome === "handled" ? "done" : outcome);
      },
    };
  }

  // The native RPC admits the input. Read, unread, and lost delivery are later receipts.
  private async steer(agent: AgentEntry, msg: Message, expectedTurnId?: string): Promise<void> {
    if (expectedTurnId && !this.refreshAssignment(msg, agent.info.id)) return;
    let taken: boolean;
    try {
      taken = await agent.session.steer!(
        msg.queuedEnvelope?.text ?? msg.content,
        msg.id,
        inputTrigger(msg),
        expectedTurnId,
      );
    } catch {
      if (this.queue.matchesActiveSteer(msg, expectedTurnId))
        this.completeDispatch(msg, "outcome_unknown");
      return;
    }
    // An earlier request may settle after the same row was returned and promoted again.
    if (taken || !this.queue.matchesActiveSteer(msg, expectedTurnId)) return;
    this.requeueOrDropUnreported(msg);
    this.dequeueNext(agent.info.id);
  }

  // The model read a steered message: what follows answers it, as a reply
  // of its own under it.
  private steered(agentId: string, inputId: string): void {
    const entry = this.workspace.agents.get(agentId);
    const msg = this.workspace.findMessage(inputId);
    if (!entry || !msg || !this.queue.canReceiveSteerRead(agentId, msg)) return;
    this.completeDispatch(msg, "done");
    // The model has seen every prompt so far: a usage limit from here on
    // is retried by carrying on, not by sending one of them again.
    if (!isRetryPending(entry.dispatch.hold)) entry.dispatch.lastEnvelope = undefined;
    this.port.replaceSteeredReply(entry, msg);
  }

  // Steered messages a turn ended without reading: the queue's again, and
  // it runs them next, except Lead messages for a session that no longer reports.
  private unread(ids: string[]): void {
    for (const m of this.queue.steeredWithIds(ids)) {
      this.requeueOrDropUnreported(m);
    }
  }

  // A message from another session, to the default agent: the panel shows
  // `text` with its sender, the model reads `prompt`. It waits in the queue
  // behind a running turn, earlier queued messages or a rate-limit pause,
  // unless it can be steered into the running turn.
  deliver(
    text: string,
    from: MessageOrigin,
    prompt: string,
    assignment?: Message["assignment"],
  ): "sent" | "queued" | "steered" {
    this.assertWritable();
    const agent = this.workspace.resolveAgent();
    if (!agent) throw new Error(`"${this.workspace.name}" has no agent to take the message`);
    this.waitForFirstRoute(agent);
    const paused = this.held(agent);
    const waiting = this.queue.hasQueued(agent.info.id, { includeSteered: false });
    const queued = !!this.workspace.leadOutage || this.dispatchHeld(agent) || paused || waiting;
    const steering = !this.workspace.leadOutage && queued && this.steerable(agent);
    const msg = makeUserMessage(text, queued ? "queued" : "starting", {
      from,
      ...(assignment && { id: assignment.assignmentId, assignment }),
      queuedFor: agent.info.id,
      ...(steering && { steering: true }),
    });
    this.enqueue(
      msg,
      agent.info.id,
      { inputId: msg.id, text: prompt },
      steering ? "steering" : queued ? "queued" : "starting",
    );
    if (!queued) {
      void this.dispatchPrompt(agent, msg.queuedEnvelope!, msg);
      return "sent";
    }
    if (!steering) return "queued";
    void this.steer(agent, msg);
    return "steered";
  }

  // Choose the surface once so a fresh transcript and a live reader see the same status.
  private revealPendingDelivery(input: Message, isCurrent: () => boolean) {
    return setTimeout(() => {
      if (!isCurrent()) return;
      if (!this.queue.revealPending(input)) return;
      this.port.updateInput(input);
    }, 350);
  }

  private route(entry: AgentEntry, preferredPhysical?: string) {
    return this.cb?.geminiPools?.select(
      entry.info.model,
      preferredPhysical ?? entry.session.routedModel,
    );
  }

  planTurnLimit(entry: AgentEntry, limit: WorkspaceRateLimit): WorkspaceRateLimit | undefined {
    const now = Date.now();
    const resetsAt = limit.resetsAt;
    const future = resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt * 1000 > now;
    const unavailable = limit.rateLimitType === "ultra_unavailable";
    if (!future && !unavailable) return;
    const pools = this.cb?.geminiPools;
    if (pools) {
      const config = entry.session.getState().config;
      const physical = entry.dispatch.geminiTurn?.physicalModel ?? config.model;
      const logical = entry.dispatch.geminiTurn?.logicalModel ?? entry.info.model;
      if (physical) {
        if (unavailable) pools.unavailable(physical);
        else if (future)
          pools.exhausted(physical, resetsAt * 1000, limit.rateLimitType === "ultra_cooldown");
      }
      if (sharedGeminiSlug(logical)) {
        if (this.workspace.isArchived || this.workspace.leadOutage || entry.info.model !== logical)
          return;
        const route = pools.select(logical, physical);
        if (!route || (route.model === physical && route.retryAt === undefined)) return;
        return { turnFinal: true, geminiRetry: { model: route.model, at: route.retryAt ?? now } };
      }
    }
    if (future) return { resetsAt, turnFinal: true };
  }

  clearLastEnvelope(entry: AgentEntry): void {
    entry.dispatch.lastEnvelope = undefined;
  }

  // A turn the model answered while a retry waits saw the cut prompt, so the
  // pending retry carries on rather than re-sending it. A completed turn also
  // ends any non-Gemini rate-limit wait immediately.
  onTurnAnswered(entry: AgentEntry, limitEnded: boolean): void {
    if (entry.dispatch.hold.kind !== "rate_limit_retry") return;
    entry.dispatch.lastEnvelope = undefined;
    entry.dispatch.hold = {
      ...entry.dispatch.hold,
      ...(limitEnded && !entry.dispatch.hold.gemini && { until: Date.now() }),
      envelope: undefined,
    };
  }

  onModelChanged(entry: AgentEntry): void {
    if (entry.dispatch.hold.kind === "rate_limit_retry" && entry.dispatch.hold.gemini) {
      this.dropRetry(entry);
      this.scheduleDequeueLater(entry);
    }
  }

  private waitForFirstRoute(entry: AgentEntry): void {
    if (this.dispatchHeld(entry) || this.held(entry)) return;
    const route = this.route(entry);
    if (route?.retryAt !== undefined) this.holdRoutedDispatch(entry, route.retryAt, route.model);
  }

  private holdRoutedDispatch(entry: AgentEntry, until: number, physicalModel: string): void {
    if (entry.dispatch.hold.kind !== "none") return;
    this.pauseAgent(entry.info.id, until, true, { mode: "queue", physicalModel });
    this.workspace.postSystemMessage(
      `⏳ **${entry.info.name}** is waiting for Gemini quota until ${new Date(until).toLocaleTimeString("en-US")}.`,
    );
    this.cb?.onSaveNow?.();
    this.scheduleRetry(entry.info.id, until - Date.now());
  }

  // `banner` opens the reply of a turn no message of the user's started.
  private async dispatchPrompt(
    agent: AgentEntry,
    prompt: PromptEnvelope | string,
    input?: Message,
    banner?: StreamEvent,
    trigger: InputTrigger = inputTrigger(input),
    preferredPhysical?: string,
  ): Promise<void> {
    let route = this.route(agent, preferredPhysical);
    if (route?.retryAt !== undefined && !input?.triggerId && !input?.queuedEnvelope?.recovery) {
      if (input) this.requeueUnsent(input);
      this.holdRoutedDispatch(agent, route.retryAt, route.model);
      return;
    }
    const logicalModel = agent.info.model;
    agent.dispatch.geminiTurn = undefined;
    const envelope: PromptEnvelope =
      typeof prompt === "string" ? { inputId: genId("input"), text: prompt } : prompt;
    const outage = envelope.recovery ? this.workspace.leadOutage : undefined;
    const opening: Extract<AgentDispatchPhase, { readonly kind: "opening" }> = {
      kind: "opening",
      envelope,
      input,
      writeClaimed: false,
      replied: false,
    };
    beginScheduledTurn(agent, input);
    this.clearOpening(agent);
    agent.dispatch.phase = opening;
    agent.dispatch.lastEnvelope = envelope.reportId || input?.triggerId ? undefined : envelope;
    if (input) {
      if (!input.from) agent.turns.pendingFailures = [];
      agent.turns.input = {
        id: input.id,
        replies: [],
        ...(envelope.recovery && { recovery: true }),
      };
      if (input.from) agent.turns.delivered = agent.turns.input;
    }
    const caps = sessionCapabilities(agent.session);
    this.port.beginTurn(agent, envelope);

    const isOpeningReply = () => this.opening(agent) === opening && !opening.replied;
    try {
      if (input && this.queue.markStarting(input)) {
        this.port.updateInput(input);
      }
      if (input?.status === "starting") {
        opening.deliveryTimer = this.revealPendingDelivery(input, isOpeningReply);
      }
      const pooled = this.cb?.geminiPools && sharedGeminiSlug(logicalModel);
      const session = agent.session;
      if (pooled && !this.cb?.geminiPools?.catalogKnown && session.ensureStarted) {
        await session.ensureStarted();
        if (this.opening(agent) !== opening || agent.session !== session) return;
        this.assertWritable();
        if (agent.info.model !== logicalModel) {
          this.clearOpening(agent);
          this.settleIdleReply(agent);
          await this.dispatchPrompt(agent, prompt, input, banner, trigger);
          return;
        }
        route = this.route(agent, preferredPhysical);
        if (route?.retryAt !== undefined && input && !input.triggerId && !envelope.recovery) {
          this.clearOpening(agent);
          this.settleIdleReply(agent);
          this.requeueUnsent(input);
          this.holdRoutedDispatch(agent, route.retryAt, route.model);
          return;
        }
      }
      if (route?.retryAt !== undefined) throw new Error("Gemini quota is not yet available");
      if (pooled && !route && this.cb?.geminiPools?.catalogKnown) {
        throw new Error("No eligible Gemini quota pool is available");
      }
      if (route) {
        if (!session.setRoutedModel) throw new Error("Gemini model switching is unavailable");
        const effort = clampGeminiEffort(
          route.model,
          session.getState().config.effort,
          session.getAvailableThinkingLevels?.(route.model),
        );
        await session.setRoutedModel(route.model, effort);
        if (this.opening(agent) !== opening || agent.session !== session) return;
        this.assertWritable();
        if (agent.info.model !== logicalModel) {
          // /model changed while Pi was preparing this prompt. No write occurred.
          this.clearOpening(agent);
          this.settleIdleReply(agent);
          await this.dispatchPrompt(agent, prompt, input, banner, trigger);
          return;
        }
        agent.dispatch.geminiTurn = { logicalModel, physicalModel: route.model };
      }
      if (banner) {
        this.port.openReply(agent);
        agent.handler(banner);
      }
      // Keep retry envelopes pristine: uncertain writes must not carry the handoff again.
      const handoff = agent.codexHandoff && !/^\/compact(?:\s|$)/.test(envelope.text.trim());
      const text = handoff
        ? codexHistory(
            this.workspace.messages,
            agent.info.id,
            session.getState().config.uploadsDir,
          ) + envelope.text
        : envelope.text;
      const receipt = await agent.session.send(
        caps.acceptsEnvelope ? { ...envelope, text, trigger } : text,
        {
          onBeforeWrite: (attempt) => {
            this.assertWritable();
            if (this.opening(agent) !== opening) throw new Error("Prompt dispatch cancelled");
            if (
              outage &&
              (this.workspace.leadOutage !== outage ||
                !outage.batch ||
                outage.batch.id !== envelope.reportId ||
                (!outage.batch.manual && Date.now() >= outage.deadline))
            ) {
              throw new Error("Outage recovery cancelled before sending");
            }
            // Cold startup can yield after composing evidence. Check again
            // before the backend write, including a rate-limit replay.
            const origin =
              input ??
              (trigger === "retry" ? this.workspace.findMessage(envelope.inputId) : undefined);
            if (origin?.assignment) this.cb?.checkAssignmentEvidence?.(this.workspace.id, origin);
            this.persistWriteClaim(input, attempt, handoff ? agent : undefined);
            opening.writeClaimed = true;
            if (route) this.cb?.geminiPools?.activated(route.model);
            else if (this.cb?.geminiPools) {
              const configured = agent.session.getState().config.model;
              if (configured?.startsWith("google-ai-ultra/")) {
                agent.dispatch.geminiTurn = { logicalModel, physicalModel: configured };
                this.cb.geminiPools.activated(configured);
              }
            }
            if (!input) return;
            if (envelope.reportId)
              this.cb?.onReportDeliveryState?.(envelope.reportId, "dispatching");
            this.port.updateInput(input);
          },
        },
      );
      if (this.opening(agent) !== opening) {
        if (
          envelope.reportId &&
          input?.status === "dispatching" &&
          !this.workspace.agents.has(agent.info.id) &&
          receipt?.disposition === "rejected"
        ) {
          const heir = this.workspace.resolveAgent();
          this.queue.assignAgent(input, heir?.info.id);
          this.requeueUnsent(input);
          if (heir) this.dequeueNext(heir.info.id);
        }
        return;
      }
      if (receipt?.disposition === "rejected") {
        if (handoff) agent.codexHandoff = true;
        if (
          receipt.retryable &&
          input &&
          !input.triggerId &&
          !(envelope.reportId && envelope.reportId === this.workspace.leadOutage?.batch?.id)
        ) {
          this.requeueUnsent(input);
          this.clearOpening(agent);
          this.settleIdleReply(agent);
          this.scheduleDequeue(agent, 100, () => this.dequeueNext(agent.info.id));
        } else {
          this.failDispatch(agent, input, "error", receipt.error ?? "Prompt rejected");
        }
      } else if (receipt?.disposition !== "started") {
        const handled = receipt?.disposition === "handled";
        this.acceptDispatch(agent, envelope.inputId, !handled);
        if (handled) agent.dispatch.activeReportId = undefined;
        if (!caps.explicitSettlement && !agent.session.isRunning) this.settleActiveReport(agent);
        this.settleIdleReply(agent);
      }
    } catch (err) {
      if (this.opening(agent) !== opening) return;
      this.failDispatch(
        agent,
        input,
        input?.status === "dispatching" ? "outcome_unknown" : "error",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      // A Pi `started` RPC receipt can precede proof of acceptance.
      if (!isOpeningReply()) {
        clearTimeout(opening.deliveryTimer);
        opening.deliveryTimer = undefined;
      }
    }
  }

  // Restart recovery treats a durable claim as non-replayable without contrary
  // evidence. Only idle sends supply native attempt evidence for a report probe.
  private persistWriteClaim(
    input?: Message,
    attempt?: DispatchAttempt,
    handoff?: AgentEntry,
  ): void {
    const rollback = input ? this.queue.claimWrite(input, attempt) : undefined;
    if (input) this.workspace.touch([input.id]);
    if (handoff) delete handoff.codexHandoff;
    try {
      this.cb?.onSaveNow?.();
    } catch (error) {
      if (handoff) handoff.codexHandoff = true;
      rollback?.();
      throw error;
    }
  }

  // Persist proof of non-delivery before publishing the renewed queue affordance
  // or mirroring the report journal. Keep the row in its original FIFO position.
  private requeueUnsent(msg: Message): void {
    this.workspace.touch([msg.id]);
    this.queue.requeue(msg);
    this.cb?.onSaveNow?.();
    if (msg.queuedEnvelope?.reportId)
      this.cb?.onReportDeliveryState?.(msg.queuedEnvelope.reportId, "enqueued");
    this.port.updateInput(msg);
  }

  private requeueOrDropUnreported(msg: Message): void {
    if (isLeadInput(msg.from) && this.workspace.projectLink?.unreported) {
      this.queue.requeue(msg);
      if (this.cancelQueued(msg.id, true)) {
        this.cb?.onSaveNow?.();
        this.cb?.onMessageRemoved?.(this.workspace.id, msg.id);
      }
      return;
    }
    this.requeueUnsent(msg);
  }

  private enqueueManualInput(
    msg: Message,
    agentId: string,
    envelope: PromptEnvelope,
    mode: "queued" | "starting",
    admission?: ManualInputAdmission,
  ): void {
    const paired = admission?.panelContext;
    this.enqueue(
      msg,
      agentId,
      paired
        ? {
            ...envelope,
            panelContext: paired.text,
            reportId: paired.reportId,
            recovery: paired.recovery,
          }
        : envelope,
      mode,
      admission,
    );
  }

  private enqueue(
    msg: Message,
    agentId: string | undefined,
    envelope: PromptEnvelope,
    mode: "queued" | "starting" | "steering",
    admission?: ManualInputAdmission,
  ): void {
    this.assertWritable();
    this.queue.admit(msg, agentId, envelope, mode);
    const panelMessage: Message | undefined =
      envelope.panelContext === undefined
        ? undefined
        : makeUserMessage(envelope.panelContext, "done", {
            id: pairedPanelMessageId(msg.id),
            to: agentId,
            timestamp: msg.timestamp,
            from: { workspaceId: this.workspace.id, name: "Outage report", role: "panel" },
          });
    const messages = panelMessage ? [panelMessage, msg] : [msg];
    this.workspace.messages.push(...messages);
    this.workspace.touch(messages.map((message) => message.id));
    admission?.stage();
    const batch = this.workspace.leadOutage?.batch;
    if (batch?.parts?.length && envelope.reportId === batch.id)
      (panelMessage ?? msg).reportBatch = { id: batch.id, parts: batch.parts };
    try {
      this.cb?.onSaveNow?.();
    } catch (error) {
      for (const message of messages) {
        const idx = this.workspace.messages.lastIndexOf(message);
        if (idx >= 0) this.workspace.messages.splice(idx, 1);
      }
      this.port.forgetChanges(messages);
      try {
        admission?.rollback();
      } catch (rollbackError) {
        console.error(
          `[workspace] ${this.workspace.id}: could not persist manual input rollback`,
          rollbackError,
        );
      }
      throw error;
    }
    admission?.committed();
    if (msg.clientRequestId) this.port.recordAdmission(msg);
    if (msg.timestamp > this.workspace.lastActivityAt)
      this.workspace.lastActivityAt = msg.timestamp;
    if (panelMessage && envelope.reportId)
      this.cb?.onReportDeliveryState?.(envelope.reportId, "enqueued");
    for (const message of messages) this.cb?.onNewMessage(this.workspace.id, message);
  }

  private completeDispatch(
    msg: Message,
    status: DispatchResult,
    errorMessage?: string,
    beforeBroadcast?: () => void,
  ): void {
    this.workspace.touch([msg.id]);
    const link = this.workspace.projectLink;
    if (
      status === "done" &&
      msg.queuedFor &&
      link?.role === "worker" &&
      !link.unreported &&
      !this.workspace.aside &&
      !msg.triggerId &&
      !msg.localCommand &&
      !/^\/(compact|quota|usage)(?:\s|$)/.test(msg.content.trim())
    ) {
      let latest: Message["workerInput"];
      for (const m of this.workspace.messages) {
        if (m.workerInput && m.workerInput.order > (latest?.order ?? 0)) latest = m.workerInput;
      }
      const scope = latest && this.workspace.findMessage(latest.scopeId);
      // A supplement belongs to the open request. An unbound question
      // after delivery starts its own span, even on a reused worker.
      const inherit =
        scope &&
        !scope.workerInput?.finished &&
        !scope.assignment?.stopped &&
        (!msg.from || scope.from);
      msg.workerInput = {
        agentId: msg.queuedFor,
        order: (latest?.order ?? 0) + 1,
        scopeId: !msg.assignment && inherit ? scope.id : msg.id,
      };
    }
    const submission = msg.pendingSubmission;
    const { quote, reportId } = this.queue.settle(msg, status);
    this.cb?.onSaveNow?.();
    if (status === "done" && submission)
      this.cb?.onUserSubmission?.({
        ...submission,
        workspaceId: this.workspace.id,
        messageId: msg.id,
        timestamp: msg.timestamp,
      });
    if (msg.assignment) this.cb?.onAssignmentSettled?.(this.workspace.id);
    if (msg.triggerId && this.cb?.schedules)
      mirrorScheduleRow(this.cb.schedules, this.workspace.id, msg);
    if (reportId)
      this.cb?.onReportDeliveryState?.(
        reportId,
        status === "done" ? "sent_to_pi" : status,
        status === "done" ? { acceptedByPiAt: Date.now() } : { errorMessage },
      );
    beforeBroadcast?.();
    this.port.updateInput(msg, status, msg.content, msg.events, quote);
  }

  private acceptDispatch(entry: AgentEntry, inputId?: string, started = false): void {
    const opening = this.opening(entry);
    if (!opening || inputId !== opening.envelope.inputId) return;
    const openReply = () => {
      if (started && entry.session.isRunning && !opening.replied) this.port.openReply(entry);
    };
    if (opening.input) {
      entry.dispatch.activeReportId = opening.envelope.reportId;
      // Commit the receipt first, then announce the replacement before clearing the pending row.
      this.completeDispatch(opening.input, "done", undefined, openReply);
      observeScheduledTurn(this.cb?.schedules, this.workspace.id, entry, false);
    } else {
      openReply();
    }
    this.clearOpening(entry);
    this.scheduleDequeue(entry, 0, () => this.dequeueNext(entry.info.id));
  }

  private settleActiveReport(entry: AgentEntry): void {
    const reportId = entry.dispatch.activeReportId;
    if (!reportId) return;
    this.cb?.onReportDeliveryState?.(reportId, "settled", {
      settledAt: Date.now(),
    });
    entry.dispatch.activeReportId = undefined;
  }

  private failDispatch(
    entry: AgentEntry,
    msg: Message | undefined,
    status: "error" | "outcome_unknown",
    reason: string,
  ): void {
    if (msg) {
      entry.dispatch.lastEnvelope = undefined;
      this.completeDispatch(msg, status, reason);
    }
    const replied = this.opening(entry)?.replied;
    this.clearOpening(entry);
    if (status === "error" && !this.port.isDisposed() && (!replied || entry.live.currentMsg))
      entry.handler({ kind: "error", content: `[send failed] ${reason}` });
    else if (!entry.live.currentMsg) this.settleIdleReply(entry);
    this.scheduleDequeue(entry, 0, () => this.dequeueNext(entry.info.id));
  }

  private settleIdleReply(entry: AgentEntry): void {
    if (!entry.session.isRunning) this.port.endTurn(entry, true);
  }

  cancelOpeningPrompt(entry: AgentEntry, reason: string): void {
    const opening = this.opening(entry);
    if (!opening) return;
    this.clearOpening(entry);
    entry.dispatch.lastEnvelope = undefined;
    const input = opening.input;
    if (input?.status === "starting") this.completeDispatch(input, "error", reason);
    else if (input?.status === "dispatching") this.completeDispatch(input, "outcome_unknown");
  }

  findRecoveryInput(reportId: string): Message | undefined {
    return this.queue.findByReportId(reportId);
  }

  settleRecoveryOnHold(row: Message, restoring: boolean): void {
    if (row.status === "queued" || row.status === "starting")
      this.completeDispatch(
        row,
        "error",
        restoring
          ? "Server restarted before recovery dispatch"
          : "Recovery stopped before dispatch",
      );
    else if (restoring && row.status === "dispatching")
      this.completeDispatch(row, "outcome_unknown");
  }

  finishBatchedRow(id: string, status: "done" | "outcome_unknown"): void {
    const row = this.workspace.findMessage(id);
    if (isUnsentInboxRow(row)) this.completeDispatch(row, status);
  }

  resolveQueuedReport(row: Message, status: DispatchResult, errorMessage?: string): void {
    if (row.status === "queued" && isInboxReport(row) && this.workspace.findMessage(row.id) === row)
      this.completeDispatch(row, status, errorMessage);
  }

  recoveryAvailability(agentId: string): "unavailable" | "blocked" | "ready" {
    const entry = this.workspace.agents.get(agentId);
    if (!entry || this.port.isDisposed()) return "unavailable";
    return !this.isWritable() ||
      this.dispatchHeld(entry) ||
      this.held(entry) ||
      this.route(entry)?.retryAt !== undefined
      ? "blocked"
      : "ready";
  }

  startRecovery(
    agentId: string,
    reportId: string,
    text: string,
    recovery: NonNullable<PromptEnvelope["recovery"]>,
  ): void {
    const entry = this.workspace.agents.get(agentId)!;
    const envelope = { inputId: reportId, reportId, text, recovery };
    const msg = makeUserMessage(text, "starting", {
      id: reportId,
      to: agentId,
      from: { workspaceId: this.workspace.id, name: "Network recovery", role: "panel" },
    });
    this.enqueue(msg, undefined, envelope, "starting");
    void this.dispatchPrompt(entry, envelope, msg);
  }

  ensureReportQueued(
    id: string,
    agentId: string,
    envelope: PromptEnvelope,
    from: MessageOrigin,
    content: string,
    reportKind?: ReportKind,
  ): Message {
    const existing = this.workspace.findMessage(id);
    if (existing) {
      if (existing.status === "queued" && !existing.queuedFor) {
        const rollback = this.queue.assignAgent(existing, agentId);
        try {
          this.workspace.touch([existing.id]);
          this.cb?.onSaveNow?.();
        } catch (error) {
          rollback();
          throw error;
        }
        this.port.updateInput(existing);
      }
      return existing;
    }
    const msg = makeUserMessage(content, "queued", {
      id,
      queuedFor: agentId,
      from,
      ...(reportKind ? { reportKind } : {}),
    });
    this.enqueue(msg, agentId, envelope, "queued");
    return msg;
  }

  settleStartingOnRestore(): void {
    const batch = this.workspace.leadOutage?.batch;
    for (const msg of this.workspace.messages) {
      // Recovery restore settles the batch and its unwritten input together.
      if (msg.status === "starting" && !(batch && msg.queuedEnvelope?.reportId === batch.id))
        this.completeDispatch(
          msg,
          msg.triggerId ? "outcome_unknown" : "error",
          "Server restarted before sending the message",
        );
    }
  }

  settlePlainDispatchingOnRestore(): void {
    for (const msg of this.workspace.messages) {
      if (msg.status === "dispatching" && !msg.dispatchAttempt?.reportId) {
        this.completeDispatch(msg, "outcome_unknown");
      }
    }
  }

  async recoverDispatchingReport(
    msg: Message,
    commit: (settle: () => void) => Promise<void>,
    probe = true,
  ): Promise<void> {
    const agentId = msg.queuedFor;
    const entry = this.workspace.agents.get(agentId ?? "");
    if (!entry && msg.status === "dispatching") {
      const attempt = msg.dispatchAttempt;
      await this.retiredReportAgents.get(agentId ?? "")?.catch(() => {});
      await commit(() => {
        if (
          msg.status !== "dispatching" ||
          msg.queuedFor !== agentId ||
          msg.dispatchAttempt !== attempt ||
          !attempt?.reportId
        )
          return;
        const found = probePersistedDispatch(attempt, this.workspace.normalizedCwd);
        this.completeDispatch(msg, found ? "done" : "outcome_unknown");
      });
      return;
    }
    if (!entry || entry.dispatch.phase.kind !== "idle" || msg.status !== "dispatching") return;
    entry.dispatch.phase = { kind: "probing_recovery" };
    const attempt = msg.dispatchAttempt;
    try {
      // Set the queue fence synchronously; run the probe outside the caller’s board commit.
      await Promise.resolve();
      const found =
        probe &&
        attempt &&
        this.isWritable() &&
        probePersistedDispatch(attempt, this.workspace.normalizedCwd);
      if (!this.workspace.agents.has(entry.info.id)) {
        await this.recoverDispatchingReport(msg, commit, probe);
      } else {
        await commit(() => {
          if (msg.status === "dispatching")
            this.completeDispatch(msg, found && this.isWritable() ? "done" : "outcome_unknown");
        });
      }
    } finally {
      if (entry.dispatch.phase.kind === "probing_recovery") {
        entry.dispatch.phase = { kind: "idle" };
      }
    }
  }

  dispatchHeld(agent: AgentEntry): boolean {
    return (
      agent.session.isRunning ||
      agent.dispatch.phase.kind !== "idle" ||
      !!agent.session.dispatchBlocked
    );
  }

  seal(): void {
    for (const msg of this.workspace.messages) {
      if (msg.status === "queued" || msg.status === "starting")
        this.completeDispatch(msg, "error", "Project sealed");
      else if (msg.status === "dispatching") this.completeDispatch(msg, "outcome_unknown");
    }
    for (const entry of this.workspace.agents.values()) {
      this.clearTimers(entry);
      this.clearOpening(entry);
      this.dropRetry(entry);
    }
  }

  // A turn ended. A retry that fell due while it ran goes now, through the
  // process already up: the start slots space new ones.
  private afterTurn(agentId: string): void {
    const entry = this.workspace.agents.get(agentId);
    if (
      entry &&
      isRetryPending(entry.dispatch.hold) &&
      Date.now() >= (holdDeadline(entry.dispatch.hold) ?? 0) &&
      this.retryLast(agentId)
    ) {
      return;
    }
    this.dequeueNext(agentId);
  }

  // Runs whenever an agent becomes idle: promote the oldest queued message
  // for that agent and dispatch its stored prompt.
  dequeueNext(agentId: string, preferredPhysical?: string): void {
    const entry = this.workspace.agents.get(agentId);
    if (!this.canDequeue() || !entry || this.held(entry)) return;
    if (this.dispatchHeld(entry)) {
      if (entry.session.dispatchBlocked) void entry.session.recheckIsolation?.();
      return;
    }
    const route = this.route(entry, preferredPhysical);
    if (
      route?.retryAt !== undefined &&
      (this.queue.hasQueued(agentId) ||
        this.cb?.schedules
          ?.list(this.workspace.id)
          .some(
            (item) =>
              (item.status === "due_waiting" ||
                (item.status === "scheduled" && item.trigger.runAt <= Date.now())) &&
              (item.agentId ?? this.workspace.resolveAgent()?.info.id) === agentId,
          ))
    ) {
      this.holdRoutedDispatch(entry, route.retryAt, route.model);
      return;
    }
    const outageBatchId = this.workspace.leadOutage
      ? (this.workspace.leadOutage.batch?.id ?? "")
      : undefined;
    while (true) {
      const msg = this.queue.nextForDequeue(agentId, outageBatchId);
      if (!msg) {
        if (this.workspace.leadOutage) return;
        break;
      }
      if (!isLeadInput(msg.from) || !this.workspace.projectLink?.unreported) {
        if (!this.refreshAssignment(msg, agentId)) continue;
        const queued = msg.queuedEnvelope ?? { inputId: msg.id, text: msg.content };
        let envelope = queued;
        if (msg.aside) {
          try {
            envelope = this.cb?.prepareAsideDispatch?.(this.workspace.id, msg, queued) ?? queued;
          } catch (error) {
            // A corrupt/missing anchor image must fail only this input, never
            // escape the dequeue timer and take the service down. Settle it
            // as error and keep dequeuing the next queued item.
            console.error(
              `[aside] Could not prepare queued dispatch ${msg.id} in ${this.workspace.id}`,
              error,
            );
            this.workspace.touch([msg.id]);
            const { quote } = this.queue.settle(msg, "error");
            try {
              this.cb?.onSaveNow?.();
            } catch (saveError) {
              console.error(
                `[aside] Could not save failed dispatch ${msg.id} in ${this.workspace.id}`,
                saveError,
              );
              this.cb?.onPersist?.();
            }
            this.port.updateInput(msg, "error", msg.content, msg.events, quote);
            continue;
          }
        }
        void this.dispatchPrompt(entry, envelope, msg, undefined, undefined, preferredPhysical);
        return;
      }
      if (!this.cancelQueued(msg.id)) break;
      this.cb?.onMessageRemoved?.(this.workspace.id, msg.id);
    }
    try {
      this.dispatchScheduled(entry, preferredPhysical);
    } catch (error) {
      // A failed durable claim must not take down other workspaces or send the input.
      console.error(`[schedule] Could not hand off in ${this.workspace.id}`, error);
    }
  }

  private dispatchScheduled(entry: AgentEntry, preferredPhysical?: string): void {
    const agentId = entry.info.id;
    const store = this.cb?.schedules;
    const ws = this.workspace;
    if (
      !store ||
      ws.isArchived ||
      !ws.messagesLoaded ||
      entry.live.currentMsg ||
      (entry.live.runState ?? entry.session.runState ?? "idle") !== "idle" ||
      this.queue.hasQueued(agentId)
    )
      return;
    const due = store.claim(ws.id, agentId, ws.resolveAgent()?.info.id);
    if (!due) return;
    const existing = ws.findMessage(due.triggerId);
    if (existing) {
      store.markOutcomeUnknown(ws.id, due.triggerId);
      mirrorScheduleRow(store, ws.id, existing);
      return;
    }
    const row = makeUserMessage(due.text, "starting", {
      id: due.triggerId,
      triggerId: due.triggerId,
      queuedFor: agentId,
    });
    const envelope = { inputId: row.id, text: `[Scheduled follow-up]\n${row.content}` };
    try {
      this.enqueue(row, agentId, envelope, "starting");
    } catch (error) {
      store.markCancelled(ws.id, due.triggerId);
      throw error;
    }
    void this.dispatchPrompt(entry, envelope, row, undefined, "auto", preferredPhysical);
  }

  pauseLimitedQueue(entry: AgentEntry): void {
    const id = entry.info.id;
    if (!this.queue.hasQueued(id) || this.workspace.leadOutage || needsWake(entry.dispatch.hold))
      return;
    const delay = 60_000;
    const until = Date.now() + delay;
    entry.dispatch.lastEnvelope = undefined;
    entry.dispatch.hold = { kind: "queue_cooldown", until };
    this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry));
    this.workspace.postSystemMessage(
      `⏳ **${entry.info.name}** hit a rate limit without a reset time. Queued messages can resume at ${new Date(until).toLocaleTimeString("en-US")}. The failed input won't be retried.`,
    );
    this.scheduleRetry(id, delay);
  }

  // Hold an agent's queue until `until`; with `retry`, a rate-limit backoff
  // that only retryLast ends.
  pauseAgent(agentId: string, until: number, retry = false, gemini?: GeminiRetry): void {
    const entry = this.workspace.agents.get(agentId);
    if (!entry) return;
    if (retry) {
      entry.dispatch.hold = {
        kind: "rate_limit_retry",
        until,
        envelope: gemini?.mode === "queue" ? undefined : entry.dispatch.lastEnvelope,
        ...(gemini && { gemini }),
      };
      this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry), true);
    } else {
      entry.dispatch.hold = { kind: "spacing", until };
    }
  }

  // A spacing pause is over: lift it and move the queue. Its timer can fire
  // a millisecond before Date.now() reaches the end of the pause.
  endPause(agentId: string): void {
    const entry = this.workspace.agents.get(agentId);
    if (!entry || entry.dispatch.hold.kind !== "spacing") return;
    entry.dispatch.hold = { kind: "none" };
    this.dequeueNext(agentId);
  }

  held(entry: AgentEntry, now = Date.now()): boolean {
    return isAgentHeld(entry.dispatch.hold, now);
  }

  hasPendingRetry(entry: AgentEntry): boolean {
    return isRetryPending(entry.dispatch.hold);
  }

  isRetryPending(agentId: string): boolean {
    const entry = this.workspace.agents.get(agentId);
    return !!entry && isRetryPending(entry.dispatch.hold);
  }

  retryDeadline(agentId: string): number | undefined {
    const entry = this.workspace.agents.get(agentId);
    return entry && needsWake(entry.dispatch.hold) ? holdDeadline(entry.dispatch.hold) : undefined;
  }

  clearRetry(agentId: string): void {
    const entry = this.workspace.agents.get(agentId);
    if (entry) this.dropRetry(entry);
  }

  scheduleRateLimitPause(
    agentId: string,
    until: number,
    now = Date.now(),
    retryPhysical?: string,
  ): { hasEnvelope: boolean } | null {
    const entry = this.workspace.agents.get(agentId);
    if (!entry) return null;
    if (
      !entry.live.currentMsg &&
      entry.dispatch.phase.kind === "idle" &&
      !isRetryPending(entry.dispatch.hold)
    ) {
      entry.dispatch.lastEnvelope = undefined;
    }
    if (
      needsWake(entry.dispatch.hold) &&
      (retryPhysical || (holdDeadline(entry.dispatch.hold) ?? 0) > now)
    ) {
      return null;
    }
    this.pauseAgent(
      agentId,
      until,
      true,
      retryPhysical ? { mode: "resume", physicalModel: retryPhysical } : undefined,
    );
    const hasEnvelope =
      entry.dispatch.hold.kind === "rate_limit_retry" && !!entry.dispatch.hold.envelope;
    return { hasEnvelope };
  }

  persistedHold(
    entry: AgentEntry,
  ): Pick<AgentState, "pausedUntil" | "queuePausedUntil" | "lastEnvelope" | "geminiRetry"> {
    if (entry.dispatch.hold.kind === "queue_cooldown")
      return { queuePausedUntil: entry.dispatch.hold.until };
    if (entry.dispatch.hold.kind !== "rate_limit_retry") return {};
    return {
      pausedUntil: entry.dispatch.hold.until,
      lastEnvelope: entry.dispatch.hold.envelope,
      ...(entry.dispatch.hold.gemini && { geminiRetry: entry.dispatch.hold.gemini }),
    };
  }

  restoreHold(
    entry: AgentEntry,
    state: Pick<AgentState, "pausedUntil" | "queuePausedUntil" | "geminiRetry">,
    restoredEnvelope?: PromptEnvelope,
  ): void {
    if (state.queuePausedUntil !== undefined) {
      entry.dispatch.hold = { kind: "queue_cooldown", until: state.queuePausedUntil };
      return;
    }
    entry.dispatch.lastEnvelope = restoredEnvelope;
    if (state.pausedUntil !== undefined) {
      entry.dispatch.hold = {
        kind: "rate_limit_retry",
        until: state.pausedUntil,
        envelope: restoredEnvelope,
        ...(state.geminiRetry && { gemini: state.geminiRetry }),
      };
    }
  }

  handleProcessIsolation(entry: AgentEntry, isolation: ProcessIsolation, progress: boolean) {
    const { id } = entry.info;
    const repeated = !!entry.turns.input?.isolationResumed;
    const resume = decideIsolationResume(entry.turns.input, isolation.retry, {
      available: !this.workspace.leadOutage && !this.workspace.isArchived && this.isWritable(),
      repeated,
      progress,
    });
    if (resume) {
      entry.dispatch.hold =
        resume === "continue"
          ? { kind: "isolation_resume", source: isolation.source, mode: "continue" }
          : {
              kind: "isolation_resume",
              source: isolation.source,
              mode: "replay",
              envelope: resume,
            };
      this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry), true);
    }
    const active = () =>
      this.workspace.agents.get(id) === entry && !this.workspace.isArchived && this.isWritable();
    void isolation.isolated.then(
      () => {
        if (active()) this.afterTurn(id);
      },
      () => {
        // Retain the dispatch fence even if Stop cancels the retry.
        this.dropRetry(entry);
        if (active()) {
          this.workspace.postSystemMessage(
            `⚠ **${entry.info.name}**: ${isolation.source} process shutdown could not be confirmed. The queue is held; no prompt was sent.`,
          );
          this.cb?.onSaveNow?.();
        }
      },
    );
    return { retry: !!resume, repeated };
  }

  dropRetry(entry: AgentEntry, clearEnvelope = false): void {
    if (clearEnvelope) entry.dispatch.lastEnvelope = undefined;
    if (!needsWake(entry.dispatch.hold)) return;
    this.cancelRetry(entry);
    entry.dispatch.hold = { kind: "none" };
    this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry));
  }

  // Rate-limit or process-isolation recovery, if a retry is still pending (a stop or
  // an archive drops it): re-dispatch the last prompt, or tell the agent to carry on
  // when the turn cut was one the CLI started. A turn running now keeps it pending;
  // it goes when that turn ends.
  retryLast(agentId: string): boolean {
    const entry = this.workspace.agents.get(agentId);
    if (!entry) return false;
    const hold = entry.dispatch.hold;
    if (hold.kind === "queue_cooldown") {
      if (Date.now() >= hold.until) this.dropRetry(entry);
      return false;
    }
    if (!this.canDequeue() || !isRetryPending(hold) || this.dispatchHeld(entry)) return false;
    let preferredPhysical: string | undefined;
    if (hold.kind === "rate_limit_retry" && hold.gemini) {
      if (Date.now() < hold.until) return false;
      const pools = this.cb?.geminiPools;
      const session = entry.session;
      if (pools && !pools.catalogKnown && session.ensureStarted && !this.workspace.leadOutage) {
        // Keep the durable envelope and a wake even if discovery fails. Stop, /model
        // and a newer wake replace this hold and invalidate the pending callback.
        const delay = 60_000;
        const pending = { ...hold, until: Date.now() + delay };
        entry.dispatch.hold = pending;
        this.scheduleRetry(agentId, delay);
        void session.ensureStarted().then(
          () => {
            if (
              !pools.catalogKnown ||
              entry.dispatch.hold !== pending ||
              entry.session !== session ||
              this.workspace.agents.get(agentId) !== entry ||
              !this.canDequeue()
            )
              return;
            entry.dispatch.hold = hold;
            this.retryLast(agentId);
          },
          () => {
            /* The existing timer retries catalog discovery. */
          },
        );
        return true;
      }
      const route = this.route(entry, hold.gemini.physicalModel);
      if (route?.retryAt !== undefined) {
        entry.dispatch.hold = {
          ...hold,
          until: route.retryAt,
          gemini: { ...hold.gemini, physicalModel: route.model },
        };
        this.scheduleRetry(agentId, route.retryAt - Date.now());
        return false;
      }
      if (
        !route ||
        this.workspace.leadOutage ||
        (hold.gemini.mode === "resume" && entry.turns.input?.stopped)
      ) {
        this.dropRetry(entry);
        return false;
      }
      preferredPhysical = route.model;
      if (hold.gemini.mode === "queue" || (!hold.envelope && this.queue.hasQueued(agentId))) {
        this.dropRetry(entry);
        this.dequeueNext(agentId, preferredPhysical);
        return true;
      }
    }
    this.dropRetry(entry);
    if (hold.kind === "isolation_resume") {
      if (this.workspace.leadOutage || entry.turns.input?.stopped) return false;
      if (entry.turns.input) entry.turns.input.isolationResumed = true;
      const replay = hold.mode === "replay" ? hold.envelope : undefined;
      this.workspace.postSystemMessage(
        `↻ **${entry.info.name}**: ${hold.source} interrupted the turn. ${replay ? "Retrying the original input once" : "Resuming once without repeating completed actions"} on a fresh process.`,
      );
      void this.dispatchPrompt(
        entry,
        replay ??
          `[From the panel] ${hold.source} interrupted your turn. Continue where you left off. Do not repeat completed actions.`,
        undefined,
        undefined,
        "retry",
      );
      return true;
    }
    if (hold.envelope) {
      void this.dispatchPrompt(
        entry,
        hold.envelope,
        undefined,
        undefined,
        "retry",
        preferredPhysical,
      );
      return true;
    }
    // A message waiting for the agent resumes it as well as a carry-on.
    if (this.queue.hasQueued(agentId)) return false;
    this.workspace.postSystemMessage(
      `↻ **${entry.info.name}** was told to carry on where the usage limit cut it off.`,
    );
    void this.dispatchPrompt(
      entry,
      "[From the panel] A usage limit cut your turn off. Carry on where you left off.",
      undefined,
      undefined,
      "retry",
      preferredPhysical,
    );
    // Cut off again, it is told to carry on again, not as a prompt of ours.
    entry.dispatch.lastEnvelope = undefined;
    return true;
  }

  // Remove a still-queued message. Returns false if it no longer exists or
  // already started running.
  // A steered one is the running turn's already: only a stop that ends the
  // turn with it (`true`) takes back a written steer, while `"unclaimed"` also
  // drops an unwritten boundary-promotion reservation.
  cancelQueued(messageId: string, evenSteered: boolean | "unclaimed" = false): boolean {
    const removed = this.workspace.findMessage(messageId);
    if (!removed || !this.queue.cancel(removed, evenSteered)) return false;
    const envelope = removed.queuedEnvelope;
    const idx = this.workspace.messages.indexOf(removed);
    if (idx >= 0) this.workspace.messages.splice(idx, 1);
    if (envelope?.panelContext !== undefined) {
      const panelId = pairedPanelMessageId(removed.id);
      const panelIndex = this.workspace.messages.findIndex((msg) => msg.id === panelId);
      if (panelIndex >= 0) this.workspace.messages.splice(panelIndex, 1);
      this.cb?.onMessageRemoved?.(this.workspace.id, panelId);
    }
    const reportId = envelope?.reportId ?? removed.dispatchAttempt?.reportId;
    if (reportId || removed.assignment) this.cb?.onSaveNow?.();
    if (removed.assignment) this.cb?.onAssignmentSettled?.(this.workspace.id);
    if (reportId) {
      this.cb?.onReportDeliveryState?.(reportId, "error", {
        errorMessage: "Cancelled by user",
      });
    }
    return true;
  }

  restoreQueue(agentIds: ReadonlySet<string>): void {
    // An orphaned queued report is still owned by the Lead workspace.
    this.workspace.messages = this.queue.pruneOrphanedQueue(
      this.workspace.messages,
      agentIds,
      (ids) => this.workspace.touch(ids),
    );
  }
}
