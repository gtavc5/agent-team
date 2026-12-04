import type { DiscussionRounds } from "../../../shared/room-targets";
import { RoomDiscussion, roomUpdates, type DiscussionTurn } from "./room-discussion";
import { conclusionOf } from "./stream-projection";
import type { BoundarySteer, HostSessionHandle } from "../session/host";
import { ReadOnlyLegacySession } from "../session/legacy";
import { mirrorScheduleRow, ScheduledTurns } from "./schedule-handoff";
import { hasPersistedPiReport } from "../session/pi-storage";
import type {
  DispatchAttempt,
  InputTrigger,
  MessageStatus,
  PromptEnvelope,
  SessionConfig,
  StreamEvent,
} from "../session/types";
import type {
  AgentEntry,
  ForwardRef,
  ManualInputAdmission,
  Message,
  MessageOrigin,
  Workspace,
  WorkspaceCallbacks,
  TurnInput,
} from "./workspace";

export interface OpeningPrompt {
  envelope: PromptEnvelope;
  input?: Message;
  writeClaimed: boolean;
  replied: boolean;
  roomThrough?: number;
  replyTo?: string;
}

export type AcpInterruption = {
  isolated: Promise<void>;
  retry?: PromptEnvelope;
  refusalText: string;
};

type DispatchResult = "done" | "error" | "outcome_unknown";

type ManualInput = Pick<Message, "images" | "forwardRef" | "quote"> & {
  attachmentIds?: string[];
};

type DispatchWorkspace = Pick<
  Workspace,
  | "id"
  | "isArchived"
  | "messagesLoaded"
  | "name"
  | "normalizedCwd"
  | "agents"
  | "messages"
  | "lastActivityAt"
  | "projectLink"
  | "leadOutage"
  | "resolveAgent"
  | "findMessage"
  | "touch"
  | "agentInfo"
  | "postSystemMessage"
>;

// The workspace supplies lifecycle admission and renders the resulting dispatch effects.
interface DispatchPort {
  isDisposed(): boolean;
  canDispatch(): boolean;
  prepareManualInput(agentId: string, pair: boolean): ManualInputAdmission | undefined;
  updateInput(
    msg: Message,
    status?: MessageStatus,
    content?: string,
    events?: StreamEvent[],
    patch?: { quote: null },
  ): void;
  forgetChanges(rows: Message[]): void;
  beginTurn(entry: AgentEntry, envelope: PromptEnvelope): SessionConfig["backend"];
  openReply(entry: AgentEntry): void;
  endTurn(entry: AgentEntry, settleReply?: boolean): void;
  replaceSteeredReply(entry: AgentEntry, msg: Message): void;
  stopRoomTurn(entry: AgentEntry): void;
}

type DispatchCallbacks = Pick<
  WorkspaceCallbacks,
  | "canDequeue"
  | "schedules"
  | "onSaveNow"
  | "onReportDeliveryState"
  | "onNewMessage"
  | "onMessageRemoved"
  | "onAgentUpdated"
>;

export function makeUserMessage(
  content: string,
  status: MessageStatus,
  fields: Partial<Message> = {},
): Message {
  const { id = genId("msg"), timestamp = Date.now(), ...rest } = fields;
  return { id, kind: "user", agentId: null, content, timestamp, status, ...rest };
}

function queuedFor(agentId: string, includeSteered = true): (msg: Message) => boolean {
  return (msg) =>
    msg.status === "queued" && msg.queuedFor === agentId && (includeSteered || !msg.steering);
}

export function isLeadInput(from: MessageOrigin | undefined): boolean {
  return from?.role === "lead" || from?.role === "panel";
}

// The browser gets this predicate, not the stored prompt (which can contain private panel context).
export function canPromoteQueued(msg: Message): boolean {
  const envelope = msg.queuedEnvelope;
  return !!(
    msg.kind === "user" &&
    msg.status === "queued" &&
    msg.queuedFor &&
    !msg.from &&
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
    !msg.content
      .replace(/(?:^|\s)@\S+\s*/, " ")
      .trimStart()
      .startsWith("/")
  );
}

function isInboxReport(msg: Message): boolean {
  return !!msg.queuedEnvelope?.reportId && msg.queuedEnvelope.panelContext === undefined;
}

function isUnsentInboxRow(msg: Message | undefined): msg is Message {
  return (
    !!msg && msg.status === "queued" && !msg.steering && !msg.dispatchAttempt && isInboxReport(msg)
  );
}

function pairedPanelMessageId(userMessageId: string): string {
  return `${userMessageId}:panel`;
}

function inputTrigger(input?: Message): InputTrigger {
  const role = input?.from?.role;
  if (input?.roomAutomatic) return "auto";
  return !input || role === "panel" ? "system" : (role ?? "user");
}

export function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// Queue rows are the durable source of truth, in transcript order. Fences here
// only describe the currently attached sessions; they never survive restore.
export class WorkspaceDispatcher {
  private readonly scheduledTurns = new ScheduledTurns();
  private readonly openings = new WeakMap<AgentEntry, OpeningPrompt>();
  private readonly resumeAcp = new WeakMap<AgentEntry, { replay?: PromptEnvelope }>();
  private readonly resumedInputs = new WeakSet<TurnInput>();
  private readonly recoveryProbes = new WeakSet<AgentEntry>();
  private readonly promotedTurns = new Map<Message, string>();
  private readonly activeReports = new WeakMap<AgentEntry, string>();
  private readonly retiredReportAgents = new Map<string, Promise<void>>();
  private readonly steeringContext = new WeakMap<AgentEntry, Map<string, number>>();
  roomClock = 0;
  private readonly automaticInputs = new Map<string, { input: Message; turn: DiscussionTurn }>();
  private readonly discussion = new RoomDiscussion(
    () => [...this.workspace.agents.values()].map(({ info }) => info),
    () => this.roomClock,
    () => genId("discussion"),
    (turn) => this.enqueueDiscussion(turn),
  );

  get hasAutomaticInputs(): boolean {
    return this.automaticInputs.size > 0;
  }

  constructor(
    private readonly workspace: DispatchWorkspace,
    private readonly port: DispatchPort,
    private readonly cb?: DispatchCallbacks,
  ) {}

  opening(entry: AgentEntry): Readonly<OpeningPrompt> | undefined {
    return this.openings.get(entry);
  }

  replyOpened(entry: AgentEntry): void {
    const opening = this.openings.get(entry);
    if (opening) opening.replied = true;
  }

  isHandlingReport(entry: AgentEntry, reportId: string): boolean {
    return (
      this.opening(entry)?.envelope.reportId === reportId ||
      this.activeReports.get(entry) === reportId
    );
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
    this.scheduledTurns.observe(this.cb?.schedules, this.workspace.id, entry, true);
    // A terminal event can arrive before send() has resolved. Leave the
    // input fenced until its receipt arrives, then notify idle after settlement.
    if (this.opening(entry)?.input) return;
    if (entry.session.getState().config.backend === "codex") this.settleActiveReport(entry);
    this.openings.delete(entry);
    this.port.endTurn(entry);
    setTimeout(() => this.afterTurn(entry.info.id), 0);
  }

  attachSession(agentId: string, session: HostSessionHandle): void {
    session.on("session_checkpoint", () => {
      const entry = this.workspace.agents.get(agentId);
      if (!entry || !this.recoveryProbes.has(entry)) this.cb?.onSaveNow?.();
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
    session.setBoundarySteerSource?.(() => this.nextBoundarySteer(agentId, session));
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
      for (const [msg, turnId] of this.promotedTurns) {
        if (msg.queuedFor === agentId && msg.status === "queued" && turnId !== session.steerTurnId)
          this.requeueUnsent(msg);
      }
    });
    session.on("wakeDue", () => this.dequeueNext(agentId));
  }

  removingAgent(entry: AgentEntry): void {
    const opening = this.opening(entry);
    if (opening?.envelope.reportId && opening.input) {
      this.openings.delete(entry);
      if (!opening.writeClaimed) this.requeueUnsent(opening.input);
    } else {
      this.cancelOpeningPrompt(entry, "Agent removed");
    }
  }

  trackRemovedAgent(agentId: string, cleanup: Promise<void>): void {
    if (
      this.workspace.messages.some(
        (m) => m.queuedFor === agentId && m.status === "dispatching" && m.dispatchAttempt?.reportId,
      )
    ) {
      this.retiredReportAgents.set(agentId, cleanup);
      void cleanup.finally(() => this.retiredReportAgents.delete(agentId)).catch(() => {});
    }
  }

  moveRemovedAgentQueue(agentId: string): string[] {
    // What another session sent waits for the agent that takes over; the
    // sender was told it was queued and expects an answer.
    const heir = this.workspace.resolveAgent();
    if (this.workspace.agents.size < 2) this.cancelDiscussion({ cancelDrafts: false });
    else this.discussion.remove(agentId);
    for (const input of this.inputs()) {
      if (
        input.status === "queued" &&
        input.queuedFor === agentId &&
        (input.roomParent || input.roomAutomatic)
      )
        this.completeDispatch(input, "error", "Agent removed");
    }
    const queued = this.workspace.messages.filter((m) => !m.roomInputs && queuedFor(agentId)(m));
    for (const m of queued) {
      this.promotedTurns.delete(m);
      if (heir && m.from) m.queuedFor = heir.info.id;
      else if (m.queuedEnvelope?.reportId) delete m.queuedFor;
      else continue;
      delete m.steering;
      this.port.updateInput(m);
    }
    const dropped = queued.filter((m) => m.queuedFor === agentId).map((m) => m.id);
    this.workspace.messages = this.workspace.messages.filter((m) => !dropped.includes(m.id));
    if (heir && dropped.length < queued.length) {
      setTimeout(() => this.dequeueNext(heir.info.id), 0);
    }

    return dropped;
  }

  // A busy agent queues manual input, behind a pending retry but ahead of an
  // automatic carry-on. A paired outage continuation has its own priority.
  async admitManual(
    agent: AgentEntry,
    content: string,
    prompt: string,
    { images, forwardRef, quote, attachmentIds }: ManualInput,
    allowPair: boolean,
    onAccepted?: () => void,
  ): Promise<void> {
    const { admission, busy } = this.manualAdmission(agent, allowPair);
    const msg = makeUserMessage(content, busy ? "queued" : "starting", {
      images,
      forwardRef,
      ...(busy && { quote }),
      queuedFor: agent.info.id,
    });
    if (allowPair && !admission?.panelContext && this.workspace.agents.size > 1)
      this.noteRoomInput(msg, [agent.info.id]);
    this.enqueueManualInput(msg, { inputId: msg.id, text: prompt, attachmentIds }, admission);
    this.cancelDiscussion();
    this.beginRelay(msg, agent, prompt);
    const sending = busy ? undefined : this.dispatchPrompt(agent, msg.queuedEnvelope!, msg);
    onAccepted?.();
    if (sending) await sending;
    else this.dequeueNext(agent.info.id);
  }

  async admitForward(agent: AgentEntry, prompt: string, forwardRef: ForwardRef): Promise<void> {
    const { admission, busy } = this.manualAdmission(agent, true);
    const msg = makeUserMessage("", busy ? "queued" : "starting", {
      forwardRef,
      queuedFor: agent.info.id,
    });
    if (!admission?.panelContext && this.workspace.agents.size > 1)
      this.noteRoomInput(msg, [agent.info.id]);
    this.enqueueManualInput(msg, { inputId: msg.id, text: prompt }, admission);
    this.cancelDiscussion();
    this.beginRelay(msg, agent, prompt);
    if (!busy) await this.dispatchPrompt(agent, msg.queuedEnvelope!, msg);
    else this.dequeueNext(agent.info.id);
  }

  async admitRoom(
    content: string,
    fields: Omit<ManualInput, "attachmentIds">,
    deliveries: Array<{ agent: AgentEntry; text: string; attachmentIds?: string[] }>,
    rounds: DiscussionRounds,
    proposal: string,
    synthesizer?: string,
    accepted?: () => void,
  ): Promise<void> {
    const parent = makeUserMessage(content, "queued", fields);
    const through = rounds ? this.roomClock : undefined;
    const slots = deliveries.map(({ agent, text, attachmentIds }) => {
      const inputId = genId("input");
      return makeUserMessage("", "queued", {
        id: inputId,
        timestamp: parent.timestamp,
        queuedFor: agent.info.id,
        roomParent: parent.id,
        roomThrough: through,
        queuedEnvelope: { inputId, text, attachmentIds },
      });
    });
    // Supersede waiting lead recovery without including private recovery context in peer prompts.
    const admission = this.port.prepareManualInput(deliveries[0].agent.info.id, false);
    for (const [i, { agent }] of deliveries.entries()) {
      if (!agent.lastEnvelope && !this.resumeAcp.has(agent)) this.dropRetry(agent);
      const retried =
        agent.retryPending && !agent.session.isRunning && this.retryLast(agent.info.id);
      if (
        !retried &&
        !this.workspace.leadOutage &&
        !this.dispatchHeld(agent) &&
        !this.held(agent) &&
        !this.hasQueuedFor(agent.info.id)
      )
        slots[i].status = "starting";
    }
    this.noteRoomInput(
      parent,
      deliveries.map(({ agent }) => agent.info.id),
    );
    parent.roomInputs = slots;
    this.refreshRoomDelivery(parent);
    this.enqueue(parent, undefined, admission);
    accepted?.();
    this.cancelDiscussion();
    this.discussion.begin(
      parent.id,
      slots.map((input) => ({ agentId: input.queuedFor!, id: input.id })),
      rounds,
      proposal,
      synthesizer,
    );
    await Promise.all(
      deliveries.map(async ({ agent }, i) => {
        const input = slots[i];
        if (input.status === "starting")
          return this.dispatchPrompt(agent, input.queuedEnvelope!, input);
        this.dequeueNext(agent.info.id);
      }),
    );
  }

  private noteRoomInput(input: Message, recipients: string[]): void {
    input.roomRecipients = recipients;
    input.roomSequence = ++this.roomClock;
  }

  private beginRelay(input: Message, agent: AgentEntry, prompt: string): void {
    if (input.roomSequence)
      this.discussion.begin(input.id, [{ agentId: agent.info.id, id: input.id }], 0, prompt);
  }

  finishRoomTurn(entry: AgentEntry, message?: Message, interrupted = false): void {
    if (this.workspace.agents.size < 2 && !entry.discussionTurn) return;
    const text =
      message?.status === "done" &&
      !interrupted &&
      !entry.input?.stopped &&
      !message.content.startsWith("*(no output —")
        ? conclusionOf(message)
        : "";
    if (message && text) {
      message.roomSequence = ++this.roomClock;
      message.roomAuthor = entry.info.name;
    }
    if (entry.input) {
      const limit = this.discussion.settled(
        entry.info.id,
        entry.input.id,
        message && text ? { messageId: message.id, agentId: entry.info.id, text } : undefined,
      );
      if (limit && message?.discussion?.kind === "relay")
        message.discussion = { ...message.discussion, limitReached: true };
    }
    entry.discussionTurn = undefined;
  }

  private enqueueDiscussion(turn: DiscussionTurn): void {
    if (!this.isWritable()) return;
    const input = makeUserMessage("", "queued", {
      id: turn.id,
      queuedFor: turn.agentId,
      queuedEnvelope: { inputId: turn.id, text: turn.text, roomDiscussion: true },
      roomAutomatic: true,
    });
    this.automaticInputs.set(turn.id, { input, turn });
    // Let the current terminal event unwind; a target still awaiting a receipt drains normally.
    queueMicrotask(() => {
      if (this.automaticInputs.has(turn.id)) this.dequeueNext(turn.agentId);
    });
  }

  cancelDiscussion({
    cancelDrafts = true,
    stopActive = true,
    skipAgentId,
  }: {
    cancelDrafts?: boolean;
    stopActive?: boolean;
    skipAgentId?: string;
  } = {}): void {
    const drafts =
      cancelDrafts && this.discussion.inDraftRound
        ? this.inputs().filter(
            (input) =>
              input.status === "queued" &&
              input.roomParent &&
              this.discussion.isPendingTurn(input.queuedFor!, input.id),
          )
        : [];
    this.discussion.cancel();
    this.automaticInputs.clear();
    for (const draft of drafts) this.completeDispatch(draft, "error", "Peer discussion cancelled");
    if (stopActive) {
      for (const entry of this.workspace.agents.values()) {
        if (entry.discussionTurn && entry.info.id !== skipAgentId) this.port.stopRoomTurn(entry);
      }
    }
  }

  clearSteeringContext(entry: AgentEntry): void {
    this.steeringContext.delete(entry);
  }

  private holdsRoomTurn(entry: AgentEntry): boolean {
    return !!entry.discussionTurn || this.discussion.isPendingTurn(entry.info.id, entry.input?.id);
  }

  private promptWithRoomContext(entry: AgentEntry, envelope: PromptEnvelope, input?: Message) {
    const turn = input?.roomAutomatic ? this.automaticInputs.get(input.id)?.turn : undefined;
    if (
      !input ||
      this.workspace.agents.size < 2 ||
      (!turn && !input.roomSequence && !input.roomParent) ||
      envelope.reportId ||
      envelope.text.trimStart().startsWith("/")
    )
      return { envelope };
    const through = turn?.through ?? input.roomThrough ?? this.roomClock;
    const block = roomUpdates(
      this.workspace.messages,
      this.workspace.agents,
      entry.info.id,
      entry.roomCursor ?? 0,
      through,
      turn?.covered,
    );
    return {
      envelope: block ? { ...envelope, text: `${block}\n\n${envelope.text}` } : envelope,
      through,
    };
  }

  private advanceRoomCursor(entry: AgentEntry, through?: number): void {
    if (through !== undefined && through > (entry.roomCursor ?? 0)) entry.roomCursor = through;
  }

  private rememberSteeringContext(entry: AgentEntry, inputId: string, through?: number): void {
    if (through === undefined) return;
    let pending = this.steeringContext.get(entry);
    if (!pending) this.steeringContext.set(entry, (pending = new Map<string, number>()));
    pending.set(inputId, through);
  }

  private inputs(): Message[] {
    if (!this.roomClock && !this.hasAutomaticInputs) return this.workspace.messages;
    const inputs: Message[] = [];
    for (const message of this.workspace.messages) {
      if (message.roomInputs) inputs.push(...message.roomInputs);
      else if (message.kind === "user") inputs.push(message);
    }
    // Automatic work has no transcript row and always follows pending manual input.
    for (const { input } of this.automaticInputs.values()) inputs.push(input);
    return inputs;
  }

  private refreshRoomDelivery(parent: Message): void {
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

  private touchInput(input: Message): Message | undefined {
    if (input.roomAutomatic) return;
    const message = input.roomParent ? this.workspace.findMessage(input.roomParent) : input;
    if (message) {
      if (message.roomInputs) this.refreshRoomDelivery(message);
      this.workspace.touch([message.id]);
    }
    return message;
  }

  private publishInput(input: Message): void {
    const message = this.touchInput(input);
    if (message) this.port.updateInput(message);
  }

  private manualAdmission(agent: AgentEntry, pair: boolean) {
    if (!agent.lastEnvelope && !this.resumeAcp.has(agent)) this.dropRetry(agent);
    const retried = agent.retryPending && !agent.session.isRunning && this.retryLast(agent.info.id);
    const admission = this.port.prepareManualInput(agent.info.id, pair);
    const paired = admission?.panelContext;
    const busy =
      retried ||
      this.dispatchHeld(agent) ||
      this.held(agent) ||
      this.hasQueuedFor(agent.info.id, !!paired);
    return { admission, busy };
  }

  steerTurnId(entry: AgentEntry): string | null {
    return !this.workspace.leadOutage &&
      !this.holdsRoomTurn(entry) &&
      !this.held(entry) &&
      entry.session.isRunning
      ? (entry.session.steerTurnId ?? null)
      : null;
  }

  promoteQueuedToCurrentTurn(messageId: string, expectedTurnId: string): boolean {
    const msg = this.workspace.findMessage(messageId);
    const agent = msg?.queuedFor && this.workspace.agents.get(msg.queuedFor);
    if (
      !msg ||
      !agent ||
      !expectedTurnId ||
      !this.isWritable() ||
      !canPromoteQueued(msg) ||
      this.steerTurnId(agent) !== expectedTurnId
    )
      return false;
    const direct = !!agent.session.steer;
    if (!direct && !agent.session.setBoundarySteerSource) return false;

    msg.steering = true;
    this.promotedTurns.set(msg, expectedTurnId);
    try {
      // Codex writes immediately; after a Hub crash it cannot prove non-delivery.
      // Pi persists this same fence later, inside the actual boundary write.
      if (direct) this.persistWriteClaim(msg);
    } catch (error) {
      msg.status = "queued";
      delete msg.steering;
      this.promotedTurns.delete(msg);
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
      !this.holdsRoomTurn(agent) &&
      !this.held(agent) &&
      !this.inputs().some(queuedFor(agent.info.id, false))
    );
  }

  private nextBoundarySteer(
    agentId: string,
    session: HostSessionHandle,
  ): BoundarySteer | undefined {
    const entry = this.workspace.agents.get(agentId);
    const available = () =>
      entry &&
      this.workspace.agents.get(agentId)?.session === session &&
      this.canDequeue() &&
      !this.workspace.leadOutage &&
      !this.holdsRoomTurn(entry) &&
      !this.held(entry) &&
      !this.opening(entry) &&
      !this.recoveryProbes.has(entry);
    if (!entry || !available()) return;
    const pending = queuedFor(agentId);
    const turnId = session.steerTurnId;
    const promoted = (msg: Message) => !!turnId && this.promotedTurns.get(msg) === turnId;
    // Only explicit promotion may jump the FIFO head; project inputs keep their old priority.
    const inputs = this.inputs();
    const msg = inputs.find((m) => pending(m) && promoted(m)) ?? inputs.find(pending);
    const envelope = msg?.queuedEnvelope;
    if (
      !msg ||
      (!msg.from && !promoted(msg)) ||
      !envelope ||
      msg.roomParent ||
      msg.roomAutomatic ||
      envelope.reportId ||
      envelope.panelContext !== undefined ||
      envelope.text.trimStart().startsWith("/")
    )
      return;
    const context = this.promptWithRoomContext(entry, envelope, msg);
    let claimed = false;
    let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
    return {
      envelope: { ...context.envelope, trigger: inputTrigger(msg) },
      claim: () => {
        if (
          !available() ||
          (!msg.from && (!promoted(msg) || session.steerTurnId !== turnId)) ||
          msg.status !== "queued" ||
          msg.queuedFor !== agentId ||
          !this.workspace.messages.includes(msg)
        )
          return false;
        try {
          claimed = true;
          this.persistWriteClaim(msg);
        } catch (error) {
          claimed = false;
          msg.status = "queued";
          throw error;
        }
        this.rememberSteeringContext(entry, msg.id, context.through);
        this.port.updateInput(msg);
        if (!msg.steering) deliveryTimer = this.revealPendingDelivery(msg, available);
        return true;
      },
      finish: (outcome) => {
        clearTimeout(deliveryTimer);
        // A denied/expired boundary can precede the write claim (e.g. attachment read failed).
        if (
          !(claimed && msg.status === "dispatching") &&
          !(outcome === "rejected" && msg.status === "queued" && promoted(msg))
        )
          return;
        claimed = false;
        if (outcome === "rejected") this.requeueUnsent(msg);
        else if (outcome === "read") this.steered(agentId, msg.id);
        else this.completeDispatch(msg, outcome === "handled" ? "done" : outcome);
        this.steeringContext.get(entry)?.delete(msg.id);
      },
    };
  }

  // The native RPC admits the input. Read, unread, and lost delivery are later receipts.
  private async steer(agent: AgentEntry, msg: Message, expectedTurnId?: string): Promise<void> {
    const context = this.promptWithRoomContext(agent, msg.queuedEnvelope!, msg);
    this.rememberSteeringContext(agent, msg.id, context.through);
    let taken: boolean;
    try {
      taken = await agent.session.steer!(
        context.envelope.text,
        msg.id,
        inputTrigger(msg),
        expectedTurnId,
      );
    } catch {
      if (msg.steering && this.promotedTurns.get(msg) === expectedTurnId)
        this.completeDispatch(msg, "outcome_unknown");
      return;
    }
    // An earlier request may settle after the same row was returned and promoted again.
    if (taken || !msg.steering || this.promotedTurns.get(msg) !== expectedTurnId) return;
    this.requeueUnsent(msg);
    this.dequeueNext(agent.info.id);
  }

  // The model read a steered message: what follows answers it, as a reply
  // of its own under it.
  private steered(agentId: string, inputId: string): void {
    const entry = this.workspace.agents.get(agentId);
    const msg = this.workspace.messages.find((m) => m.id === inputId);
    if (
      !entry ||
      !msg ||
      msg.queuedFor !== agentId ||
      (!msg.steering && msg.status !== "dispatching")
    )
      return;
    const pending = this.steeringContext.get(entry);
    this.advanceRoomCursor(entry, pending?.get(inputId));
    pending?.delete(inputId);
    this.completeDispatch(msg, "done");
    this.port.replaceSteeredReply(entry, msg);
  }

  // Steered messages a turn ended without reading: the queue's again, and
  // it runs them next, except Lead messages for a session that no longer reports.
  private unread(ids: string[]): void {
    const back = this.workspace.messages.filter((m) => m.steering && ids.includes(m.id));
    for (const m of back) {
      const entry = this.workspace.agents.get(m.queuedFor ?? "");
      if (entry) this.steeringContext.get(entry)?.delete(m.id);
      if (isLeadInput(m.from) && this.workspace.projectLink?.unreported) {
        this.workspace.messages.splice(this.workspace.messages.indexOf(m), 1);
        this.cb?.onMessageRemoved?.(this.workspace.id, m.id);
      } else {
        this.requeueUnsent(m);
      }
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
    id?: string,
  ): "sent" | "queued" | "steered" {
    this.assertWritable();
    const agent = this.workspace.resolveAgent();
    if (!agent) throw new Error(`"${this.workspace.name}" has no agent to take the message`);
    const paused = this.held(agent);
    const waiting = this.inputs().some(queuedFor(agent.info.id, false));
    const queued = !!this.workspace.leadOutage || this.dispatchHeld(agent) || paused || waiting;
    const steering = !this.workspace.leadOutage && queued && this.steerable(agent);
    const msg = makeUserMessage(text, queued ? "queued" : "starting", {
      id,
      from,
      queuedFor: agent.info.id,
      ...(steering && { steering: true }),
    });
    this.enqueue(msg, { inputId: msg.id, text: prompt });
    if (!queued) {
      void this.dispatchPrompt(agent, msg.queuedEnvelope!, msg);
      return "sent";
    }
    if (!steering) return "queued";
    void this.steer(agent, msg);
    return "steered";
  }

  // Choose the surface once so a fresh transcript and a live reader see the same status.
  private revealPendingDelivery(input: Message, isCurrent: () => boolean | undefined) {
    return setTimeout(() => {
      if (!isCurrent() || (input.status !== "starting" && input.status !== "dispatching")) return;
      input.pendingDelivery = input.status === "starting" ? "starting" : "sending";
      this.publishInput(input);
    }, 350);
  }

  // `banner` opens the reply of a turn no message of the user's started.
  private async dispatchPrompt(
    agent: AgentEntry,
    prompt: PromptEnvelope | string,
    input?: Message,
    banner?: StreamEvent,
    trigger: InputTrigger = inputTrigger(input),
  ): Promise<void> {
    const base = typeof prompt === "string" ? { inputId: genId("input"), text: prompt } : prompt;
    const { envelope, through } = this.promptWithRoomContext(agent, base, input);
    const outage = envelope.recovery ? this.workspace.leadOutage : undefined;
    // Retrying an accepted draft has no second delivery row, but still replies to the room input.
    const replyTo = input
      ? input.roomAutomatic
        ? undefined
        : (input.roomParent ?? input.id)
      : trigger === "retry"
        ? agent.input?.transcriptId
        : undefined;
    const opening = {
      envelope,
      input,
      writeClaimed: false,
      replied: false,
      roomThrough: through,
      replyTo,
    };
    this.scheduledTurns.begin(agent, input);
    this.openings.set(agent, opening);
    agent.discussionTurn = input?.roomAutomatic
      ? this.automaticInputs.get(input.id)?.turn
      : undefined;
    agent.lastEnvelope =
      envelope.reportId || input?.roomAutomatic || input?.triggerId ? undefined : envelope;
    if (input) {
      input.queuedEnvelope ??= base;
      if (!input.from && !input.roomAutomatic) agent.pendingTurnFailures = undefined;
      const transcriptId = input.roomParent ?? agent.discussionTurn?.parentId;
      agent.input = {
        id: input.id,
        replies: [],
        ...(transcriptId && { transcriptId }),
        ...(envelope.recovery && { recovery: true }),
      };
      if (input.from) agent.delivered = agent.input;
    }
    const backend = this.port.beginTurn(agent, envelope);

    let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
    const isOpeningReply = () => this.opening(agent) === opening && !opening.replied;
    try {
      if (input?.status === "queued") {
        input.status = "starting";
        this.publishInput(input);
      }
      if (input?.status === "starting" && !input.roomAutomatic)
        deliveryTimer = this.revealPendingDelivery(input, isOpeningReply);
      if (banner) {
        this.port.openReply(agent);
        agent.handler(banner);
      }
      const receipt = await agent.session.send(
        backend === "pi" || backend === "codex" ? { ...envelope, trigger } : envelope.text,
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
            this.persistWriteClaim(input, attempt);
            opening.writeClaimed = true;
            if (!input) return;
            if (envelope.reportId)
              this.cb?.onReportDeliveryState?.(envelope.reportId, "dispatching");
            this.publishInput(input);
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
          input.queuedFor = heir?.info.id;
          this.requeueUnsent(input);
          if (heir) this.dequeueNext(heir.info.id);
        }
        return;
      }
      if (receipt?.disposition === "rejected") {
        if (
          receipt.retryable &&
          input &&
          !input.roomAutomatic &&
          !input.triggerId &&
          !(envelope.reportId && envelope.reportId === this.workspace.leadOutage?.batch?.id)
        ) {
          this.requeueUnsent(input);
          this.openings.delete(agent);
          this.settleIdleReply(agent);
          setTimeout(() => this.dequeueNext(agent.info.id), 100);
        } else {
          this.failDispatch(agent, input, "error", receipt.error ?? "Prompt rejected");
        }
      } else if (receipt?.disposition !== "started") {
        const handled = receipt?.disposition === "handled";
        this.acceptDispatch(agent, envelope.inputId, !handled);
        if (handled) {
          this.activeReports.delete(agent);
          this.finishRoomTurn(agent);
        }
        if (backend === "codex" && !agent.session.isRunning) this.settleActiveReport(agent);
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
      if (!isOpeningReply()) clearTimeout(deliveryTimer);
    }
  }

  // Restart recovery treats a durable claim as non-replayable without contrary
  // evidence. Only idle sends supply native attempt evidence for a report probe.
  private persistWriteClaim(input?: Message, attempt?: DispatchAttempt): void {
    if (input) {
      if (attempt) input.dispatchAttempt = attempt;
      input.status = "dispatching";
      this.touchInput(input);
    }
    if (!input?.roomAutomatic) this.cb?.onSaveNow?.();
  }

  // Persist proof of non-delivery before publishing the renewed queue affordance
  // or mirroring the report journal. Keep the row in its original FIFO position.
  private requeueUnsent(msg: Message): void {
    const entry = msg.queuedFor && this.workspace.agents.get(msg.queuedFor);
    if (entry) this.steeringContext.get(entry)?.delete(msg.id);
    msg.status = "queued";
    this.promotedTurns.delete(msg);
    delete msg.steering;
    delete msg.pendingDelivery;
    delete msg.dispatchAttempt;
    const visible = this.touchInput(msg);
    this.cb?.onSaveNow?.();
    if (msg.queuedEnvelope?.reportId)
      this.cb?.onReportDeliveryState?.(msg.queuedEnvelope.reportId, "enqueued");
    if (visible) this.port.updateInput(visible);
  }

  private enqueueManualInput(
    msg: Message,
    envelope: PromptEnvelope,
    admission?: ManualInputAdmission,
  ): void {
    const paired = admission?.panelContext;
    this.enqueue(
      msg,
      paired
        ? {
            ...envelope,
            panelContext: paired.text,
            reportId: paired.reportId,
            recovery: paired.recovery,
          }
        : envelope,
      admission,
    );
  }

  private enqueue(msg: Message, envelope?: PromptEnvelope, admission?: ManualInputAdmission): void {
    this.assertWritable();
    msg.queuedEnvelope = envelope;
    const panelMessage: Message | undefined =
      envelope?.panelContext === undefined
        ? undefined
        : makeUserMessage(envelope.panelContext, "done", {
            id: pairedPanelMessageId(msg.id),
            timestamp: msg.timestamp,
            from: { workspaceId: this.workspace.id, name: "Outage report", role: "panel" },
          });
    const messages = panelMessage ? [panelMessage, msg] : [msg];
    this.workspace.messages.push(...messages);
    this.workspace.touch(messages.map((message) => message.id));
    admission?.stage();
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
    if (msg.timestamp > this.workspace.lastActivityAt)
      this.workspace.lastActivityAt = msg.timestamp;
    if (panelMessage && envelope?.reportId)
      this.cb?.onReportDeliveryState?.(envelope.reportId, "enqueued");
    for (const message of messages) this.cb?.onNewMessage(this.workspace.id, message);
  }

  private setTerminalInput(msg: Message, status: DispatchResult): { quote: null } | undefined {
    const entry = msg.queuedFor && this.workspace.agents.get(msg.queuedFor);
    if (entry) this.steeringContext.get(entry)?.delete(msg.id);
    const quote = msg.quote ? { quote: null } : undefined;
    msg.status = status;
    delete msg.pendingDelivery;
    delete msg.queuedEnvelope;
    delete msg.queuedFor;
    delete msg.quote;
    this.promotedTurns.delete(msg);
    delete msg.steering;
    return quote;
  }

  private completeDispatch(
    msg: Message,
    status: DispatchResult,
    errorMessage?: string,
    beforeBroadcast?: () => void,
  ): void {
    const reportId = msg.dispatchAttempt?.reportId ?? msg.queuedEnvelope?.reportId;
    const parent = msg.roomParent ? this.workspace.findMessage(msg.roomParent) : undefined;
    const hadParentQuote = !!parent?.quote;
    const quote = this.setTerminalInput(msg, status);
    if (msg.roomAutomatic) {
      this.automaticInputs.delete(msg.id);
      beforeBroadcast?.();
      return;
    }
    const visible = this.touchInput(msg);
    this.cb?.onSaveNow?.();
    if (msg.triggerId && this.cb?.schedules)
      mirrorScheduleRow(this.cb.schedules, this.workspace.id, msg);
    if (reportId)
      this.cb?.onReportDeliveryState?.(
        reportId,
        status === "done" ? "sent_to_pi" : status,
        status === "done" ? { acceptedByPiAt: Date.now() } : { errorMessage },
      );
    beforeBroadcast?.();
    if (visible)
      this.port.updateInput(
        visible,
        visible.status,
        visible.content,
        visible.events,
        quote ?? (hadParentQuote && !visible.quote ? { quote: null } : undefined),
      );
    if (status === "outcome_unknown") {
      this.workspace.postSystemMessage(
        `⚠ Delivery outcome unknown for message ${visible?.id ?? msg.id}. Verify it before retrying; it will not be resent automatically.`,
      );
      this.cb?.onSaveNow?.();
    }
  }

  private acceptDispatch(entry: AgentEntry, inputId?: string, started = false): void {
    const opening = this.opening(entry);
    if (!opening || inputId !== opening.envelope.inputId) return;
    this.advanceRoomCursor(entry, opening.roomThrough);
    if (opening.input?.roomAutomatic && opening.roomThrough !== undefined) this.cb?.onSaveNow?.();
    const openReply = () => {
      if (started && entry.session.isRunning && !opening.replied) this.port.openReply(entry);
    };
    if (opening.input) {
      if (opening.envelope.reportId) this.activeReports.set(entry, opening.envelope.reportId);
      else this.activeReports.delete(entry);
      // Commit the receipt first, then announce the replacement before clearing the pending row.
      this.completeDispatch(opening.input, "done", undefined, openReply);
      this.scheduledTurns.observe(this.cb?.schedules, this.workspace.id, entry, false);
    } else {
      openReply();
    }
    this.openings.delete(entry);
    setTimeout(() => this.dequeueNext(entry.info.id), 0);
  }

  private settleActiveReport(entry: AgentEntry): void {
    const reportId = this.activeReports.get(entry);
    if (!reportId) return;
    this.cb?.onReportDeliveryState?.(reportId, "settled", {
      settledAt: Date.now(),
    });
    this.activeReports.delete(entry);
  }

  private failDispatch(
    entry: AgentEntry,
    msg: Message | undefined,
    status: "error" | "outcome_unknown",
    reason: string,
  ): void {
    if (msg) {
      entry.lastEnvelope = undefined;
      this.completeDispatch(msg, status, reason);
    }
    const replied = this.opening(entry)?.replied;
    this.openings.delete(entry);
    if (status === "error" && !this.port.isDisposed() && (!replied || entry.currentMsg))
      entry.handler({ kind: "error", content: `[send failed] ${reason}` });
    else if (!entry.currentMsg) this.settleIdleReply(entry);
    this.finishRoomTurn(entry);
    setTimeout(() => this.dequeueNext(entry.info.id), 0);
  }

  private settleIdleReply(entry: AgentEntry): void {
    if (!entry.session.isRunning) this.port.endTurn(entry, true);
  }

  cancelOpeningPrompt(entry: AgentEntry, reason: string): void {
    const opening = this.opening(entry);
    if (!opening) return;
    this.openings.delete(entry);
    entry.lastEnvelope = undefined;
    const input = opening.input;
    if (input?.status === "starting") this.completeDispatch(input, "error", reason);
    else if (input?.status === "dispatching") this.completeDispatch(input, "outcome_unknown");
  }

  findRecoveryInput(reportId: string): Message | undefined {
    return this.workspace.messages.find(
      (m) => (m.dispatchAttempt?.reportId ?? m.queuedEnvelope?.reportId) === reportId,
    );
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
    return !this.isWritable() || this.dispatchHeld(entry) || this.held(entry) ? "blocked" : "ready";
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
      from: { workspaceId: this.workspace.id, name: "Network recovery", role: "panel" },
    });
    this.enqueue(msg, envelope);
    void this.dispatchPrompt(entry, envelope, msg);
  }

  ensureReportQueued(
    id: string,
    agentId: string,
    envelope: PromptEnvelope,
    from: MessageOrigin,
    content: string,
  ): Message {
    const existing = this.workspace.findMessage(id);
    if (existing) {
      if (existing.status === "queued" && !existing.queuedFor) {
        existing.queuedFor = agentId;
        this.port.updateInput(existing);
        this.cb?.onSaveNow?.();
      }
      return existing;
    }
    const msg = makeUserMessage(content, "queued", { id, queuedFor: agentId, from });
    this.enqueue(msg, envelope);
    return msg;
  }

  settleStartingOnRestore(): void {
    for (const msg of this.inputs()) {
      // Recovery restore settles the batch and its unwritten input together.
      const batch = this.workspace.leadOutage?.batch;
      if (msg.status === "starting" && !(batch && msg.queuedEnvelope?.reportId === batch.id))
        this.completeDispatch(
          msg,
          msg.triggerId ? "outcome_unknown" : "error",
          "Server restarted before sending the message",
        );
    }
  }

  settlePlainDispatchingOnRestore(): void {
    for (const msg of this.inputs()) {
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
        const found = hasPersistedPiReport(attempt, this.workspace.normalizedCwd);
        this.completeDispatch(msg, found ? "done" : "outcome_unknown");
      });
      return;
    }
    if (
      !entry ||
      this.recoveryProbes.has(entry) ||
      this.opening(entry) ||
      msg.status !== "dispatching"
    )
      return;
    this.recoveryProbes.add(entry);
    const attempt = msg.dispatchAttempt;
    try {
      // Set the queue fence synchronously; run the probe outside the caller’s board commit.
      await Promise.resolve();
      const found =
        probe &&
        attempt &&
        this.isWritable() &&
        hasPersistedPiReport(attempt, this.workspace.normalizedCwd);
      if (!this.workspace.agents.has(entry.info.id)) {
        await this.recoverDispatchingReport(msg, commit, probe);
      } else {
        await commit(() => {
          if (msg.status === "dispatching")
            this.completeDispatch(msg, found && this.isWritable() ? "done" : "outcome_unknown");
        });
      }
    } finally {
      this.recoveryProbes.delete(entry);
    }
  }

  hasQueuedFor(agentId: string, skipInboxReports = false): boolean {
    const pending = queuedFor(agentId);
    return this.inputs().some((msg) => pending(msg) && (!skipInboxReports || !isInboxReport(msg)));
  }

  dispatchHeld(agent: AgentEntry): boolean {
    return (
      agent.session.isRunning ||
      !!this.opening(agent) ||
      this.recoveryProbes.has(agent) ||
      !!agent.session.dispatchBlocked
    );
  }

  seal(): void {
    this.cancelDiscussion({ stopActive: false });
    for (const msg of this.inputs()) {
      if (msg.status === "queued" || msg.status === "starting")
        this.completeDispatch(msg, "error", "Project sealed");
      else if (msg.status === "dispatching") this.completeDispatch(msg, "outcome_unknown");
    }
    for (const entry of this.workspace.agents.values()) {
      this.openings.delete(entry);
      this.dropRetry(entry);
    }
  }

  // A turn ended. A retry that fell due while it ran goes now, through the
  // process already up: the start slots space new ones (the server's timer).
  private afterTurn(agentId: string): void {
    const entry = this.workspace.agents.get(agentId);
    if (entry?.retryPending && Date.now() >= (entry.pausedUntil ?? 0) && this.retryLast(agentId)) {
      return;
    }
    this.dequeueNext(agentId);
  }

  dropQueuedLeadFor(agentId: string): void {
    if (this.workspace.projectLink?.role !== "worker") return;
    const queued = this.workspace.messages.filter(
      (m) => m.status === "queued" && m.queuedFor === agentId && isLeadInput(m.from),
    );
    for (const m of queued) {
      if (this.cancelQueued(m.id, true)) {
        this.cb?.onMessageRemoved?.(this.workspace.id, m.id);
      }
    }
  }

  // Runs whenever an agent becomes idle: promote the oldest queued message
  // for that agent and dispatch its stored prompt.
  dequeueNext(agentId: string): void {
    const entry = this.workspace.agents.get(agentId);
    if (!this.canDequeue() || !entry || this.dispatchHeld(entry) || this.held(entry)) return;
    const pending = queuedFor(agentId, false);
    const paired = this.inputs().find(
      (m) => pending(m) && m.queuedEnvelope?.panelContext !== undefined,
    );
    if (
      this.workspace.leadOutage &&
      !(paired && this.workspace.leadOutage.batch?.id === paired.queuedEnvelope?.reportId)
    )
      return;
    while (true) {
      const msg = paired ?? this.inputs().find(pending);
      if (!msg) break;
      if (!isLeadInput(msg.from) || !this.workspace.projectLink?.unreported) {
        void this.dispatchPrompt(
          entry,
          msg.queuedEnvelope ?? { inputId: msg.id, text: msg.content },
          msg,
        );
        return;
      }
      if (!this.cancelQueued(msg.id)) break;
      this.cb?.onMessageRemoved?.(this.workspace.id, msg.id);
    }
    // After the queue, as the CLI orders its own wake-ups.
    const wake = entry.session.wakeDue ? entry.session.takeWake?.() : null;
    if (wake) {
      void this.dispatchPrompt(
        entry,
        wake.prompt,
        undefined,
        {
          kind: "notice",
          level: "wakeup",
          content:
            "Scheduled wake-up fired — sent by the panel: the CLI process that held it is gone.",
        },
        "auto",
      );
      return;
    }
    try {
      this.dispatchScheduled(entry);
    } catch (error) {
      // A failed durable claim must not take down other workspaces or send the input.
      console.error(`[schedule] Could not hand off in ${this.workspace.id}`, error);
    }
  }

  private dispatchScheduled(entry: AgentEntry): void {
    const agentId = entry.info.id;
    const store = this.cb?.schedules;
    const ws = this.workspace;
    if (
      !store ||
      ws.isArchived ||
      !ws.messagesLoaded ||
      entry.currentMsg ||
      (entry.runState ?? entry.session.runState ?? "idle") !== "idle" ||
      this.hasQueuedFor(agentId)
    )
      return;
    const due = store.claim(ws.id, agentId, ws.resolveAgent()?.info.id);
    if (!due) return;
    if (entry.session instanceof ReadOnlyLegacySession) {
      store.markCancelled(ws.id, due.triggerId);
      return;
    }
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
      this.enqueue(row, envelope);
    } catch (error) {
      store.markCancelled(ws.id, due.triggerId);
      throw error;
    }
    void this.dispatchPrompt(entry, envelope, row, undefined, "auto");
  }

  // Hold an agent's queue until `until`; with `retry`, a rate-limit backoff
  // that only retryLast ends.
  pauseAgent(agentId: string, until: number, retry = false): void {
    const entry = this.workspace.agents.get(agentId);
    if (!entry) return;
    entry.pausedUntil = until;
    entry.retryPending = retry;
    if (retry) this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry), true);
  }

  // A spacing pause is over: lift it and move the queue. Its timer can fire
  // a millisecond before Date.now() reaches the end of the pause.
  endPause(agentId: string): void {
    const entry = this.workspace.agents.get(agentId);
    if (!entry || entry.retryPending) return;
    entry.pausedUntil = undefined;
    this.dequeueNext(agentId);
  }

  held(entry: AgentEntry): boolean {
    return !!entry.retryPending || (!!entry.pausedUntil && Date.now() < entry.pausedUntil);
  }

  isolateAcp(entry: AgentEntry, interruption: AcpInterruption, progress: boolean) {
    const { id } = entry.info;
    const repeated = !!entry.input && this.resumedInputs.has(entry.input);
    const retry = !!(
      interruption.retry &&
      !entry.discussionTurn &&
      entry.input &&
      !repeated &&
      !entry.input.stopped &&
      !entry.input.finished &&
      !entry.input.recovery &&
      !this.workspace.leadOutage &&
      !this.workspace.isArchived &&
      this.isWritable()
    );
    if (retry) {
      // Use the accepted turn, not rate-limit state (which excludes scheduled prompts).
      // Report delivery has its own exactly-once receipt; continue rather than replay its marker.
      this.resumeAcp.set(entry, {
        replay: !progress && !interruption.retry?.reportId ? interruption.retry : undefined,
      });
      entry.retryPending = true;
      this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry), true);
    }
    const active = () =>
      this.workspace.agents.get(id) === entry && !this.workspace.isArchived && this.isWritable();
    void interruption.isolated.then(
      () => {
        if (active()) this.afterTurn(id);
      },
      () => {
        // Retain the dispatch fence even if Stop cancels the retry.
        this.dropRetry(entry);
        if (active()) {
          this.workspace.postSystemMessage(
            `⚠ **${entry.info.name}**: ACP process shutdown could not be confirmed. The queue is held; no prompt was sent.`,
          );
          this.cb?.onSaveNow?.();
        }
      },
    );
    return { retry, repeated };
  }

  dropRetry(entry: AgentEntry): void {
    if (this.resumeAcp.delete(entry)) this.finishRoomTurn(entry);
    if (!entry.retryPending) return;
    entry.retryPending = false;
    entry.pausedUntil = undefined;
    this.cb?.onAgentUpdated?.(this.workspace.id, this.workspace.agentInfo(entry));
  }

  // Rate-limit recovery, if a retry is still pending (a stop or an archive
  // drops it): re-dispatch the last prompt, or tell the agent to carry on
  // when the turn cut was one the CLI started. A turn running now keeps it
  // pending; it goes when that turn ends.
  retryLast(agentId: string): boolean {
    const entry = this.workspace.agents.get(agentId);
    if (!this.canDequeue() || !entry?.retryPending || this.dispatchHeld(entry)) return false;
    const acp = this.resumeAcp.get(entry);
    const resuming = acp && !this.workspace.leadOutage && !entry.input?.stopped;
    // The existing accepted input (including its room draft slot) owns the retry.
    if (resuming) this.resumeAcp.delete(entry);
    this.dropRetry(entry);
    if (acp) {
      if (!resuming) return false;
      if (entry.input) this.resumedInputs.add(entry.input);
      const { replay } = acp;
      this.workspace.postSystemMessage(
        `↻ **${entry.info.name}**: ACP interrupted the turn. ${replay ? "Retrying the original input once" : "Resuming once without repeating completed actions"} on a fresh process.`,
      );
      void this.dispatchPrompt(
        entry,
        replay ??
          "[From the panel] ACP interrupted your turn. Continue where you left off. Do not repeat completed actions.",
        undefined,
        undefined,
        "retry",
      );
      return true;
    }
    if (entry.lastEnvelope) {
      void this.dispatchPrompt(entry, entry.lastEnvelope, undefined, undefined, "retry");
      return true;
    }
    // A message waiting for the agent resumes it as well as a carry-on.
    if (this.hasQueuedFor(agentId)) return false;
    this.workspace.postSystemMessage(
      `↻ **${entry.info.name}** was told to carry on where the usage limit cut it off.`,
    );
    void this.dispatchPrompt(
      entry,
      "[From the panel] A usage limit cut your turn off. Carry on where you left off.",
      undefined,
      undefined,
      "retry",
    );
    // Cut off again, it is told to carry on again, not as a prompt of ours.
    entry.lastEnvelope = undefined;
    return true;
  }

  // Remove a still-queued message. Returns false if it no longer exists or
  // already started running.
  // A steered one is the running turn's already: only a stop that ends the
  // turn with it (`evenSteered`) takes it back.
  cancelQueued(messageId: string, evenSteered = false): boolean {
    const idx = this.workspace.messages.findIndex(
      (m) => m.id === messageId && m.status === "queued" && (evenSteered || !m.steering),
    );
    if (idx < 0) return false;
    const parent = this.workspace.messages[idx];
    if (parent.roomInputs) {
      const queued = parent.roomInputs.filter((input) => input.status === "queued");
      for (const input of queued) this.discussion.settled(input.queuedFor!, input.id);
      if (queued.length < parent.roomInputs.length) {
        for (const input of queued) this.setTerminalInput(input, "error");
        const hadQuote = !!parent.quote;
        this.refreshRoomDelivery(parent);
        this.port.updateInput(
          parent,
          parent.status,
          parent.content,
          parent.events,
          hadQuote && !parent.quote ? { quote: null } : undefined,
        );
        return true;
      }
    } else if (parent.roomSequence) {
      this.discussion.settled(parent.queuedFor!, parent.id);
    }
    const [removed] = this.workspace.messages.splice(idx, 1);
    this.promotedTurns.delete(removed);
    if (removed.queuedEnvelope?.panelContext !== undefined) {
      const panelId = pairedPanelMessageId(removed.id);
      const panelIndex = this.workspace.messages.findIndex((msg) => msg.id === panelId);
      if (panelIndex >= 0) this.workspace.messages.splice(panelIndex, 1);
      this.cb?.onMessageRemoved?.(this.workspace.id, panelId);
    }
    const reportId = removed.queuedEnvelope?.reportId ?? removed.dispatchAttempt?.reportId;
    if (reportId) {
      this.cb?.onSaveNow?.();
      this.cb?.onReportDeliveryState?.(reportId, "error", {
        errorMessage: "Cancelled by user",
      });
    }
    return true;
  }

  restoreQueue(agentIds: ReadonlySet<string>): void {
    // An orphaned queued report is still owned by the Lead workspace.
    this.workspace.messages = this.workspace.messages.filter((m) => {
      if (m.roomInputs) {
        const slots = m.roomInputs.filter(
          (input) => input.status !== "queued" || agentIds.has(input.queuedFor ?? ""),
        );
        if (slots.length !== m.roomInputs.length) {
          m.roomInputs = slots;
          this.refreshRoomDelivery(m);
          this.workspace.touch([m.id]);
        }
        return true;
      }
      if (m.status !== "queued" || !m.queuedFor || agentIds.has(m.queuedFor)) return true;
      if (!m.queuedEnvelope?.reportId) return false;
      delete m.queuedFor;
      this.workspace.touch([m.id]);
      return true;
    });
  }
}
