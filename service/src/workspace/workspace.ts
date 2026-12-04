import * as fs from "node:fs";
import * as path from "node:path";
import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import { applyExtensionUi } from "../../../shared/extension-ui";
import {
  isAllMention,
  parseRoomTargets,
  type DiscussionLabel,
  type DiscussionRounds,
} from "../../../shared/room-targets";
import { isChineseLanguage } from "../i18n";
import { validatePiAttachments } from "../session/pi-storage";
import {
  SessionConfig,
  StreamEvent,
  SessionState,
  CommandInfo,
  ContextUsage,
  RunState,
  BackgroundTask,
  ThinkingStats,
  MessageStatus,
  PromptEnvelope,
  DispatchAttempt,
  ExtensionUiEvent,
  ExtensionUiSnapshot,
  UiDialogRequest,
  UiDialogResponse,
  emptyUsage,
  definedFields,
} from "../session/types";
import type { ScheduledMessage } from "../../../shared/schedule";
import type { ScheduleStore } from "./schedule-store";
import type { GitInfo, PrInfo } from "../repo/git";
import { HostSessionHandle, HostRegistry } from "../session/host";
import {
  WorkspaceDispatcher,
  type OpeningPrompt,
  type AcpInterruption,
  canPromoteQueued,
  genId,
  isLeadInput,
  makeUserMessage,
} from "./dispatcher";
import {
  MODEL_OPTIONS,
  type ModelOption,
  backendForModel,
  defaultEffortForModel,
  effortLevelsForModel,
  supportsFastMode,
} from "../config/presets";

import {
  RETRY_PROGRESS_KINDS,
  clearRetry,
  clearLiveTiming,
  findMessageEvent,
  normalizeEvents,
  projectReplyEvent,
  projectSubagentEvent,
  projectToolResult,
  projectLiveProgress,
  conclusionOf,
  toolCallFor,
  withoutLiveTiming,
} from "./stream-projection";
import type { DiscussionTurn } from "./room-discussion";

export type { MessageStatus } from "../session/types";
export type MessageKind = "user" | "agent" | "system";

export interface MessageImage {
  name: string;
  url: string;
}

export interface ForwardRef {
  messageId: string;
  workspaceId?: string;
  fromAgent: string;
  fromAvatar: string;
  preview: string;
}

export interface MessageQuote {
  messageId: string;
  agentId: string | null;
  content: string;
  workspaceId?: string;
  from?: MessageOrigin;
}

export interface QuoteSource {
  sessionName: string;
  projectName?: string;
  cwd: string;
  agent?: Pick<AgentInfo, "name" | "avatar">;
}

export interface Message {
  id: string;
  // Present only on the input materialized when a one-off schedule starts a turn.
  triggerId?: string;
  kind: MessageKind;
  agentId: string | null;
  content: string;
  timestamp: number;
  status: MessageStatus;
  events?: StreamEvent[];
  turnId?: string;
  localCommand?: true;
  images?: MessageImage[];
  forwardRef?: ForwardRef;
  // The complete composer quote, unlike the truncated display forwardRef.
  // Kept so cancelling a queued input can restore the original draft.
  quote?: MessageQuote;
  // Sent by another session rather than typed by the user.
  from?: MessageOrigin;
  // Queued-message bookkeeping: which agent will run it and the fully built
  // prompt to dispatch (kept on the message so queues survive restarts).
  queuedFor?: string;
  queuedEnvelope?: PromptEnvelope;
  dispatchAttempt?: DispatchAttempt;
  // The delayed status already shown to readers; keep it stable through the write.
  pendingDelivery?: "starting" | "sending";
  // First agent reply opened for a pending input, independent of delivery receipt.
  replyTo?: string;
  // Reserved for a running turn. Only explicit non-delivery makes it cancellable again.
  steering?: boolean;
  // Wire only: row eligibility, to be combined with the target agent's steerTurnId.
  canPromote?: boolean;
  // Agent replies: reasoning effort the turn ran with, whether it ran in
  // fast mode, and the context occupancy reported when it finished.
  effort?: string;
  fast?: boolean;
  // Agent replies: the model the turn ran on (an agent's model can change).
  model?: string;
  context?: ContextUsage | null;
  // Thinking tokens and time of the turn, when the backend reports them.
  thinking?: ThinkingStats;
  // "summary" when the events carry only chips/counts (history pages); the
  // full events arrive via load_message_details.
  detail?: "summary";
  liveThinkingSince?: number;
  waitingSince?: number;
  discussion?: DiscussionLabel;
  // Durable group delivery slots, projected as one parent input on the wire.
  roomInputs?: Message[];
  roomParent?: string;
  roomAutomatic?: true;
  roomThrough?: number;
  roomSequence?: number;
  roomRecipients?: string[];
  roomAuthor?: string;
}

function makeForwardRef(
  messageId: string,
  author: { name: string; avatar: string },
  content: string,
): ForwardRef {
  return {
    messageId,
    fromAgent: author.name,
    fromAvatar: author.avatar,
    preview: content.slice(0, 120) + (content.length > 120 ? "..." : ""),
  };
}

// Metadata belongs on one prompt line; the quoted content is kept verbatim.
function quoteLabel(label: string): string {
  return label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
}

function quoteProvenance(workspaceId: string, source?: QuoteSource): string {
  if (!source) return `another session (${quoteLabel(workspaceId)})`;
  const project = source.projectName ? `project: ${quoteLabel(source.projectName)}, ` : "";
  return `another session ${JSON.stringify(quoteLabel(source.sessionName))} (${project}cwd: ${quoteLabel(source.cwd)})`;
}

export interface AgentInfo {
  id: string;
  name: string;
  model: string;
  avatar: string;
  color: string;
  isDefault: boolean;
  // Named account from config [accounts.*]; undefined = local login.
  account?: string;
}

// Wire form of an agent: info plus transient runtime state.
export interface AgentRuntimeInfo extends AgentInfo {
  // Both capability and identity: null unless this specific turn can accept manual steering.
  steerTurnId: string | null;
  canSwitchBackend: boolean;
  busy: boolean;
  networkWaiting: boolean;
  retryPending: boolean;
  state: RunState;
  activity: string | null;
  lastStreamAt?: number;
  retryLabel?: string;
  effort: string | null;
  // Backend default when known; does not change the configured override above.
  effectiveEffort?: string;
  // The levels /effort takes for its model.
  effortLevels: string[];
  fast: boolean;
  // Background work the agent is waiting on (see RunState "waiting").
  backgroundTasks: BackgroundTask[];
  // Context occupancy at its latest backend boundary. Undefined means there
  // is no occupancy to show (fresh, cleared, or an archived/unloaded history).
  context?: ContextUsage | null;
  // A scheduled wake-up it is sleeping until.
  wake: { at: number; reason: string } | null;
}

export interface AgentState extends AgentInfo {
  session: SessionState;
  // AgentEntry.delivered, and whether the agent got another message since.
  delivered?: TurnInput & { since?: boolean };
  pendingTurnFailures?: PendingTurnFailure[];
  // A rate-limit pause still to be retried, with the prompt the retry sends.
  pausedUntil?: number;
  lastEnvelope?: PromptEnvelope;
  roomCursor?: number;
}

// A workspace in a project: its lead agent's, or a worker session the lead
// started (see project/manager.ts).
export type ProjectRole = "lead" | "worker";

export interface ProjectLink {
  projectId: string;
  role: ProjectRole;
  // A worker kept to its own task: its panel tools reach nothing else of
  // the project.
  isolated?: boolean;
  // A worker that does not report to the lead (one the user made, or one
  // the user switched off): it reads the project, the lead neither hears
  // from it nor sends it work.
  unreported?: boolean;
}

// Who sent a message the user did not type: the project's lead, one of its
// worker sessions, another project's lead, or the panel about a worker (its
// workspace and name).
export interface MessageOrigin {
  workspaceId: string;
  name: string;
  role: "lead" | "worker" | "peer" | "panel";
  // The sender's project, for a peer.
  projectId?: string;
}

// How the panel names a message's sender (the client's label matches).
export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return "Lead";
  if (from.role === "panel") return `Panel · ${from.name}`;
  return from.role === "peer" ? `${from.name} · lead` : from.name;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  git: GitInfo | null;
  pr: PrInfo | null;
  agents: AgentRuntimeInfo[];
  messages: Message[];
  createdAt: number;
  lastMessageAt?: number;
  // Set while the workspace is archived (idle past the configured window or
  // archived by hand). Archived workspaces keep their history on disk only.
  archivedAt: number | null;
  projectLink?: ProjectLink;
  // A worker stopped on the user (project/manager.ts awaitsUser); the server
  // adds it to the list it sends.
  awaitsUser?: boolean;
  awaitsUserPrompt?: string;
  // Actionable results since any client last read the session.
  unread: number;
  lastResult?: "done" | "failed";
  queued?: boolean;
  schedules?: ScheduledMessage[];
}

export interface WorkspaceState {
  roomClock?: number;
  leadOutage?: import("../project/lead-recovery").LeadOutage;
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  normalizedCwd?: string;
  agents: AgentState[];
  // Absent when the workspace's history is not loaded in memory; the
  // persistence layer then keeps whatever is already on disk.
  messages?: Message[];
  createdAt: number;
  lastActivityAt?: number;
  archivedAt?: number | null;
  projectLink?: ProjectLink;
  attention?: { unread: number; lastResult?: WorkspaceInfo["lastResult"]; awaitsUser: boolean };
}

type CommandOutcome = string | null;

export interface AgentEntry {
  extensionUi?: ExtensionUiSnapshot;
  info: AgentInfo;
  session: HostSessionHandle;
  handler: (event: StreamEvent) => void;
  currentMsg: Message | null;
  readonly openingPrompt?: Readonly<OpeningPrompt>;
  roomCursor?: number;
  discussionTurn?: DiscussionTurn;
  networkWaiting?: boolean;
  // Last prompt dispatched to the session — the retry unit for rate limits.
  lastEnvelope?: PromptEnvelope;
  // While set (epoch ms), the queue holds and dequeueNext is a no-op.
  pausedUntil?: number;
  // The pause ends in a retry of lastEnvelope (a rate limit), not just in the
  // queue moving on (spaced starts); with no lastEnvelope, in a carry-on.
  retryPending?: boolean;
  // Transient "doing X right now" label from the session (see setActivity).
  activity?: string | null;
  runState?: RunState;
  lastStreamAt?: number;
  retryLabel?: string;
  // Context at the latest boundary; the cache flag distinguishes an
  // intentionally absent value from one that has not been resolved yet.
  lastContext?: ContextUsage | null;
  hasCachedContext?: boolean;
  contextRevision?: number;
  // The message the agent got last, and the last one from another session
  // (the same record while nothing came after it).
  input?: TurnInput;
  delivered?: TurnInput;
  pendingTurnFailures?: PendingTurnFailure[];
}

interface PendingTurnFailure {
  inputId: string;
  replyId: string;
}

// A message an agent got and the turns it drove: their replies (a wake-up's
// included, not a local command's), what cut the latest short, and whether
// its sender has heard what came of it.
export interface TurnInput {
  recovery?: true;
  id: string;
  transcriptId?: string;
  replies: string[];
  stopped?: "user" | "restart" | "lead";
  answered?: boolean;
  finished?: boolean;
  // Background work or a wake-up was still to come: a crash cuts it off.
  waiting?: boolean;
}

export interface ManualInputAdmission {
  panelContext?: {
    reportId: string;
    text: string;
    recovery: NonNullable<PromptEnvelope["recovery"]>;
  };
  stage(): void;
  rollback(): void;
  committed(): void;
}

export interface WorkspaceCallbacks {
  schedules?: ScheduleStore;
  onNewMessage: (wsId: string, msg: Message) => void;
  onStreamEvent: (
    wsId: string,
    msg: Message,
    event: StreamEvent,
    streamAt?: number,
    retryLabel?: string | null,
  ) => void;
  onAttention?: (wsId: string, unread: number, lastResult: WorkspaceInfo["lastResult"]) => void;
  onMessageDone: (
    wsId: string,
    msgId: string,
    status: MessageStatus,
    content: string,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "discussion">> & {
      queuedFor?: string | null;
      quote?: MessageQuote | null;
      steering?: boolean;
      canPromote?: boolean;
      pendingDelivery?: Message["pendingDelivery"];
    },
  ) => void;
  onLeadTerminal?: (
    workspace: Workspace,
    agentId: string,
    reply: Message,
    interrupted: boolean,
    liveTurn: boolean,
  ) => void;
  onLeadStop?: (workspace: Workspace, agentId?: string) => void;
  onAgentBusy?: (wsId: string, agentId: string, streamAt: number) => void;
  onAgentIdle?: (wsId: string, agentId: string) => void;
  onSaveNow?: () => void;
  prepareManualInput?: (
    workspace: Workspace,
    agentId: string,
    pair: boolean,
  ) => ManualInputAdmission | undefined;
  onReportDeliveryState?: (
    reportId: string,
    state: "enqueued" | "dispatching" | "sent_to_pi" | "outcome_unknown" | "error" | "settled",
    meta?: { errorMessage?: string; acceptedByPiAt?: number; settledAt?: number },
  ) => void;
  onExtensionUi?: (event: ExtensionUiEvent) => void;
  onUiDialogRequest?: (dialog: UiDialogRequest) => void;
  onUiDialogResolved?: (
    dialog: Pick<UiDialogRequest, "workspaceId" | "agentId" | "processGeneration" | "requestId">,
  ) => void;
  onCommandsUpdate?: (agentId: string, commands: CommandInfo[]) => void;
  onSessionCapabilities?: (wsId: string, agentId: string) => void;
  ensureLoaded?: (ws: Workspace) => boolean;
  canDispatch?: (ws: Workspace) => boolean;
  onDeployActivity?: () => void;
  trackCleanup?: (work: Promise<void>) => Promise<void>;
  canDequeue?: () => boolean;
  onRateLimit?: (
    wsId: string,
    agentId: string,
    info: { rateLimitType?: string; resetsAt?: number; turnFinal?: true },
  ) => void;
  onAgentActivity?: (wsId: string, agentId: string, activity: string | null) => void;
  onAgentState?: (wsId: string, agentId: string, state: RunState) => void;
  // Agent attributes changed: persistent ones (effort level...) or, when
  // `transient`, runtime-only ones (background tasks) that need no save.
  onAgentUpdated?: (wsId: string, agent: AgentRuntimeInfo, transient?: boolean) => void;
  // A message left the list (an empty reply a steered message replaced).
  onMessageRemoved?: (wsId: string, msgId: string) => void;
  // An SDK message the session did not know how to render; logged so a
  // missing rendering is diagnosable instead of silent.
  onUnhandled?: (wsId: string, agentId: string, msg: unknown) => void;
  modelOptions?(): ModelOption[];
  piConfig?: () => Partial<SessionConfig>;
  userLanguage?: () => string | undefined;
  onSessionReplaced?: (workspace: Workspace, session: HostSessionHandle) => void;
}

export class Workspace {
  leadOutage?: WorkspaceState["leadOutage"];
  id: string;
  name: string;
  project: string;
  hostId: string;
  cwd: string;
  normalizedCwd: string;
  private readonly pendingDialogs = new Map<string, UiDialogRequest>();
  agents = new Map<string, AgentEntry>();
  messages: Message[] = [];
  createdAt: number;
  // Timestamp of the newest message; maintained so it survives unloading.
  lastActivityAt: number;
  archivedAt: number | null = null;
  projectLink?: ProjectLink;
  unseen = 0;
  lastResult: WorkspaceInfo["lastResult"];
  // Last projected wait state, persisted so reconnecting does not re-mark it unread.
  projectedAwaitsUser = false;
  // False once the history has been unloaded (archived workspace). Every
  // path that touches `messages` must call ensureLoaded via the server first.
  messagesLoaded = true;
  // Filled by the server's background git scanner; getInfo must never run
  // git itself (a synchronous call here used to block the whole event loop).
  git: GitInfo | null = null;
  pr: PrInfo | null = null;

  private cb?: WorkspaceCallbacks;
  private readonly dispatcher: WorkspaceDispatcher;
  private hostRegistry: HostRegistry;
  private disposed = false;
  // Messages changed since the history was last saved; new and dropped
  // ones are found without it (HistoryDb.save).
  private changed = new Set<string>();

  constructor(
    id: string,
    name: string,
    project: string,
    hostId: string,
    cwd: string,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
    private readonly storage?: { dataDir: string; uploadsDir: string },
    normalizedCwd?: string,
  ) {
    this.id = id;
    this.name = name;
    this.project = project;
    this.hostId = hostId;
    this.cwd = cwd;
    this.normalizedCwd =
      normalizedCwd ?? (fs.existsSync(cwd) ? fs.realpathSync.native(cwd) : path.resolve(cwd));
    this.hostRegistry = hostRegistry;
    this.createdAt = Date.now();
    this.lastActivityAt = this.createdAt;
    this.cb = cb;
    this.dispatcher = new WorkspaceDispatcher(
      this,
      {
        isDisposed: () => this.disposed,
        canDispatch: () => cb?.canDispatch?.(this) !== false,
        prepareManualInput: (agentId, pair) => cb?.prepareManualInput?.(this, agentId, pair),
        updateInput: this.finished.bind(this),
        forgetChanges: (rows) => {
          for (const row of rows) this.changed.delete(row.id);
        },
        beginTurn: (entry, envelope) => this.beginDispatchTurn(entry, envelope),
        openReply: (entry) => this.ensureAgentMsg(entry),
        endTurn: (entry, settleReply) => {
          if (settleReply) {
            if (entry.currentMsg) this.settle(entry.currentMsg);
            entry.currentMsg = null;
          }
          this.endedTurn(entry);
        },
        replaceSteeredReply: (entry, msg) => this.replaceSteeredReply(entry, msg),
        stopRoomTurn: (entry) => this.stopRoomTurn(entry),
      },
      cb,
    );
  }

  get isArchived(): boolean {
    return this.archivedAt !== null;
  }

  get isIdle(): boolean {
    if (this.dispatcher.hasAutomaticInputs) return false;
    for (const a of this.agents.values()) {
      if (this.dispatcher.dispatchHeld(a)) return false;
      if (this.agentState(a) === "waiting") return false;
    }
    return !this.messages.some(
      (m) =>
        m.status === "queued" ||
        m.status === "streaming" ||
        m.status === "starting" ||
        m.status === "dispatching",
    );
  }

  // Nothing will run here until a message arrives: no turn, queued message,
  // background task, scheduled wake-up or rate-limit pause.
  get isQuiet(): boolean {
    if (!this.isIdle) return false;
    const now = Date.now();
    for (const a of this.agents.values()) {
      if (this.agentState(a) !== "idle") return false;
      if (a.retryPending || (a.pausedUntil && now < a.pausedUntil)) return false;
    }
    return true;
  }

  get deployBusy(): boolean {
    if (this.disposed) return false;
    if (!this.isQuiet || this.hasPendingDialogs) return true;
    return [...this.agents.values()].some(
      (entry) =>
        this.dispatcher.dispatchHeld(entry) || entry.session.deployBusy || entry.session.wake,
    );
  }

  async retireIdleProcesses(signal: AbortSignal): Promise<void> {
    if (this.disposed) return;
    if (this.deployBusy) throw new Error("Workspace is busy");
    const results = await Promise.allSettled(
      [...this.agents.values()].map(async ({ session }) => {
        await session.retireIdleProcess?.(signal);
      }),
    );
    if (results.some((result) => result.status === "rejected"))
      throw new Error("Backend retirement failed");
  }

  // Per agent, the last message another session sent it and what came of
  // it: the replies of the turns it drove, whether the latest was stopped,
  // and whether the user has written to the agent since.
  lastDelivered(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart" | "lead";
    answered: boolean;
    since: boolean;
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const d = a.delivered;
      const input = d && this.messages.find((m) => m.id === d.id);
      if (!input) continue;
      const replies = this.messages.filter((m) => d.replies.includes(m.id));
      out.push({
        agentId,
        input,
        replies,
        stopped: d.stopped,
        answered: !!d.answered,
        since: a.input !== d,
      });
    }
    return out;
  }

  // Per agent, the last message it got, the replies of the turns it drove
  // and what cut the latest short. A restart keeps that record only for a
  // message from another session; for the user's the messages stand in: the
  // last one not a slash command (the panel may have answered it itself)
  // and the replies up to the next.
  lastTurns(): Array<{
    agentId: string;
    input: Message;
    replies: Message[];
    stopped?: "user" | "restart" | "lead";
    finished?: boolean;
  }> {
    const out = [];
    for (const [agentId, a] of this.agents) {
      const t = a.input;
      if (t) {
        const input = this.findMessage(t.transcriptId ?? t.id);
        if (!input) continue;
        const replies = this.messages.filter((m) => t.replies.includes(m.id));
        out.push({ agentId, input, replies, stopped: t.stopped, finished: t.finished });
        continue;
      }
      const typed = (idx: number) => {
        const m = this.messages[idx];
        return (
          m.kind === "user" &&
          m.status !== "queued" &&
          !m.content.trimStart().startsWith("/") &&
          !this.messages[idx + 1]?.localCommand
        );
      };
      let i = this.messages.length - 1;
      while (i >= 0 && !typed(i)) i--;
      if (i < 0) continue;
      let next = i + 1;
      while (next < this.messages.length && this.messages[next].kind !== "user") next++;
      const replies = this.messages
        .slice(i + 1, next)
        .filter((m) => m.kind === "agent" && m.agentId === agentId);
      out.push({ agentId, input: this.messages[i], replies });
    }
    return out;
  }

  pendingTurnFailures(): PendingTurnFailure[] {
    return [...this.agents.values()].flatMap((a) => a.pendingTurnFailures ?? []);
  }

  clearTurnFailure(replyId: string): void {
    for (const a of this.agents.values()) {
      if (a.pendingTurnFailures)
        a.pendingTurnFailures = a.pendingTurnFailures.filter(
          (failure) => failure.replyId !== replyId,
        );
    }
  }

  // Archived: no retry is left to run, and nobody waits on a word from it.
  settleForArchive(): void {
    for (const a of this.agents.values()) {
      this.dispatcher.dropRetry(a);
      a.pendingTurnFailures = undefined;
      if (a.delivered) a.delivered.answered = true;
    }
  }

  // The session no longer reports to the lead: a rate-limit retry of what
  // the lead sent is not run.
  dropLeadRetries(): void {
    for (const a of this.agents.values()) {
      a.pendingTurnFailures = undefined;
      if (!isLeadInput(this.messages.find((m) => m.id === a.input?.id)?.from)) continue;
      this.dispatcher.dropRetry(a);
      a.lastEnvelope = undefined;
    }
  }

  // Its sender has heard what came of a delivered message.
  markAnswered(messageId: string): void {
    for (const a of this.agents.values()) {
      if (a.delivered?.id === messageId) a.delivered.answered = true;
    }
  }

  // Capture the turns covered by finish_task, not newer turns seen on replay.
  currentInputIds(): string[] {
    const ids = new Set<string>();
    for (const a of this.agents.values()) {
      const id = a.input?.id ?? a.delivered?.id;
      if (id) ids.add(id);
    }
    return [...ids];
  }

  // A successful finish_task clears the attention cue for the turns it covers.
  markFinished(inputIds: readonly string[]): void {
    for (const a of this.agents.values()) {
      const turn = a.input ?? a.delivered;
      if (turn && inputIds.includes(turn.id)) turn.finished = true;
    }
  }

  takeChanged(): Set<string> {
    const changed = this.changed;
    this.changed = new Set();
    return changed;
  }

  hasChanges(): boolean {
    return this.changed.size > 0;
  }

  touch(ids: Iterable<string>): void {
    for (const id of ids) this.changed.add(id);
  }

  // Every change a client is told about is one to save.
  private streamed(msg: Message, event: StreamEvent): void {
    this.changed.add(msg.id);
    const agent = msg.agentId ? this.agents.get(msg.agentId) : undefined;
    const { timed, streamAt, retryLabel } = projectLiveProgress(msg, event, agent);
    this.cb?.onStreamEvent(this.id, msg, timed, streamAt, retryLabel);
  }

  private beganTurn(entry: AgentEntry, clearFailure = true): void {
    if (clearFailure && this.lastResult === "failed") {
      this.lastResult = undefined;
      this.cb?.onAttention?.(this.id, this.unseen, this.lastResult);
    }
    entry.lastStreamAt ??= Date.now();
    this.cb?.onAgentBusy?.(this.id, entry.info.id, entry.lastStreamAt);
  }

  private endedTurn(entry: AgentEntry): void {
    entry.lastStreamAt = undefined;
    entry.retryLabel = undefined;
    this.cb?.onAgentIdle?.(this.id, entry.info.id);
  }

  private recordResult(result: NonNullable<WorkspaceInfo["lastResult"]>, addUnread = true): void {
    this.lastResult = result;
    if (addUnread) this.unseen++;
    this.cb?.onAttention?.(this.id, this.unseen, result);
  }

  private finished(
    message: Message,
    status = message.status,
    content = message.content,
    events?: StreamEvent[],
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "discussion">> & {
      quote?: MessageQuote | null;
    },
  ): void {
    const { id } = message;
    this.changed.add(id);
    const msg = this.findMessage(id);
    const queue =
      msg?.kind === "user"
        ? {
            queuedFor: msg.queuedFor ?? null,
            steering: msg.steering ?? false,
            ...(canPromoteQueued(msg) && { canPromote: true }),
            ...(msg.pendingDelivery && { pendingDelivery: msg.pendingDelivery }),
          }
        : undefined;
    this.cb?.onMessageDone(this.id, id, status, content, events, { ...patch, ...queue });
  }

  private finishMessage(
    msg: Message,
    status: MessageStatus,
    patch?: Partial<Pick<Message, "context" | "effort" | "thinking" | "discussion">>,
  ): void {
    this.finished(msg, status, msg.content, msg.events, patch);
  }

  private pushMessage(msg: Message): void {
    this.messages.push(msg);
    if (msg.timestamp > this.lastActivityAt) this.lastActivityAt = msg.timestamp;
    this.cb?.onNewMessage(this.id, msg);
  }

  // Drop the history from memory (it stays on disk). Only meaningful for an
  // idle workspace; the server persists before calling this.
  unloadMessages(): void {
    this.messages = [];
    this.messagesLoaded = false;
    for (const entry of this.agents.values()) entry.currentMsg = null;
  }

  setMessages(messages: Message[]): void {
    const activeTasks = new Map(
      [...this.agents].map(([id, entry]) => [id, activeSubagentTaskIds(entry.session.getState())]),
    );
    for (const m of messages) restoreMessage(m, activeTasks.get(m.agentId ?? ""));
    this.messages = messages;
    this.messagesLoaded = true;
    const last = messages[messages.length - 1];
    if (last && last.timestamp > this.lastActivityAt) this.lastActivityAt = last.timestamp;
  }

  private pushSystemMessage(
    content: string,
    extra?: Pick<Message, "agentId" | "events" | "context">,
  ): void {
    const msg: Message = definedFields({
      id: genId("msg"),
      kind: "system",
      agentId: extra?.agentId ?? null,
      content,
      timestamp: Date.now(),
      status: "done",
      events: extra?.events ?? undefined,
      context: extra?.context,
    });
    this.pushMessage(msg);
  }

  private makeAgentMsg(agentId: string): Message {
    const session = this.agents.get(agentId)?.session;
    const config = session?.nextTurnOptions ?? session?.getState().config;
    const effort = config?.effort ?? session?.effectiveEffort ?? undefined;
    const model = config?.model ?? this.agents.get(agentId)?.info.model;
    const timestamp = Date.now();
    return definedFields({
      id: genId("msg"),
      kind: "agent" as const,
      agentId,
      content: "",
      timestamp,
      waitingSince: timestamp,
      status: "streaming" as const,
      events: [],
      turnId: genId("turn"),
      effort: effort || undefined,
      fast: config?.fast ? true : undefined,
      model: model || undefined,
    });
  }

  // A reply no result will finish: done as it stands, and clients told.
  private settle(msg: Message): void {
    if (msg.status !== "streaming") return;
    msg.status = "done";
    clearLiveTiming(msg);
    this.finishMessage(msg, "done");
  }

  // Every reply of the agent left streaming that no running turn will finish.
  private settleStale(entry: AgentEntry): void {
    const live = entry.session.isRunning ? entry.currentMsg : null;
    for (const m of this.messages) if (m.agentId === entry.info.id && m !== live) this.settle(m);
    if (entry.currentMsg && !live) {
      entry.currentMsg = null;
      this.endedTurn(entry);
    }
  }

  private ensureAgentMsg(entry: AgentEntry): Message {
    if (!entry.currentMsg) {
      // A turn the CLI started itself: no prompt of ours to retry, unless
      // one is still waiting for its retry.
      if (entry.openingPrompt) this.dispatcher.replyOpened(entry);
      else if (!entry.retryPending) entry.lastEnvelope = undefined;
      entry.currentMsg = this.makeAgentMsg(entry.info.id);
      const replyTo = entry.openingPrompt?.replyTo;
      if (replyTo) entry.currentMsg.replyTo = replyTo;
      if (entry.discussionTurn) entry.currentMsg.discussion = entry.discussionTurn.label;
      entry.input?.replies.push(entry.currentMsg.id);
      this.pushMessage(entry.currentMsg);
    }
    return entry.currentMsg;
  }

  private streamSubagent(msg: Message, event: StreamEvent): void {
    const projected = projectSubagentEvent(msg, event);
    if (projected) this.streamed(msg, projected);
  }

  private streamLateToolResult(message: Message, event: StreamEvent): void {
    this.streamed(message, event);
    this.finishMessage(message, message.status);
  }

  private updateLastContext(entry: AgentEntry, context: ContextUsage | null | undefined): number {
    entry.lastContext = context;
    entry.hasCachedContext = true;
    const revision = (entry.contextRevision ?? 0) + 1;
    entry.contextRevision = revision;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    return revision;
  }

  private recordTerminalContext(
    entry: AgentEntry,
    msg: Message,
    context: ContextUsage | null | undefined,
    pending?: Promise<ContextUsage | null>,
  ): void {
    if (context === undefined) return;
    msg.context = context;
    const revision = this.updateLastContext(entry, context);
    if (!pending) return;
    // Pi reads terminal stats without delaying settlement or queue delivery.
    void pending.then((reported) => {
      if (!reported || this.agents.get(entry.info.id) !== entry) return;
      if (!this.messagesLoaded && !this.cb?.ensureLoaded?.(this)) return;
      const stored = this.findMessage(msg.id);
      if (!stored) return;
      stored.context = reported;
      if (entry.contextRevision === revision) this.updateLastContext(entry, reported);
      this.finishMessage(stored, stored.status, { context: reported });
    });
  }

  private createEventHandler(agentId: string) {
    return (
      event: StreamEvent,
      contextPending?: Promise<ContextUsage | null>,
      limit?: import("../quota/reset").TurnLimit,
      acp?: AcpInterruption,
    ) => {
      const entry = this.agents.get(agentId);
      if (!entry) return;

      if (event.kind === "subagent_start" && event.toolUseId) {
        if (!this.messagesLoaded && !this.cb?.ensureLoaded?.(this)) return;
        const found = findMessageEvent(this.messages, toolCallFor(event.toolUseId), agentId);
        if (found && found.message !== entry.currentMsg) {
          const { message: owner, event: call } = found;
          const start = { ...event, contentOffset: call.contentOffset };
          owner.events!.push(start);
          this.streamed(owner, start);
          this.cb?.onSaveNow?.();
          return;
        }
      }

      // Route subagent events to the message containing their subagent_start,
      // even if that message was already finalized. This prevents orphaned
      // subagent entries from appearing in a new message bubble.
      const enrichment = event.kind === "subagent_enrichment";
      if (event.kind === "subagent_progress" || event.kind === "subagent_done" || enrichment) {
        if (
          !this.messagesLoaded &&
          ((event.kind === "subagent_progress" &&
            isOutstandingSubagentStatus(event.subagent?.status ?? "running")) ||
            !this.cb?.ensureLoaded?.(this))
        )
          return;
        const taskId = event.subagent?.taskId;
        const owner =
          taskId &&
          findMessageEvent(
            this.messages,
            (e) =>
              (e.kind === "subagent_start" || (enrichment && e.kind === "subagent_done")) &&
              e.subagent?.taskId === taskId,
            agentId,
          )?.message;
        if (owner && (owner !== entry.currentMsg || enrichment)) {
          this.streamSubagent(owner, event);
          if (enrichment || event.kind === "subagent_done") this.cb?.onSaveNow?.();
          return;
        }
        if (enrichment) return;
      }

      const batch = this.leadOutage?.agentId === agentId && this.leadOutage.batch;
      if (
        batch &&
        this.dispatcher.isHandlingReport(entry, batch.id) &&
        (event.kind === "tool_use" ||
          event.kind === "tool_result" ||
          event.kind === "subagent_start" ||
          ((event.kind === "text_delta" ||
            event.kind === "text" ||
            event.kind === "thinking_delta" ||
            event.kind === "thinking") &&
            event.content.length > 0))
      )
        batch.progress = true;
      if (event.kind === "thinking_tokens" && !entry.currentMsg) return;
      // Pi can report an option reset before writing the prompt. It is not
      // output from the turn, and the prompt may be handled without a turn.
      if (
        event.kind === "notice" &&
        entry.openingPrompt &&
        event.level === "warning" &&
        entry.session.getState().config.backend === "pi" &&
        !entry.openingPrompt.writeClaimed
      ) {
        this.pushSystemMessage(event.content);
        return;
      }
      if (event.kind === "retry" && !event.content) {
        if (entry.currentMsg && clearRetry(entry.currentMsg))
          this.streamed(entry.currentMsg, event);
        return;
      }
      if (entry.currentMsg && RETRY_PROGRESS_KINDS.has(event.kind)) clearRetry(entry.currentMsg);

      // Nothing in flight: a late tool result belongs to the call that
      // made it, and a banner (CLI notice, post-turn compaction, hook
      // failure) is a system line — opening an agent bubble for either left
      // a "streaming" message nothing would ever finish.
      if (!entry.currentMsg && !entry.session.isRunning) {
        if (event.kind === "tool_result" && event.toolUseId) {
          const owner = projectToolResult(this.messages, event);
          if (owner) this.streamLateToolResult(owner, event);
          return;
        }
        if (event.kind === "notice" || event.kind === "compact" || event.kind === "retry") {
          if (event.kind === "compact" && event.context !== undefined) {
            this.updateLastContext(entry, event.context);
            this.pushSystemMessage(event.content, {
              agentId,
              events: [event],
              context: event.context,
            });
            return;
          }
          this.pushSystemMessage(event.content);
          return;
        }
        // A card update whose card is in no loaded message (see above).
        if (event.kind === "subagent_progress" || event.kind === "subagent_done") return;
        // A task no turn of ours started: its card gets a reply of its own,
        // finished at once; its updates find it like any finished card's.
        if (event.kind === "subagent_start") {
          const msg = this.makeAgentMsg(agentId);
          this.pushMessage(msg);
          event.contentOffset = 0;
          msg.events!.push(event);
          this.streamed(msg, event);
          this.settle(msg);
          return;
        }
      }

      if (
        !entry.currentMsg &&
        event.kind !== "result" &&
        event.kind !== "error" &&
        event.kind !== "compact"
      ) {
        this.beganTurn(entry);
      }

      // text comes via text_delta streaming; finalized text event is redundant
      if (event.kind === "text") return;
      if (event.kind === "thinking_tokens") {
        const msg = entry.currentMsg;
        if (!msg) return;
        const block = lastThinking(msg.events!);
        if (block && block.tokens == null) block.tokens = event.tokens;
        this.streamed(msg, event);
        return;
      }
      if (event.kind === "result") {
        // Stop wins the visible outcome but cannot waive the polluted-process fence.
        if (acp) this.dispatcher.isolateAcp(entry, acp, false);
        // A fast Codex turn can finish before the turn/start promise resumes.
        // Its terminal event still proves a turn ran, even without output.
        if (
          !entry.currentMsg &&
          entry.openingPrompt &&
          entry.session.getState().config.backend === "codex"
        )
          this.ensureAgentMsg(entry);
        if (event.interrupted && entry.input) entry.input.stopped ??= "user";
        if (entry.currentMsg) {
          if (!event.interrupted && (concludingText(entry.currentMsg) || entry.input?.finished)) {
            const handedOff =
              this.projectLink?.role === "worker" &&
              !this.projectLink.unreported &&
              entry.input?.finished === true &&
              isLeadInput(this.findMessage(entry.input.id)?.from);
            this.recordResult("done", !handedOff);
          }
          // Defense in depth: a turn that ends with neither text nor any
          // visible event is a failure (CLI crash, network drop, spawn
          // problem) — render a diagnostic instead of a silent empty bubble.
          if (event.interrupted) {
            entry.currentMsg.content = withInterrupted(entry.currentMsg.content);
          } else if (!entry.currentMsg.content.trim() && !(entry.currentMsg.events ?? []).length) {
            entry.currentMsg.content =
              "*(no output — the session ended without producing anything; check network/credentials or server logs)*";
          }
          entry.currentMsg.status = "done";
          clearLiveTiming(entry.currentMsg);
          // The retry succeeded; "API retry 2/10 in 5s" is no longer true.
          clearRetry(entry.currentMsg);
          this.recordTerminalContext(entry, entry.currentMsg, event.context, contextPending);
          if (event.effort) entry.currentMsg.effort = event.effort;
          if (event.thinking) entry.currentMsg.thinking = event.thinking;
          this.dispatcher.finishRoomTurn(entry, entry.currentMsg, !!event.interrupted);
          this.finishMessage(
            entry.currentMsg,
            "done",
            definedFields({
              context: entry.currentMsg.context,
              effort: event.effort || undefined,
              thinking: event.thinking || undefined,
              discussion: entry.currentMsg.discussion,
            }),
          );
          if (!entry.currentMsg.discussion)
            this.cb?.onLeadTerminal?.(
              this,
              entry.info.id,
              entry.currentMsg,
              !!event.interrupted,
              true,
            );
          // A turn the model answered while a retry waits (a wake-up, a
          // task's report): the limit is over. That turn saw the cut prompt,
          // so the retry carries on rather than sending it again, and now.
          if (entry.retryPending && answered(entry.currentMsg)) {
            entry.lastEnvelope = undefined;
            entry.pausedUntil = Date.now();
          }
        } else {
          this.dispatcher.finishRoomTurn(entry);
        }
        this.finishReply(entry);
        if (event.interrupted && this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
        return;
      }
      if (event.kind === "error") {
        // The error is an event (rendered as a red banner where it
        // happened); appending it to the text as well showed it twice.
        // A late process diagnostic after an already settled turn is not
        // another failed turn. A usage-limit error awaiting retry is not final.
        const activeTurn =
          entry.currentMsg ||
          (entry.openingPrompt ? !entry.openingPrompt.replied : entry.lastStreamAt != null);
        const input = entry.input;
        const msg = this.ensureAgentMsg(entry);
        const from = input && this.findMessage(input.id)?.from;
        // Classify before the server announces and persists the recovery mode.
        // The refusal remains in the transcript; only its exact final span is
        // omitted from the progress check. Tools/thinking and earlier text count.
        const confirmed =
          limit &&
          limit.resetsAt * 1000 > Date.now() &&
          this.dispatcher.isWritable() &&
          !input?.stopped &&
          !entry.discussionTurn;
        const refusal = acp?.refusalText ?? limit?.refusalText;
        const progress = answered(
          msg,
          refusal && msg.content.endsWith(refusal)
            ? msg.content.slice(0, -refusal.length)
            : msg.content,
        );
        if (confirmed && progress) entry.lastEnvelope = undefined;
        const recovery = acp && this.dispatcher.isolateAcp(entry, acp, progress);
        if (recovery?.repeated) {
          // The Lead's separate transport recovery must not grant another attempt.
          delete event.networkFailure;
          event.content += " Automatic retry failed; no further retry will run.";
        }
        const failedWorkerTurn =
          activeTurn &&
          input &&
          !input.stopped &&
          !confirmed &&
          !entry.retryPending &&
          this.projectLink?.role === "worker" &&
          !this.projectLink.unreported &&
          isLeadInput(from);
        if (failedWorkerTurn) {
          (entry.pendingTurnFailures ??= []).push({ inputId: input.id, replyId: msg.id });
        }
        clearRetry(msg);
        // The model saw the prompt a waiting retry would send: it carries on.
        if (!confirmed && !acp && entry.retryPending && answered(msg))
          entry.lastEnvelope = undefined;
        msg.status = "error";
        this.recordResult("failed");
        clearLiveTiming(msg);
        this.recordTerminalContext(entry, msg, event.context, contextPending);
        event.contentOffset = msg.content.length;
        msg.events!.push(event);
        this.touch([msg.id]);
        if (confirmed)
          this.cb?.onRateLimit?.(this.id, agentId, { resetsAt: limit.resetsAt, turnFinal: true });
        this.streamed(msg, event);
        this.finishMessage(msg, "error", definedFields({ context: msg.context }));
        if (!msg.discussion)
          this.cb?.onLeadTerminal?.(
            this,
            entry.info.id,
            msg,
            false,
            !!activeTurn && !confirmed && !recovery?.retry,
          );
        if (!recovery?.retry) this.dispatcher.finishRoomTurn(entry);
        this.finishReply(entry);
        if (failedWorkerTurn) this.cb?.onSaveNow?.();
        return;
      }

      const msg = this.ensureAgentMsg(entry);
      if (event.kind === "subagent_progress" || event.kind === "subagent_done") {
        this.streamSubagent(msg, event);
        return;
      }
      const owner = projectReplyEvent(this.messages, msg, event);
      if (owner === msg && event.kind === "compact" && event.context !== undefined) {
        this.updateLastContext(entry, event.context);
      }
      if (owner === msg) this.streamed(msg, event);
      else this.streamLateToolResult(owner, event);
    };
  }

  private finishReply(entry: AgentEntry): void {
    entry.currentMsg = null;
    this.dispatcher.finishReply(entry);
  }

  private makeAgentEntry(
    info: AgentInfo,
    session: HostSessionHandle,
    handler: AgentEntry["handler"],
  ): AgentEntry {
    const dispatcher = this.dispatcher;
    return {
      info,
      session,
      handler,
      currentMsg: null,
      get openingPrompt() {
        return dispatcher.opening(this);
      },
    };
  }

  addAgent(
    name: string,
    model: string,
    avatar: string,
    color: string,
    config: Partial<SessionConfig>,
    account?: string,
  ): AgentInfo {
    const host = this.hostRegistry.get(this.hostId);
    if (!host) throw new Error(`Host not found: ${this.hostId}`);
    if (!host.connected) throw new Error(`Host not connected: ${this.hostId}`);

    const id = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const isDefault = this.agents.size === 0;

    const info: AgentInfo = { id, name, model, avatar, color, isDefault, account };
    const session = host.createSession(id, {
      cwd: this.cwd,
      model,
      ...config,
      ...this.sessionStorage(),
    });
    const handler = this.attachSession(id, session);

    this.agents.set(id, this.makeAgentEntry(info, session, handler));
    this.pushSystemMessage(`${avatar} **${name}** joined the team`);
    return info;
  }

  private attachSession(agentId: string, session: HostSessionHandle): (e: StreamEvent) => void {
    const handler = this.createEventHandler(agentId);
    session.on("event", handler);
    session.on("commands", (cmds: CommandInfo[]) => {
      this.cb?.onCommandsUpdate?.(agentId, cmds);
      this.cb?.onSessionCapabilities?.(this.id, agentId);
    });
    const updateAgent = (transient: boolean) => {
      const entry = this.agents.get(agentId);
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), transient);
    };
    // Publish the first and last clock in a burst; a reconnect always sees the latest.
    let lastProgressSent = -Infinity;
    let pendingProgress: ReturnType<typeof setTimeout> | undefined;
    const publishProgress = () => {
      pendingProgress = undefined;
      const entry = this.agents.get(agentId);
      if (entry?.session !== session || !session.isRunning || entry.lastStreamAt == null) return;
      lastProgressSent = Date.now();
      updateAgent(true);
    };
    session.on("stream_progress", () => {
      const entry = this.agents.get(agentId);
      if (entry?.session !== session || !session.isRunning) return;
      entry.lastStreamAt = Date.now();
      const delay = 5_000 - (entry.lastStreamAt - lastProgressSent);
      if (delay <= 0) {
        clearTimeout(pendingProgress);
        publishProgress();
      } else pendingProgress ??= setTimeout(publishProgress, Math.min(delay, 5_000)).unref();
    });
    session.on("thinking_levels", () => updateAgent(true));
    session.on("effort_preset_cleared", () => updateAgent(false));
    this.dispatcher.attachSession(agentId, session);
    session.on("extension_ui", ({ processGeneration, change }: ExtensionUiEvent) => {
      const entry = this.agents.get(agentId);
      if (
        !entry ||
        entry.session !== session ||
        processGeneration < (entry.extensionUi?.processGeneration ?? 0)
      )
        return;
      const event = { workspaceId: this.id, agentId, processGeneration, change };
      entry.extensionUi = applyExtensionUi(entry.extensionUi, event);
      this.cb?.onExtensionUi?.(event);
    });
    session.on("ui_dialog_request", (dialog: UiDialogRequest) => {
      const normalized = { ...dialog, workspaceId: this.id, agentId };
      this.pendingDialogs.set(
        dialogKey(agentId, normalized.processGeneration, normalized.requestId),
        normalized,
      );
      this.cb?.onUiDialogRequest?.(normalized);
    });
    session.on("ui_dialog_resolved", (dialog: UiDialogRequest) => {
      if (
        !this.pendingDialogs.delete(dialogKey(agentId, dialog.processGeneration, dialog.requestId))
      )
        return;
      this.cb?.onUiDialogResolved?.({
        workspaceId: this.id,
        agentId,
        processGeneration: dialog.processGeneration,
        requestId: dialog.requestId,
      });
    });
    session.on("rateLimit", (info: { rateLimitType?: string; resetsAt?: number }) => {
      if (!this.agents.get(agentId)?.discussionTurn) this.cb?.onRateLimit?.(this.id, agentId, info);
    });
    session.on("deploy_activity", () => this.cb?.onDeployActivity?.());
    session.on("backgroundTasks", () => {
      if (session.runState === "waiting") this.cb?.onDeployActivity?.();
      this.cb?.onSaveNow?.();
      updateAgent(true);
    });
    session.on("wake", () => updateAgent(true));
    session.on("runState", (state: RunState) => {
      const entry = this.agents.get(agentId);
      if (entry) {
        entry.runState = state;
        if (state === "working") entry.lastStreamAt ??= Date.now();
        else entry.lastStreamAt = undefined;
      }
      if (entry?.input) {
        if (state === "working") delete entry.input.stopped;
        if (state === "waiting" || state === "sleeping") entry.input.waiting = true;
        else delete entry.input.waiting;
      }
      if (state !== "idle") this.cb?.onDeployActivity?.();
      this.cb?.onAgentState?.(this.id, agentId, state);
      // The pending wake-up (and its time) comes and goes with the state.
      if (entry) this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
      // A turn a session's abort ended has no terminal event; this is the
      // one signal that the queue may move.
      if (state === "idle") setTimeout(() => this.dequeueNext(agentId), 0);
    });
    session.on("activity", (activity: string | null) => {
      const entry = this.agents.get(agentId);
      if (entry) entry.activity = activity;
      this.cb?.onAgentActivity?.(this.id, agentId, activity);
    });
    session.on("unhandled", (msg: unknown) => {
      this.cb?.onUnhandled?.(this.id, agentId, msg);
    });
    return handler;
  }

  // Returns the ids of messages dropped with the agent; null if absent.
  removeAgent(agentId: string): string[] | null {
    const entry = this.agents.get(agentId);
    if (!entry) return null;

    this.dispatcher.removingAgent(entry);
    const cleanup = this.releaseSession(agentId, entry);
    this.dispatcher.trackRemovedAgent(agentId, cleanup);
    this.finalizeAbort(entry, false);
    this.agents.delete(agentId);
    this.cb?.onCommandsUpdate?.(agentId, []);

    if (entry.info.isDefault && this.agents.size > 0) {
      const first = this.agents.values().next().value!;
      first.info.isDefault = true;
    }
    const dropped = this.dispatcher.moveRemovedAgentQueue(agentId);

    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** left the team`);
    return dropped;
  }

  // Stopped first, detached after: stopping closes the agent's open cards
  // through its own events.
  private releaseSession(agentId: string, entry: AgentEntry): Promise<void> {
    const cleanup = (async () => {
      const host = this.hostRegistry.get(this.hostId);
      if (host) await host.destroySession(agentId);
      else if (entry.session.dispose) await entry.session.dispose();
      else entry.session.abort();
      entry.session.removeAllListeners();
    })();
    return this.cb?.trackCleanup?.(cleanup) ?? cleanup;
  }

  // The workspace is being deleted: stop every session and let the host
  // forget it, without starting anything still queued.
  async dispose(): Promise<void> {
    this.disposed = true;
    this.dispatcher.cancelDiscussion({ cancelDrafts: false, stopActive: false });
    await Promise.all(
      [...this.agents].map(([agentId, entry]) => this.releaseSession(agentId, entry)),
    );
    this.agents.clear();
  }

  setDefaultAgent(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;

    for (const a of this.agents.values()) {
      a.info.isDefault = a.info.id === agentId;
    }
    return true;
  }

  resolveAgent(target?: string): AgentEntry | null {
    if (target) {
      for (const entry of this.agents.values()) {
        if (entry.info.id === target || entry.info.name === target) {
          return entry;
        }
      }
      return null;
    }
    for (const entry of this.agents.values()) {
      if (entry.info.isDefault) return entry;
    }
    const first = this.agents.values().next();
    return first.done ? null : first.value;
  }

  // A slash command handled here answers locally; other commands go to the backend.
  private isZh(): boolean {
    return isChineseLanguage(this.cb?.userLanguage?.());
  }

  private tryHandleCommand(text: string, agent: AgentEntry): CommandOutcome | Promise<string> {
    const zh = this.isZh();
    if (text === "/usage" || text === "/cost") {
      return (
        agent.session
          .getUsageInfo?.()
          .then((data) => (data ? formatUsageInfo(data, zh) : noActiveSession(zh))) ??
        noActiveSession(zh)
      );
    }
    if (text === "/context") {
      return formatContextUsage(this.lastContext(agent), agent.info.model, zh);
    }
    if (text === "/effort" || text.startsWith("/effort ")) {
      return this.handleEffortCommand(text.slice("/effort".length).trim(), agent);
    }
    if (text === "/model" || text.startsWith("/model ")) {
      return this.handleModelCommand(text.slice("/model".length).trim(), agent);
    }
    if (text === "/fast" || text.startsWith("/fast ")) {
      return this.handleFastCommand(text.slice("/fast".length).trim(), agent);
    }
    if (text === "/goal" || text.startsWith("/goal "))
      return zh ? "/goal 已停用。" : "/goal is disabled.";
    return null;
  }

  private handleFastCommand(arg: string, agent: AgentEntry): string {
    const zh = this.isZh();
    const model = agent.info.model;
    const name = agent.info.name;
    if (!supportsFastMode(model) || !agent.session.setFastMode) {
      return zh
        ? `**${name}**（${model}）不支持快速模式。`
        : `**${name}** (${model}) does not support fast mode.`;
    }
    const current = Boolean(agent.session.getState().config.fast);
    const want = arg === "" ? !current : arg.toLowerCase();
    if (want !== true && want !== false && want !== "on" && want !== "off") {
      return zh
        ? `用法：\`/fast [on|off]\` —— **${name}** 当前的快速模式为 **${current ? "开启" : "关闭"}**。`
        : `Usage: \`/fast [on|off]\` — fast mode for **${name}** is currently **${current ? "on" : "off"}**.`;
    }
    const on = want === true || want === "on";
    if (on === current) {
      return zh
        ? `**${name}** 的快速模式已是 **${on ? "开启" : "关闭"}** 状态。`
        : `Fast mode for **${name}** is already **${on ? "on" : "off"}**.`;
    }
    agent.session.setFastMode(on);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    if (zh) {
      const cost = on ? "响应更快，消耗更高。" : "";
      return `**${name}** 的快速模式已 **${on ? "开启" : "关闭"}**。${cost}${this.appliesWhen(agent)}`;
    }
    const cost = on ? " Faster responses at higher usage." : "";
    return `Fast mode for **${name}** turned **${on ? "on" : "off"}**.${cost} ${this.appliesWhen(agent)}`;
  }

  private canSwitchBackend(agent: AgentEntry, state: SessionState): boolean {
    return (
      this.messagesLoaded &&
      !!this.hostRegistry.get(this.hostId)?.replaceSession &&
      (state.config.backend === "codex" || state.config.backend === "pi") &&
      this.agentState(agent) === "idle" &&
      !this.dispatcher.dispatchHeld(agent) &&
      !this.dispatcher.held(agent) &&
      !agent.currentMsg &&
      !agent.input &&
      !agent.delivered &&
      !state.sessionId &&
      !state.sessionFile &&
      !state.usage.turns &&
      !this.messages.some(
        (m, index) =>
          m.queuedFor === agent.info.id ||
          m.roomInputs?.some((input) => input.queuedFor === agent.info.id) ||
          (m.kind === "agent" &&
            m.agentId === agent.info.id &&
            !m.localCommand &&
            !isLegacyLocalCommandReply(this.messages[index - 1], m)),
      )
    );
  }

  private handleModelCommand(arg: string, agent: AgentEntry): string {
    const zh = this.isZh();
    const { name, model: current } = agent.info;
    const state = agent.session.getState();
    const backend =
      state.config.backend === "pi" || state.config.backend === "codex"
        ? state.config.backend
        : backendForModel(current);
    const canSwitchBackend = this.canSwitchBackend(agent, state);
    const catalog: ModelOption[] = this.cb?.modelOptions?.() ?? [
      ...MODEL_OPTIONS,
      ...(agent.session.getAvailableModels?.() ?? [])
        .filter((m) => !MODEL_OPTIONS.some((preset) => preset.id === m.id))
        .map((m) => ({ id: m.id, label: m.name ?? m.id, backend: "pi" as const })),
    ];
    const choices = canSwitchBackend ? catalog : catalog.filter((m) => m.backend === backend);
    const label = (id: string) => choices.find((m) => m.id === id)?.label ?? id;
    if (!arg) {
      const choiceList = choices
        .map((m) => (m.id === current ? `**${m.id}**` : `\`${m.id}\``))
        .join(" · ");
      if (zh) {
        return [
          `**${name}** 当前使用 **${label(current)}**（\`${current}\`）。`,
          `可用模型：${choiceList}`,
          "",
          canSwitchBackend
            ? "使用 `/model <id>` 切换模型（首轮对话前也支持跨后端切换）。"
            : "使用 `/model <id>` 切换模型，对话上下文会保留。",
        ].join("\n");
      }
      return [
        `**${name}** runs on **${label(current)}** (\`${current}\`).`,
        `Available: ${choiceList}`,
        "",
        canSwitchBackend
          ? "Use `/model <id>` to switch, including to another backend before the first turn."
          : "Use `/model <id>` to switch; the conversation carries over.",
      ].join("\n");
    }
    const next = arg;
    if (next === current) {
      return zh
        ? `**${name}** 当前已在使用 **${label(current)}**。`
        : `**${name}** already runs on **${label(current)}**.`;
    }
    const target = catalog.find((m) => m.id === next);
    const nextBackend = target?.backend ?? backendForModel(next);
    const crossesBackend = backend !== nextBackend;
    if (crossesBackend && !canSwitchBackend) {
      if (zh) {
        const [kind, of] = {
          pi: ["Pi 会话", "Pi"],
          codex: ["Codex 对话", "Codex"],
        }[backend];
        return `**${name}** 无法切换到 \`${next}\`：${kind}只能继续使用 ${of} 模型。`;
      }
      const [kind, of] = {
        pi: ["Pi session", "Pi"],
        codex: ["Codex thread", "Codex"],
      }[backend];
      return `**${name}** cannot move to \`${next}\`: a ${kind} continues only on a ${of} model.`;
    }
    if (crossesBackend && !target) {
      return zh ? `\`${next}\` 不在模型列表中。` : `\`${next}\` is not in the model list.`;
    }
    if (!crossesBackend && !agent.session.setModel) {
      return zh
        ? `**${name}** 不支持切换模型；请改用添加使用 \`${next}\` 的新 Agent。`
        : `**${name}** cannot switch models; add an agent on \`${next}\` instead.`;
    }

    const declared = crossesBackend
      ? effortLevelsForModel(next, catalog)
      : this.effortLevels(agent, next);
    const effort = state.config.effort;
    const fallback = target?.effort ?? target?.defaultEffort ?? defaultEffortForModel(next);
    const keep =
      effort && declared?.includes(effort)
        ? effort
        : fallback && declared?.includes(fallback) !== false
          ? fallback
          : undefined;
    const fast = Boolean(state.config.fast) && supportsFastMode(next);
    if (crossesBackend) {
      const host = this.hostRegistry.get(this.hostId);
      if (!host?.connected || !host.replaceSession) {
        return zh ? `主机未连接：${this.hostId}` : `Host not connected: ${this.hostId}`;
      }
      const session = host.replaceSession(agent.info.id, {
        ...state.config,
        ...(nextBackend === "pi" && this.cb?.piConfig?.()),
        backend: nextBackend,
        model: next,
        effort: keep,
        fast,
        ...this.sessionStorage(),
      });
      agent.session = session;
      agent.handler = this.attachSession(agent.info.id, session);
      agent.runState = undefined;
      agent.activity = undefined;
      this.cb?.onSessionReplaced?.(this, session);
      this.cb?.onCommandsUpdate?.(agent.info.id, session.getCommands?.() ?? []);
    } else {
      agent.session.setModel!(next, keep, fast);
    }
    agent.info.model = next;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    const known = choices.some((m) => m.id === next);
    if (zh) {
      return [
        `**${name}** 已从 ${label(current)} 切换到 **${label(next)}**${crossesBackend ? "。" : "（对话上下文保留）。"}${this.appliesWhen(agent)}`,
        ...(known
          ? []
          : ["", `\`${next}\` 不在模型列表中：若 CLI 无法识别该模型，下一轮对话将失败。`]),
      ].join("\n");
    }
    return [
      `**${name}** moves from ${label(current)} to **${label(next)}**${crossesBackend ? "." : "; the conversation carries over."} ${this.appliesWhen(agent)}`,
      ...(known
        ? []
        : [
            "",
            `\`${next}\` is not in the model list: if the CLI does not know it, the next turn fails.`,
          ]),
    ].join("\n");
  }

  private effortLevels(agent: AgentEntry, model: string) {
    return (
      agent.session.getAvailableThinkingLevels?.(model) ??
      effortLevelsForModel(model, this.cb?.modelOptions?.())
    );
  }

  private handleEffortCommand(arg: string, agent: AgentEntry): string {
    const zh = this.isZh();
    const model = agent.info.model;
    const levels = this.effortLevels(agent, model);
    if (!levels) {
      return zh
        ? `${model} 的推理强度档位尚未就绪。`
        : `Effort levels for ${model} are not yet known.`;
    }
    if (levels.length === 0) {
      return zh
        ? `**${agent.info.name}**（${model}）不支持调节推理强度。`
        : `**${agent.info.name}** (${model}) does not support effort levels.`;
    }

    const current = agent.session.getState().config.effort;
    const levelList = levels.map((l) => (l === current ? `**${l}**` : `\`${l}\``)).join(" · ");

    if (!arg) {
      if (zh) {
        return [
          `**${agent.info.name}**（${model}）`,
          `当前推理强度：${current ?? "*（默认）*"}`,
          `可用档位：${levelList}`,
          "",
          "使用 `/effort <level>` 修改推理强度。",
        ].join("\n");
      }
      return [
        `**${agent.info.name}** (${model})`,
        `Effort: ${current ?? "*(default)*"}`,
        `Available: ${levelList}`,
        "",
        "Use `/effort <level>` to change it.",
      ].join("\n");
    }

    const level = arg.toLowerCase();
    if (!levels.includes(level)) {
      return zh
        ? `${model} 不支持推理强度 \`${arg}\`。可用档位：${levelList}`
        : `Invalid effort level \`${arg}\` for ${model}. Available: ${levelList}`;
    }
    if (level === current) {
      return zh
        ? `**${agent.info.name}** 的推理强度已是 **${level}**。`
        : `Effort for **${agent.info.name}** is already **${level}**.`;
    }
    if (!agent.session.setEffort) {
      return zh
        ? `**${agent.info.name}** 不支持修改推理强度。`
        : `**${agent.info.name}** does not support changing the effort level.`;
    }

    agent.session.setEffort(level);
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(agent));
    if (zh) {
      return `**${agent.info.name}** 的推理强度已设为 **${level}**${current ? `（原为 ${current}）` : ""}。${this.appliesWhen(agent)}`;
    }
    return `Effort for **${agent.info.name}** set to **${level}**${current ? ` (was ${current})` : ""}. ${this.appliesWhen(agent)}`;
  }

  private appliesWhen(agent: AgentEntry): string {
    const zh = this.isZh();
    const state = this.agentState(agent);
    if (agent.session.optionsPending && (state === "waiting" || state === "sleeping")) {
      return zh
        ? `将在 **${agent.info.name}** 完成当前后台任务且无待处理唤醒后生效。`
        : `Applies once **${agent.info.name}** has no background work or pending wake-up.`;
    }
    return zh ? "从下一条消息开始生效。" : "Applies from the next message.";
  }

  async sendMessage(
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: MessageQuote,
    onAccepted?: () => void,
    quoteSource?: QuoteSource,
    rounds: DiscussionRounds = 0,
  ): Promise<void> {
    this.dispatcher.assertWritable();
    const room = parseRoomTargets(
      content,
      [...this.agents.values()].map(({ info }) => info),
    );
    const group = room.targets.length > 1;
    const msgImages = images?.length ? images.map(({ name, url }) => ({ name, url })) : undefined;
    if (group && !room.slash) {
      const { prompt, forwardRef } = this.quotedPrompt(room.clean, quote, quoteSource);
      const deliveries = room.targets.map(({ id }) => {
        const agent = this.agents.get(id)!;
        return { agent, ...this.promptWithImages(agent, prompt, images) };
      });
      await this.dispatcher.admitRoom(
        content,
        { images: msgImages, forwardRef, quote },
        deliveries,
        rounds,
        room.clean,
        room.firstExplicit?.id ?? this.resolveAgent()?.info.id,
        onAccepted,
      );
      return;
    }
    const resolvedTarget =
      target ||
      (group || (room.first && isAllMention(room.first))
        ? (room.firstExplicit?.id ?? this.resolveAgent()?.info.id)
        : room.first);
    const cleanContent = group ? room.clean : room.singleClean;

    const agent = this.resolveAgent(resolvedTarget);
    if (!agent)
      throw new Error(resolvedTarget ? `Agent not found: ${resolvedTarget}` : "No default agent");

    // A prompt must enter the queue before a later /model can test for an empty session.
    const command = this.tryHandleCommand(cleanContent.trim(), agent);
    const cmdResult = command instanceof Promise ? await command : command;
    if (cmdResult !== null) {
      this.dispatcher.cancelDiscussion();
      const userMsg = makeUserMessage(content, "done");
      this.pushMessage(userMsg);

      const agentMsg = this.makeAgentMsg(agent.info.id);
      agentMsg.content = cmdResult;
      agentMsg.status = "done";
      agentMsg.localCommand = true;
      clearLiveTiming(agentMsg);
      this.pushMessage(agentMsg);
      this.finished(agentMsg, "done", cmdResult);
      const text = cleanContent.trim();
      if (/^\/fast(?: |$)|^\/(?:model|effort) +\S/.test(text)) this.cb?.onSaveNow?.();
      onAccepted?.();
      return;
    }

    const { prompt, forwardRef } = this.quotedPrompt(cleanContent, quote, quoteSource);
    const input = this.promptWithImages(agent, prompt, images);
    await this.dispatcher.admitManual(
      agent,
      content,
      input.text,
      { images: msgImages, forwardRef, quote, attachmentIds: input.attachmentIds },
      !cleanContent.trimStart().startsWith("/"),
      onAccepted,
    );
  }

  private quotedPrompt(content: string, quote?: MessageQuote, quoteSource?: QuoteSource) {
    let prompt = content;
    let forwardRef: ForwardRef | undefined;
    if (quote) {
      const sourceId = quote.workspaceId;
      let provenance: string;
      if (sourceId && sourceId !== this.id) {
        const author =
          quoteSource?.agent ??
          this.quoteAuthorFallback(quote, quoteSource?.sessionName || "Another session");
        forwardRef = {
          ...makeForwardRef(quote.messageId, author, quote.content),
          workspaceId: sourceId,
        };
        provenance = quoteProvenance(sourceId, quoteSource);
      } else {
        const author = this.authorOf(this.findMessage(quote.messageId) ?? quote);
        forwardRef = makeForwardRef(quote.messageId, author, quote.content);
        provenance = author.name;
      }
      prompt = `[Quoted from ${provenance}]:\n${quote.content}\n\n${prompt}`;
    }
    return { prompt, forwardRef };
  }

  private promptWithImages(
    agent: AgentEntry,
    text: string,
    images?: Array<{ name: string; url: string; path: string }>,
  ): Pick<PromptEnvelope, "text" | "attachmentIds"> {
    const config = agent.session.getState().config;
    const pi = config.backend === "pi";
    const attachmentIds = pi ? images?.map((img) => path.basename(img.url)) : undefined;
    if (attachmentIds?.length)
      validatePiAttachments(this.storage?.uploadsDir ?? config.uploadsDir, attachmentIds);
    if (!pi && images?.length) {
      const refs = images.map((img) => img.path).join("\n");
      text = `[User attached image(s). Use the Read tool to view:\n${refs}]\n\n${text || "Please look at the attached image(s)."}`;
    }
    return { text, attachmentIds };
  }

  private replaceSteeredReply(entry: AgentEntry, msg: Message): void {
    const agentId = entry.info.id;
    const current = entry.currentMsg;
    if (current && !current.content.trim() && !current.events?.length) {
      // Read with the prompt, before any output: the empty reply goes.
      this.messages = this.messages.filter((m) => m !== current);
      if (entry.input) entry.input.replies = entry.input.replies.filter((id) => id !== current.id);
      this.cb?.onMessageRemoved?.(this.id, current.id);
    } else if (current) {
      this.settle(current);
    }
    // The model has seen every prompt so far: a usage limit from here on
    // is retried by carrying on, not by sending one of them again.
    if (!entry.retryPending) entry.lastEnvelope = undefined;
    if (!msg.from) entry.pendingTurnFailures = undefined;
    entry.input = { id: msg.id, replies: [] };
    if (msg.from) entry.delivered = entry.input;
    entry.currentMsg = this.makeAgentMsg(agentId);
    entry.input.replies.push(entry.currentMsg.id);
    this.pushMessage(entry.currentMsg);
  }

  // Who wrote a message, for quotes and forwards.
  private authorOf(msg: Pick<Message, "agentId" | "from">): { name: string; avatar: string } {
    const agent = msg.agentId ? this.agents.get(msg.agentId) : undefined;
    return agent?.info ?? this.quoteAuthorFallback(msg);
  }

  private quoteAuthorFallback(
    msg: Pick<Message, "agentId" | "from">,
    sourceSession?: string,
  ): { name: string; avatar: string } {
    if (msg.from) return { name: originLabel(msg.from), avatar: "◆" };
    if (sourceSession && msg.agentId !== null) return { name: sourceSession, avatar: "◆" };
    return { name: "User", avatar: "👤" };
  }

  deliver(
    text: string,
    from: MessageOrigin,
    prompt: string,
    id?: string,
  ): "sent" | "queued" | "steered" {
    return this.dispatcher.deliver(text, from, prompt, id);
  }

  private beginDispatchTurn(entry: AgentEntry, envelope: PromptEnvelope): SessionConfig["backend"] {
    if (entry.currentMsg) this.settle(entry.currentMsg);
    entry.currentMsg = null;
    entry.lastStreamAt = undefined;
    entry.retryLabel = undefined;
    const backend = entry.session.getState().config.backend;
    // A standalone Pi compaction does not clear the preceding turn's failure.
    const standaloneCompact =
      backend === "pi" &&
      envelope.panelContext === undefined &&
      /^\/compact(?:\s|$)/.test(envelope.text.trim());
    this.beganTurn(entry, !standaloneCompact);
    return backend;
  }

  findMessage(id: string): Message | undefined {
    return this.messages.find((msg) => msg.id === id);
  }

  findRecoveryInput(reportId: string): Message | undefined {
    return this.dispatcher.findRecoveryInput(reportId);
  }

  settleRecoveryOnHold(row: Message, restoring: boolean): void {
    this.dispatcher.settleRecoveryOnHold(row, restoring);
  }

  finishBatchedRow(id: string, status: "done" | "outcome_unknown"): void {
    this.dispatcher.finishBatchedRow(id, status);
  }

  resolveQueuedReport(
    row: Message,
    status: "done" | "error" | "outcome_unknown",
    errorMessage?: string,
  ): void {
    this.dispatcher.resolveQueuedReport(row, status, errorMessage);
  }

  recoveryAvailability(agentId: string): "unavailable" | "blocked" | "ready" {
    return this.dispatcher.recoveryAvailability(agentId);
  }

  startRecovery(
    agentId: string,
    reportId: string,
    text: string,
    recovery: NonNullable<PromptEnvelope["recovery"]>,
  ): void {
    this.dispatcher.startRecovery(agentId, reportId, text, recovery);
  }

  ensureReportQueued(
    id: string,
    agentId: string,
    envelope: PromptEnvelope,
    from: MessageOrigin,
    content: string,
  ): Message {
    return this.dispatcher.ensureReportQueued(id, agentId, envelope, from, content);
  }

  settleStartingOnRestore(): void {
    this.dispatcher.settleStartingOnRestore();
  }

  settlePlainDispatchingOnRestore(): void {
    this.dispatcher.settlePlainDispatchingOnRestore();
  }

  recoverDispatchingReport(
    msg: Message,
    commit: (settle: () => void) => Promise<void>,
    probe = true,
  ): Promise<void> {
    return this.dispatcher.recoverDispatchingReport(msg, commit, probe);
  }

  private sessionStorage(): Partial<SessionConfig> {
    return { ...this.storage, workspaceId: this.id, normalizedCwd: this.normalizedCwd };
  }

  get hasPendingDialogs(): boolean {
    return this.pendingDialogs.size > 0;
  }

  getExtensionUi(): ExtensionUiSnapshot[] {
    return [...this.agents.values()].flatMap((entry) =>
      entry.extensionUi ? [entry.extensionUi] : [],
    );
  }

  getPendingDialogs(): UiDialogRequest[] {
    return [...this.pendingDialogs.values()];
  }

  respondToUiDialog(
    agentId: string,
    generation: number,
    requestId: string,
    response: UiDialogResponse,
  ) {
    if (!this.pendingDialogs.has(dialogKey(agentId, generation, requestId))) return "not_found";
    return (
      this.agents.get(agentId)?.session.respondToUiDialog?.(requestId, response) ?? "not_found"
    );
  }

  async seal(): Promise<void> {
    this.disposed = true;
    this.dispatcher.seal();
    await Promise.allSettled(
      [...this.agents].map(async ([agentId, entry]) => {
        await this.releaseSession(agentId, entry);
        this.finalizeAbort(entry, true);
      }),
    );
    this.cb?.onSaveNow?.();
  }

  hasQueuedFor(agentId: string): boolean {
    return this.dispatcher.hasQueuedFor(agentId);
  }

  dequeueNext(agentId: string): void {
    this.dispatcher.dequeueNext(agentId);
  }

  pauseAgent(agentId: string, until: number, retry = false): void {
    this.dispatcher.pauseAgent(agentId, until, retry);
  }

  endPause(agentId: string): void {
    this.dispatcher.endPause(agentId);
  }

  retryLast(agentId: string): boolean {
    return this.dispatcher.retryLast(agentId);
  }

  postSystemMessage(content: string): void {
    this.pushSystemMessage(content);
  }

  promoteQueuedToCurrentTurn(messageId: string, expectedTurnId: string): boolean {
    return this.dispatcher.promoteQueuedToCurrentTurn(messageId, expectedTurnId);
  }

  cancelQueued(messageId: string, evenSteered = false): boolean {
    return this.dispatcher.cancelQueued(messageId, evenSteered);
  }

  async forwardMessage(messageId: string, targetAgentId: string): Promise<void> {
    this.dispatcher.assertWritable();
    const original = this.messages.find((m) => m.id === messageId);
    if (!original || !original.content) throw new Error("Message not found");

    const author = this.authorOf(original);

    const agent = this.resolveAgent(targetAgentId);
    if (!agent) throw new Error("Target agent not found");

    const forwardRef = makeForwardRef(messageId, author, original.content);

    const prompt = `[Forwarded message from ${author.name}]:\n\n${original.content}`;
    await this.dispatcher.admitForward(agent, prompt, forwardRef);
  }

  cancelSubagent(agentId: string, taskId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry) throw new Error(`Agent not found: ${agentId}`);
    if (!entry.session.stopTask) throw new Error("This backend does not support stopping tasks");
    return entry.session.stopTask(taskId);
  }

  isNetworkWaiting(agentId: string): boolean {
    return this.agents.get(agentId)?.networkWaiting ?? false;
  }

  // Recovery is stoppable, but is not a running turn and does not hold dispatch.
  setNetworkWaiting(agentId: string, waiting: boolean): void {
    const entry = this.agents.get(agentId);
    if (!entry || this.isNetworkWaiting(agentId) === waiting) return;
    entry.networkWaiting = waiting;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
  }

  abortAgent(agentId: string): void {
    this.dispatcher.cancelDiscussion({ skipAgentId: agentId });
    this.abortAgentTurn(agentId);
  }

  private abortAgentTurn(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.cb?.onLeadStop?.(this, agentId);
    this.abortEntry(entry, "user", agentId);
    if (this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
  }

  abortAll(by: "user" | "restart" | "lead" = "user"): void {
    this.dispatcher.cancelDiscussion({
      cancelDrafts: by !== "restart",
      stopActive: false,
    });
    if (by === "user") this.cb?.onLeadStop?.(this);
    for (const entry of this.agents.values()) this.abortEntry(entry, by);
    if (by === "user" && this.projectLink?.role === "worker") this.cb?.onSaveNow?.();
  }

  private abortEntry(
    entry: AgentEntry,
    by: NonNullable<TurnInput["stopped"]>,
    agentId?: string,
  ): void {
    const busy = this.hasWork(entry);
    if (by !== "restart")
      this.dispatcher.cancelOpeningPrompt(
        entry,
        by === "lead" ? "Cancelled by project lead" : "Cancelled by user",
      );
    if (by === "user") this.dispatcher.dropQueuedLeadFor(agentId ?? entry.info.id);
    if (busy && entry.input) entry.input.stopped = by;
    entry.session.abort();
    this.finalizeAbort(entry, busy, by);
  }

  // A turn, background task or wake-up that a stop would cut short.
  private hasWork(entry: AgentEntry): boolean {
    return (
      !!entry.openingPrompt ||
      entry.currentMsg?.status === "streaming" ||
      this.agentState(entry) !== "idle"
    );
  }

  // Stop the running turns and nothing else: background tasks and pending
  // wake-ups go on. A Stop the backend cannot take as an interrupt stops by
  // abort: a second one while the first is unanswered (the SDK's request has
  // no timeout), or one while the process is still starting.
  async interruptAgent(agentId: string): Promise<void> {
    this.dispatcher.cancelDiscussion({ skipAgentId: agentId });
    await this.interruptAgentTurn(agentId);
  }

  private async interruptAgentTurn(agentId: string): Promise<void> {
    const entry = this.agents.get(agentId);
    if (!entry) return;
    this.cb?.onLeadStop?.(this, agentId);
    this.dispatcher.dropRetry(entry);
    const session = entry.session;
    if (
      !session.interrupt ||
      session.interruptPending ||
      (entry.openingPrompt && (!session.isRunning || !entry.openingPrompt.writeClaimed))
    ) {
      this.abortAgentTurn(agentId);
      return;
    }
    this.settleStale(entry);
    const inputBefore = entry.input;
    const msgBefore = entry.currentMsg?.id;
    if (this.projectLink?.role === "worker") {
      // Codex can return unread steers before its interrupted result, and
      // Pi can stop before producing any result. Fence both before the call.
      this.dispatcher.dropQueuedLeadFor(agentId);
      entry.pendingTurnFailures = undefined;
      if (session.isRunning && inputBefore) inputBefore.stopped = "user";
      this.cb?.onSaveNow?.();
    }
    if (
      session.isRunning &&
      !(await session.interrupt()) &&
      session.isRunning &&
      entry.input === inputBefore &&
      entry.currentMsg?.id === msgBefore
    ) {
      this.abortAgentTurn(agentId);
    }
  }

  async interruptAll(): Promise<void> {
    this.dispatcher.cancelDiscussion({ stopActive: false });
    await Promise.all([...this.agents.keys()].map((id) => this.interruptAgentTurn(id)));
  }

  private stopRoomTurn(entry: AgentEntry): void {
    const discussion = entry.discussionTurn;
    const opening = entry.openingPrompt;
    const { session, input } = entry;
    if (input) input.stopped = "user";
    const abort = () => {
      if (entry.discussionTurn !== discussion || entry.input !== input) return;
      this.dispatcher.cancelOpeningPrompt(entry, "Peer discussion cancelled");
      session.abort();
      this.finalizeAbort(entry, true);
    };
    if (!session.interrupt || (opening && (!session.isRunning || !opening.writeClaimed))) {
      abort();
    } else if (!session.interruptPending) {
      void session.interrupt().then((confirmed) => {
        if (!confirmed) abort();
      }, abort);
    }
  }

  // Drops an agent's pending wake-up; null once dropped, else why not.
  cancelWake(agentId: string): string | null {
    const entry = this.agents.get(agentId);
    if (!entry?.session.cancelWake) return "No wake-up to cancel";
    const refused = entry.session.cancelWake();
    if (refused) return refused;
    if (entry.input) entry.input.stopped = "user";
    entry.pendingTurnFailures = undefined;
    this.cb?.onAgentUpdated?.(this.id, this.agentInfo(entry), true);
    return null;
  }

  private finalizeAbort(
    entry: AgentEntry,
    busy: boolean,
    by: "user" | "restart" | "lead" = "user",
  ): void {
    if (busy && entry.input) entry.input.stopped = by;
    entry.discussionTurn = undefined;
    this.dispatcher.clearSteeringContext(entry);
    if (by !== "restart") {
      entry.pendingTurnFailures = undefined;
      this.dispatcher.dropRetry(entry);
    }
    if (entry.currentMsg && entry.currentMsg.status === "streaming") {
      entry.currentMsg.content = withInterrupted(entry.currentMsg.content);
      this.settle(entry.currentMsg);
    }
    entry.currentMsg = null;
    this.settleStale(entry);
    this.endedTurn(entry);
    setTimeout(() => this.dequeueNext(entry.info.id), 0);
  }

  clearContext(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    if (this.dispatcher.dispatchHeld(entry)) return false;
    if (this.hasWork(entry) && entry.input) entry.input.stopped = "user";
    entry.roomCursor = undefined;
    entry.pendingTurnFailures = undefined;
    this.dispatcher.dropRetry(entry);
    if (entry.session.resetContext) entry.session.resetContext();
    else {
      entry.session.abort();
      entry.session.sessionId = null;
    }
    entry.session.usage = emptyUsage();
    this.settleStale(entry);
    this.updateLastContext(entry, undefined);
    this.pushSystemMessage(`${entry.info.avatar} **${entry.info.name}** context cleared`, {
      agentId,
    });
    return true;
  }

  private agentState(a: AgentEntry): RunState {
    return a.runState ?? a.session.runState ?? (a.session.isRunning ? "working" : "idle");
  }

  agentInfo(a: AgentEntry): AgentRuntimeInfo {
    const state = a.session.getState();
    const context = this.lastContext(a);
    const effectiveEffort = a.session.effectiveEffort;
    return {
      ...a.info,
      steerTurnId: this.dispatcher.steerTurnId(a),
      ...definedFields({
        canSwitchBackend: this.canSwitchBackend(a, state),
        busy: a.session.isRunning || !!a.openingPrompt,
        networkWaiting: a.networkWaiting ?? false,
        retryPending: a.retryPending ?? false,
        state: this.agentState(a),
        activity: a.activity ?? null,
        lastStreamAt: a.lastStreamAt ?? undefined,
        retryLabel: a.retryLabel || undefined,
        effort: state.config.effort ?? null,
        effectiveEffort: effectiveEffort || undefined,
        effortLevels: this.effortLevels(a, a.info.model) ?? [],
        fast: Boolean(state.config.fast),
        backgroundTasks: a.session.backgroundTaskList ?? [],
        context,
        wake: a.session.wake ?? null,
      }),
    };
  }

  // Undefined hides occupancy for fresh, cleared, and archived histories.
  // Null is an explicitly unknown backend boundary: both it and compaction
  // stop the search so older occupancy never resurfaces.
  private lastContext(a: AgentEntry): ContextUsage | null | undefined {
    if (this.isArchived || !this.messagesLoaded) return undefined;
    if (a.hasCachedContext) return a.lastContext;
    let found: ContextUsage | null | undefined;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.agentId !== a.info.id) continue;
      // Older clear markers carried context: null. They mean absent, not an
      // unknown turn boundary, regardless of what older messages recorded.
      if (isContextClearedMessage(m)) break;
      if (m.context !== undefined) {
        found = m.context;
        break;
      }
      if (isCompactedMessage(m)) {
        found = null;
        break;
      }
    }
    a.lastContext = found;
    a.hasCachedContext = true;
    return found;
  }

  getInfo(includeMessages = true): WorkspaceInfo {
    return {
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      git: this.git,
      pr: this.pr,
      agents: [...this.agents.values()].map((a) => this.agentInfo(a)),
      messages: includeMessages ? this.messages : [],
      createdAt: this.createdAt,
      lastMessageAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      ...(this.projectLink && { projectLink: this.projectLink }),
      unread: this.unseen,
      lastResult: this.lastResult,
      queued: this.hasQueuedInput,
    };
  }

  get hasQueuedInput(): boolean {
    return this.messages.some((m) => m.kind === "user" && m.status === "queued");
  }

  getMessages(): Message[] {
    return this.messages;
  }

  getState(): WorkspaceState {
    return definedFields({
      id: this.id,
      name: this.name,
      project: this.project,
      hostId: this.hostId,
      cwd: this.cwd,
      normalizedCwd: this.normalizedCwd,
      leadOutage: this.leadOutage ?? undefined,
      ...(this.dispatcher.roomClock && { roomClock: this.dispatcher.roomClock }),
      agents: [...this.agents.values()].map((a) => {
        return {
          ...a.info,
          session: a.session.getState(),
          ...(a.delivered && {
            delivered: { ...a.delivered, ...(a.input !== a.delivered && { since: true }) },
          }),
          ...(a.pendingTurnFailures?.length && { pendingTurnFailures: a.pendingTurnFailures }),
          ...(a.retryPending && { pausedUntil: a.pausedUntil, lastEnvelope: a.lastEnvelope }),
          ...(a.roomCursor && { roomCursor: a.roomCursor }),
        };
      }),
      messages: this.messagesLoaded ? this.messages.map(withoutLiveTiming) : undefined,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      archivedAt: this.archivedAt,
      projectLink: this.projectLink ?? undefined,
      attention: {
        unread: this.unseen,
        lastResult: this.lastResult,
        awaitsUser: this.projectedAwaitsUser,
      },
    });
  }

  static fromState(
    state: WorkspaceState,
    hostRegistry: HostRegistry,
    cb?: WorkspaceCallbacks,
    storage?: { dataDir: string; uploadsDir: string },
  ): Workspace {
    const hostId = state.hostId || "local";
    const ws = new Workspace(
      state.id,
      state.name,
      state.project,
      hostId,
      state.cwd,
      hostRegistry,
      cb,
      storage,
      state.normalizedCwd,
    );
    ws.createdAt = state.createdAt;
    ws.archivedAt = state.archivedAt ?? null;
    ws.projectLink = state.projectLink;
    ws.leadOutage = state.leadOutage;
    ws.dispatcher.roomClock = state.roomClock ?? 0;
    // Old unread counts included input, placeholders, and system messages.
    ws.unseen = state.attention?.unread ?? 0;
    ws.lastResult = state.attention?.lastResult;
    ws.projectedAwaitsUser = state.attention?.awaitsUser ?? false;
    // No messages: the history could not be read, and a save must not
    // write an empty one over it.
    ws.messagesLoaded = state.messages !== undefined;
    const cut = new Set<string>();
    const activeTasks = new Map(state.agents.map((a) => [a.id, activeSubagentTaskIds(a.session)]));
    ws.messages = (state.messages ?? []).map((m) => {
      const msg = {
        ...m,
        kind: m.kind ?? (m.agentId === null ? "user" : "agent"),
        status: m.status === "streaming" ? ("done" as MessageStatus) : m.status,
      };
      // A Pi reservation before its boundary is safe to release. Once either
      // backend crossed the durable write fence, restore settles it as unknown.
      if (msg.steering) {
        // Older Codex caches persisted manual turn/steer as queued rather than dispatching.
        if (
          !msg.from &&
          msg.status === "queued" &&
          state.agents.find((a) => a.id === msg.queuedFor)?.session.config.backend === "codex"
        )
          msg.status = "dispatching";
        delete msg.steering;
        ws.changed.add(m.id);
      }
      // Cut off by a server restart or crash mid-turn.
      if (m.status === "streaming") {
        msg.content = withInterrupted(m.content);
        ws.changed.add(m.id);
        cut.add(m.id);
      }
      if (restoreMessage(msg, activeTasks.get(msg.agentId ?? ""))) ws.touch([msg.id]);
      return msg;
    });
    ws.dispatcher.restoreQueue(new Set(state.agents.map((a) => a.id)));
    const lastMsg = ws.messages[ws.messages.length - 1];
    ws.lastActivityAt = Math.max(
      state.lastActivityAt ?? 0,
      lastMsg?.timestamp ?? 0,
      state.createdAt,
    );

    const host = hostRegistry.get(hostId) ?? hostRegistry.getDefault()!;
    for (const agentState of state.agents) {
      const session = host.restoreSession(agentState.id, {
        ...agentState.session,
        config: { ...agentState.session.config, ...ws.sessionStorage() },
      });
      const legacyPrompt = (agentState as AgentState & { lastPrompt?: string }).lastPrompt;
      const handler = ws.attachSession(agentState.id, session);
      const entry = ws.makeAgentEntry(
        {
          id: agentState.id,
          name: agentState.name,
          model: agentState.model,
          avatar: agentState.avatar,
          color: agentState.color,
          isDefault: agentState.isDefault,
          account: agentState.account,
        },
        session,
        handler,
      );
      entry.pausedUntil = agentState.pausedUntil;
      entry.lastEnvelope =
        agentState.lastEnvelope ??
        (legacyPrompt != null ? { inputId: genId("input"), text: legacyPrompt } : undefined);
      entry.retryPending = agentState.pausedUntil !== undefined;
      entry.pendingTurnFailures = agentState.pendingTurnFailures;
      entry.roomCursor = agentState.roomCursor;
      ws.agents.set(agentState.id, entry);
      if (agentState.delivered) {
        const { since, waiting, ...delivered } = agentState.delivered;
        if (!delivered.stopped && (waiting || cut.has(delivered.replies.at(-1)!))) {
          delivered.stopped = "restart";
        }
        entry.delivered = delivered;
        if (!since) entry.input = delivered;
      }
    }

    return ws;
  }
}

function dialogKey(agentId: string, generation: number, requestId: string): string {
  return `${agentId}:${generation}:${requestId}`;
}

function activeSubagentTaskIds(session: SessionState): Set<string> {
  return new Set(session.asyncTasks?.map((task) => task.taskId));
}

function restoreMessage(
  msg: Message & { queuedPrompt?: string },
  activeTasks?: ReadonlySet<string>,
): boolean {
  clearLiveTiming(msg);
  if (msg.events) normalizeEvents(msg.events, activeTasks);
  if (msg.queuedPrompt === undefined) return false;
  msg.queuedEnvelope ??= { inputId: msg.id, text: msg.queuedPrompt };
  delete msg.queuedPrompt;
  return true;
}

// The model answered in the reply: text, thinking or a tool call, not just
// the notices and retry banners of a turn the API refused.
function answered(msg: Message, content = msg.content): boolean {
  const output = ["thinking", "tool_use", "subagent_start"];
  return !!content.trim() || !!msg.events?.some((e) => output.includes(e.kind));
}

// A plan or preamble before the last tool call is not the turn's conclusion.
function concludingText(msg: Message): boolean {
  return !!conclusionOf(msg);
}

function lastThinking(events: StreamEvent[]): StreamEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].kind === "thinking") return events[i];
  return undefined;
}

const NO_ACTIVE_SESSION = "No active session — send a message first to start a session.";
const NO_ACTIVE_SESSION_ZH = "当前没有活跃会话——请先发送一条消息以启动会话。";

function noActiveSession(zh: boolean): string {
  return zh ? NO_ACTIVE_SESSION_ZH : NO_ACTIVE_SESSION;
}

function isLegacyLocalCommandReply(input: Message | undefined, reply: Message): boolean {
  if (
    input?.kind !== "user" ||
    input.from ||
    input.status !== "done" ||
    reply.status !== "done" ||
    !reply.turnId ||
    reply.events?.length !== 0
  )
    return false;
  const prompt = input.content.replace(/(?:^|\s)@\S+\s*/, " ").trim();
  const hasArgs = (name: string) => prompt === name || prompt.startsWith(`${name} `);
  // Older local commands wrote adjacent user/reply pairs with no localCommand marker.
  if (hasArgs("/model"))
    return /^\*\*.*\*\* (?:runs on|already runs on|moves from|cannot move to|cannot switch models)\b/.test(
      reply.content,
    );
  if (hasArgs("/effort"))
    return /^(?:Effort (?:levels for|for)|Invalid effort level|\*\*[^\n]+(?:does not support|\nEffort:))/.test(
      reply.content,
    );
  if (hasArgs("/fast"))
    return /^(?:Fast mode for|Usage: `\/fast|\*\*.*\*\* .*does not support fast mode)/.test(
      reply.content,
    );
  if (prompt === "/usage" || prompt === "/cost")
    return reply.content.startsWith("## Session Usage") || reply.content === NO_ACTIVE_SESSION;
  if (prompt === "/context")
    return reply.content.startsWith("## Context Usage") || reply.content === NO_ACTIVE_SESSION;
  return hasArgs("/goal") && reply.content === "/goal is disabled.";
}

function formatUsageInfo(data: Record<string, unknown>, zh = false): string {
  const lines: string[] = [zh ? "## 会话用量" : "## Session Usage"];

  const session = data.session as Record<string, unknown> | undefined;
  if (session) {
    const cost = session.total_cost_usd as number | undefined;
    if (cost != null) {
      lines.push(
        zh ? `**会话费用：** $${cost.toFixed(4)}` : `**Session cost:** $${cost.toFixed(4)}`,
      );
    }
    const dur = session.total_duration_ms as number | undefined;
    if (dur != null) {
      lines.push(
        zh ? `**耗时：** ${Math.round(dur / 1000)} 秒` : `**Duration:** ${Math.round(dur / 1000)}s`,
      );
    }
    const added = session.total_lines_added as number | undefined;
    const removed = session.total_lines_removed as number | undefined;
    if (added != null || removed != null) {
      lines.push(
        zh
          ? `**代码行数：** +${added ?? 0} / -${removed ?? 0}`
          : `**Lines:** +${added ?? 0} / -${removed ?? 0}`,
      );
    }
  }

  const sub = data.subscription_type as string | undefined;
  if (sub) lines.push(zh ? `**订阅计划：** ${sub}` : `**Plan:** ${sub}`);

  const rl = data.rate_limits as Record<string, unknown> | undefined;
  if (rl) {
    lines.push("", zh ? "### 速率限制" : "### Rate Limits");
    for (const key of ["five_hour", "seven_day"] as const) {
      const w = rl[key] as Record<string, unknown> | undefined;
      if (!w) continue;
      const util = w.utilization as number;
      const resets = w.resets_at as string | undefined;
      const label = key === "five_hour" ? (zh ? "5 小时" : "5-hour") : zh ? "7 天" : "7-day";
      const bar = renderBar(util);
      const resetStr = resets
        ? zh
          ? `（${new Date(resets).toLocaleTimeString()} 重置）`
          : ` (resets ${new Date(resets).toLocaleTimeString()})`
        : "";
      lines.push(
        zh
          ? `**${label}：** ${bar} ${util.toFixed(1)}%${resetStr}`
          : `**${label}:** ${bar} ${util.toFixed(1)}%${resetStr}`,
      );
    }
  }

  return lines.join("\n");
}

function formatContextUsage(
  context: ContextUsage | null | undefined,
  model: string,
  zh: boolean,
): string {
  const lines = zh
    ? ["## 上下文占用", `**模型：** ${model}`]
    : ["## Context Usage", `**Model:** ${model}`];
  if (context === undefined)
    return [...lines, zh ? "**占用：** 空" : "**Occupancy:** Empty"].join("\n");
  if (context === null)
    return [...lines, zh ? "**占用：** 未知" : "**Occupancy:** Unknown"].join("\n");
  const { tokens, window, estimated } = context;
  const pct = (tokens / window) * 100;
  lines.push(
    `${zh ? `**Tokens${estimated ? "（估算）" : ""}：**` : `**Tokens${estimated ? " (estimate)" : ""}:**`} ${(tokens / 1000).toFixed(1)}k / ${(window / 1000).toFixed(1)}k ${renderBar(pct)} ${pct.toFixed(1)}%`,
  );
  return lines.join("\n");
}

function renderBar(pct: number): string {
  const filled = Math.max(0, Math.min(20, Math.round(pct / 5)));
  return "█".repeat(filled) + "░".repeat(20 - filled);
}

// A turn the user stopped keeps what it said, marked.
function withInterrupted(content: string): string {
  return content ? `${content}\n\n*\\[interrupted\\]*` : "*\\[interrupted\\]*";
}

function isContextClearedMessage(msg: Message): boolean {
  return msg.kind === "system" && msg.content.endsWith(" context cleared");
}

function isCompactedEvent(event: StreamEvent): boolean {
  return event.kind === "compact" && /^Context compacted\b/.test(event.content);
}

function isCompactedMessage(msg: Message): boolean {
  return Boolean(msg.events?.some(isCompactedEvent));
}
