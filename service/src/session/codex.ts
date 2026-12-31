import { codexRolloutBinding } from "../storage/host-paths";
import { z } from "zod";
import { READ_ONLY_ADVISOR_INSTRUCTIONS } from "../../../shared/aside";
import { estimatedContext } from "../../../shared/context-usage";
import { TurnOutputSpeed, type OutputSpeed } from "../../../shared/output-speed";
import {
  codexContextWindow,
  codexFastTier,
  codexModelId,
  defaultEffortForModel,
} from "../config/presets";
import { DEFAULT_IDLE_RETIRE_SECONDS } from "../config/config";
import type {
  BackendRetireReason,
  BackendSessionEvents,
  ManagedBackend,
} from "./backend-lifecycle";
import {
  legacyPanelNames,
  panelContext,
  panelInvocation,
  panelInvoke,
  resumedPanelInstructions,
} from "./codex-panel";
import { CodexObservation, type UsageThreadModel } from "./codex-observation";
import {
  codexProcessEnv,
  probeCodexAccount,
  probeCodexRateLimits,
  type CodexAuthState,
  type CodexAuthStatus,
} from "./codex-probe";
import {
  CodexStreamProjector,
  PANEL_NAMESPACE,
  codexTerminalError,
  windowType,
} from "./codex-projection";
import { CodexRecovery, RECOVERY_REJECTED, type RecoveryTurnStart } from "./codex-recovery";
import {
  AppServerClient,
  RpcRequestError,
  spawnAppServer,
  type CodexThread,
  type CodexTurn,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type RateLimitSnapshot,
  type RateLimitWindow,
  type ThreadItem,
  type ThreadTokenUsage,
  type Transport,
  type TurnError,
} from "./codex-rpc";
import { applyNonInteractiveGitEnv } from "./git-env";
import { applyBrowserBridgeEnv } from "./browser-env";
import { CODEX_CAPABILITIES, CODEX_COMPACT_ARGS_ERROR, hasCompactArguments } from "./handle";
import { parsePanelToolArgs } from "./panel-dispatch";
import { panelToolJsonSchema } from "./panel-schema";
import type { PanelToolset, MemoryPlan, MemoryRequest } from "./panel-tools";
import { QuestionDialogs, questionTool } from "./questions";
import { HostSessionBase } from "./session-base";
import {
  type ContextUsage,
  type InputTrigger,
  type NoticeLevel,
  type PromptEnvelope,
  type RunState,
  type SendHooks,
  type SendReceipt,
  type SessionConfig,
  type SessionState,
  type StreamEvent,
  type UiDialogResponder,
  type UiDialogResponse,
} from "./types";
import { isTokenCount, type UsageRecorder } from "./usage-observation";

export { codexProcessEnv, type CodexAuthState, type CodexAuthStatus };

// The panel's tools reach Codex as client-defined tools of this namespace,
// declared when the thread starts (the thread keeps them across resumes;
// snap fixture codex/session-lifecycle) and answered here. A subagent's thread does not
// get them (codex/tools), so nothing needs refusing to subagents.
const questionGuidance =
  "In YAAT, use panel.ask_questions when the next step needs a user decision or authorization. Do not use request_user_input_async: YAAT renders it as plain chat text which subsequent tool steps can bury. If functions.exec yields, wait on the same cell until the answer arrives. Do not repeat the question or take dependent actions without an answer. If the tool is unavailable, ask clearly in plain text and end the turn. Optional clarifications may stay in plain text.";

// Older sessions could declare direct tools with or without panelToolsDeclared.
// Only an explicit gateway declaration proves subsequent grants can be routed.
type CodexSessionState = SessionState & { panelGateway?: true };

type OpenThreadResponse = UsageThreadModel & { thread: CodexThread };

// Codex has one slot for each delivery, regardless of Pi's layout setting.
function memoryText(plan?: MemoryPlan) {
  return plan && [plan.prefix, plan.tail].filter(Boolean).join("\n\n");
}

// "no rollout found for thread id …" (codex 0.153): the thread is gone from
// ~/.codex/sessions.
const THREAD_GONE = /no rollout found|thread not found/i;

// "Selected model is at capacity" fails the turn at once, often after work
// was done, and passes in minutes. The prompt is in the thread by then (its
// rollout records it before the model is asked), so a retry asks to carry on
// rather than sending it again.
const CAPACITY_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const CAPACITY_CONTINUE = [
  "Continue from where you left off.",
  "The previous turn was interrupted because the selected model was at capacity.",
  "Inspect the current conversation and workspace state, preserve completed work, and do not repeat commands or edits that already succeeded.",
].join(" ");

const CODEX_TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
  "sleep",
  "collabAgentToolCall",
]);

// Cohesive turn-scoped state: created on beginTurn and discarded on endTurn so
// no turnId, interrupt flag, timer, or waiter can leak across turns.
class CodexActiveTurn {
  readonly startedAt = Date.now();
  readonly compactionItems = new Set<string>();
  panelNames?: Set<string>;
  readonly toolAbort = new AbortController();
  readonly speed = new TurnOutputSpeed();
  private stepStartAt?: number;
  private firstDeltaAt?: number;
  private readonly modelItemIds = new Set<string>();
  private readonly activeStepTools = new Set<string>();
  private pauseStartedAt?: number;
  private pausedBeforeFirstDeltaMs = 0;
  private pausedAfterFirstDeltaMs = 0;
  turnId: string | null = null;
  // Codex announced the turn (turn/started): it can be interrupted.
  started = false;
  interruptRequested = false;
  interruptSent = false;
  // Steers waiting for the turn's id (turn/start not answered yet).
  private waiters: Array<() => void> = [];
  // The turn's error (an `error` notification); turn/completed follows.
  error: TurnError | null = null;
  // The panel's turn runs on in a new one of codex's once this fires.
  capacityRetry: NodeJS.Timeout | null = null;
  capacityRetries = 0;
  context: ContextUsage | null = null;

  constructor(
    public awaitingPrompt: boolean,
    public compacting: boolean,
    readonly roomDiscussion: boolean,
    public model: string | undefined,
  ) {}

  waitForTurnId(): Promise<void> {
    return new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  releaseWaiters(): void {
    for (const release of this.waiters.splice(0)) release();
  }

  cancelCapacityRetry(): void {
    clearTimeout(this.capacityRetry ?? undefined);
    this.capacityRetry = null;
  }

  resetAttempt(): void {
    this.turnId = null;
    this.compactionItems.clear();
    this.context = null;
    this.started = false;
    this.interruptSent = false;
    this.error = null;
    this.clearStep();
  }

  openStep(at: number): void {
    this.stepStartAt = at;
    this.firstDeltaAt = undefined;
    this.modelItemIds.clear();
    this.activeStepTools.clear();
    this.pauseStartedAt = this.compactionItems.size > 0 ? at : undefined;
    this.pausedBeforeFirstDeltaMs = 0;
    this.pausedAfterFirstDeltaMs = 0;
  }

  advanceIdleStepStart(at: number): void {
    if (this.modelItemIds.size === 0 && this.activeStepTools.size === 0) {
      this.openStep(at);
    }
  }

  clearStep(): void {
    this.stepStartAt = undefined;
    this.firstDeltaAt = undefined;
    this.modelItemIds.clear();
    this.activeStepTools.clear();
    this.pauseStartedAt = undefined;
    this.pausedBeforeFirstDeltaMs = 0;
    this.pausedAfterFirstDeltaMs = 0;
  }

  noteModelItemStarted(itemId: string, at: number): void {
    if (this.stepStartAt === undefined) this.openStep(at);
    if (this.activeStepTools.size > 0) {
      this.activeStepTools.clear();
      this.maybeEndPause(at);
    }
    this.modelItemIds.add(itemId);
  }

  noteModelDelta(itemId: string, delta: unknown, at: number): void {
    if (
      this.firstDeltaAt !== undefined ||
      typeof delta !== "string" ||
      !delta ||
      !this.modelItemIds.has(itemId)
    )
      return;
    if (this.pauseStartedAt !== undefined) {
      this.pausedBeforeFirstDeltaMs += Math.max(0, at - this.pauseStartedAt);
      this.pauseStartedAt = at;
    }
    this.firstDeltaAt = at;
  }

  noteToolBoundary(itemId: string, started: boolean, at: number): void {
    if (started) {
      if (this.stepStartAt === undefined) return;
      this.activeStepTools.add(itemId);
      if (this.pauseStartedAt === undefined) this.pauseStartedAt = at;
    } else if (this.activeStepTools.delete(itemId)) {
      this.maybeEndPause(at);
    }
  }

  noteCompactionBoundary(started: boolean, at: number): void {
    if (started) {
      if (this.stepStartAt !== undefined && this.pauseStartedAt === undefined) {
        this.pauseStartedAt = at;
      }
    } else {
      this.maybeEndPause(at);
      this.openStep(at);
    }
  }

  recordTokenStep(outputTokens: number, at: number): OutputSpeed | null {
    let pausedBefore = this.pausedBeforeFirstDeltaMs;
    let pausedAfter = this.pausedAfterFirstDeltaMs;
    if (this.pauseStartedAt !== undefined) {
      const openPause = Math.max(0, at - this.pauseStartedAt);
      if (this.firstDeltaAt !== undefined) pausedAfter += openPause;
      else pausedBefore += openPause;
    }
    const speed = this.speed.recordStep({
      outputTokens,
      stepStartAt: this.stepStartAt,
      firstDeltaAt: this.firstDeltaAt,
      stepEndAt: at,
      pausedBeforeFirstDeltaMs: pausedBefore,
      pausedAfterFirstDeltaMs: pausedAfter,
    });
    this.openStep(at);
    return speed;
  }

  private maybeEndPause(at: number): void {
    if (this.pauseStartedAt === undefined) return;
    if (this.activeStepTools.size > 0 || this.compactionItems.size > 0) return;
    const delta = Math.max(0, at - this.pauseStartedAt);
    if (this.firstDeltaAt !== undefined) {
      this.pausedAfterFirstDeltaMs += delta;
    } else {
      this.pausedBeforeFirstDeltaMs += delta;
    }
    this.pauseStartedAt = undefined;
  }

  cleanup(): void {
    this.toolAbort.abort();
    this.cancelCapacityRetry();
    this.turnId = null;
    this.interruptRequested = false;
    this.releaseWaiters();
  }
}

// A Codex session is one long-lived `codex app-server` (JSON-RPC over stdio,
// see codex-rpc.ts) holding one thread, started on the first message and
// resumed by thread id after a restart. A turn runs from turn/start to
// turn/completed; a message sent meanwhile is steered into it (turn/steer),
// and Stop is turn/interrupt, which leaves the process up. Frame facts are
// in the stream-debug skill; every case below has a recording in
// tests/snap/codex.
export class CodexSession extends HostSessionBase implements ManagedBackend {
  readonly capabilities = CODEX_CAPABILITIES;

  // Replaced by the tests: the connection a session opens (a recording
  // played back, an in-memory server) instead of a real app-server.
  static hooks: {
    transport?: (session: CodexSession, env: NodeJS.ProcessEnv) => Transport;
    idleTimeoutMs?: number;
    capacityRetryDelaysMs?: number[];
  } | null = null;

  private client: AppServerClient | null = null;
  private connecting: Promise<AppServerClient> | null = null;
  // What the running process was started with; a change takes effect by
  // restarting it (the thread resumes) before the next turn.
  private launched: string | null = null;
  private panelTools: PanelToolset | null = null;
  private panelToolsDeclared = false;
  private panelGateway = false;
  private legacyTools?: Set<string>;
  private refreshPanel = false;

  private turn: CodexActiveTurn | null = null;
  private lastCompacting = false;
  private nativeGoalActive = false;
  private idleTimer?: NodeJS.Timeout;
  private idleRetirement?: Promise<void>;

  private idleRetireSeconds: number;
  private idleSince: number | null = null;
  private observer: BackendSessionEvents | null = null;

  get backendLive(): boolean {
    return Boolean(this.client && !this.client.closed) || Boolean(this.connecting);
  }

  get canAutoRetire(): boolean {
    return Boolean(
      this.client &&
      !this.client.closed &&
      !this.deployBusy &&
      !this.pendingUiDialogs.length &&
      !this.nativeGoalActive &&
      !this.config.goal,
    );
  }

  get idleSinceMs(): number | null {
    return this.canAutoRetire ? this.idleSince : null;
  }

  setLifecycleObserver(observer: BackendSessionEvents | null): void {
    this.observer = observer;
  }

  setIdleRetireSeconds(seconds: number): void {
    this.idleRetireSeconds = seconds;
    this.scheduleIdleRetirement();
  }

  private refreshIdleState(): void {
    const previous = this.idleSince;
    this.idleSince = this.canAutoRetire ? (previous ?? Date.now()) : null;
    if (previous === this.idleSince) return;
    this.scheduleIdleRetirement();
    this.observer?.onStateChange();
  }

  private clearIdleTimer(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private scheduleIdleRetirement(): void {
    this.clearIdleTimer();
    const timeoutMs = CodexSession.hooks?.idleTimeoutMs ?? this.idleRetireSeconds * 1000;
    const since = this.idleSinceMs;
    if (timeoutMs <= 0 || since === null) return;
    const remaining = Math.max(1, timeoutMs - (Date.now() - since));
    this.idleTimer = setTimeout(() => {
      void this.tryAutoRetire("idle_ttl").catch((error: unknown) => {
        console.warn("[codex] automatic idle retirement failed:", error);
      });
    }, remaining).unref();
  }

  async tryAutoRetire(reason: "idle_ttl" | "lru_cap"): Promise<boolean> {
    if (!this.canAutoRetire || !this.client) {
      this.scheduleIdleRetirement();
      return false;
    }
    await this.retireClient(this.client, reason);
    return true;
  }

  private hasActiveBackgroundWork(client: AppServerClient): boolean {
    return Boolean(
      client.hasPendingRequests || this.panelCalls || this.projector.hasActiveProcessActivity,
    );
  }

  private hasActiveClientWork(client: AppServerClient): boolean {
    return Boolean(this.turn || this.connecting || this.hasActiveBackgroundWork(client));
  }

  private retireClient(client: AppServerClient, reason: BackendRetireReason): Promise<void> {
    const idleMs = Math.max(0, Date.now() - (this.idleSince ?? Date.now()));
    this.clearIdleTimer();
    let detached = false;
    const task = Promise.resolve().then(async () => {
      try {
        await client.retireProcess();
      } catch (error) {
        if (reason === "deploy") {
          // retireOnEof ends stdin before waiting; tear down an idle half-dead process
          // so subsequent seal retries and user turns do not wedge, while keeping active
          // unsolicited work intact and still failing this seal attempt closed.
          if (client === this.client && !this.hasActiveClientWork(client)) {
            this.closeProcess();
            detached = true;
          } else if (client !== this.client) {
            detached = true;
          }
          throw error;
        }
        if (client === this.client) {
          if (this.turn) this.failTurn("Codex closed during idle retirement");
          this.closeProcess();
        }
      } finally {
        this.idleRetirement = undefined;
        this.refreshIdleState();
        if (detached) this.observer?.onClose();
      }
      this.observer?.onRetire({ reason, idleMs });
    });
    this.idleRetirement = task.catch(() => undefined);
    this.refreshIdleState();
    return task;
  }

  private panelCalls = 0;
  private readonly retiring = new Set<Promise<void>>();
  private questionInterrupt?: Promise<void>;
  private readonly questions = new QuestionDialogs(
    () => ({
      workspaceId: this.config.workspaceId ?? "",
      agentId: this.config.agentId ?? "",
      processGeneration: this.generation,
    }),
    (e, r, reason) => this.emit(e, r, reason),
  );

  private readonly recovery = new CodexRecovery();
  private readonly projector = new CodexStreamProjector(
    (event) => {
      this.emitEvent(event);
      if (event.kind === "subagent_start" || event.kind === "subagent_done") {
        this.syncRunState();
        this.emit("backgroundTasks");
      }
    },
    (name) => this.allowedPanelTools().find((t) => t.name === name),
    () => {
      this.syncRunState();
      this.emit("backgroundTasks");
    },
  );
  private readonly steers = new Map<
    string,
    { turnId: string; manual: boolean; resolve(taken: boolean): void }
  >();
  private codexRollout?: string;
  private context: ContextUsage | null = null;
  private rateLimits: RateLimitSnapshot | null = null;
  // Codex repeats a warning on every turn (a model without metadata): each
  // is shown once.
  private readonly warned = new Set<string>();
  private readonly seenUsageCheckpoints = new Set<string>();

  private readonly observation: CodexObservation;
  private readonly sessionEnv?: () => Record<string, string>;

  constructor(
    public config: SessionConfig,
    usageRecorder?: UsageRecorder,
    sessionEnv?: () => Record<string, string>,
  ) {
    super();
    this.sessionEnv = sessionEnv;
    this.idleRetireSeconds = config.idleRetireSeconds ?? DEFAULT_IDLE_RETIRE_SECONDS;
    this.observation = new CodexObservation(config, usageRecorder, (turnId) =>
      this.matchesTurn(turnId),
    );
    this.initSyncedState();
  }

  get pendingUiDialogs() {
    return this.questions.requests;
  }

  async respondToUiDialog(
    id: string,
    response: UiDialogResponse,
    actor: UiDialogResponder = "user",
  ) {
    if (actor !== "user") return "forbidden";
    // A reply racing Stop waits for the interrupt decision. A failed interrupt
    // leaves the original request open, while an accepted one invalidates it.
    if (this.questionInterrupt) await this.questionInterrupt;
    return this.questions.respond(id, response, actor);
  }

  get effectiveModel() {
    return this.turn?.model ?? this.config.model;
  }

  get isRunning(): boolean {
    return this.turn !== null;
  }

  get isCompacting(): boolean {
    return Boolean(this.turn && (this.turn.compacting || this.turn.compactionItems.size > 0));
  }

  private syncCompacting(): void {
    const compacting = this.isCompacting;
    if (compacting === this.lastCompacting) return;
    this.lastCompacting = compacting;
    this.emit("compaction_changed");
  }

  get runState(): RunState {
    return this.turn !== null
      ? "working"
      : this.projector.hasActiveBackgroundTasks
        ? "waiting"
        : "idle";
  }

  get backgroundTaskList() {
    return this.projector.backgroundTaskList;
  }

  get effectiveEffort(): string | null {
    return (
      this.config.effort ?? (this.config.model ? defaultEffortForModel(this.config.model) : null)
    );
  }

  get canSteer(): boolean {
    return !this.turn?.capacityRetry;
  }

  get steerTurnId(): string | null {
    const turn = this.turn;
    return turn &&
      this.client &&
      !this.client.closed &&
      !turn.interruptRequested &&
      !turn.compacting &&
      !turn.compactionItems.size &&
      !turn.capacityRetry
      ? turn.turnId
      : null;
  }

  get interruptPending(): boolean {
    return !!this.turn?.interruptRequested;
  }

  // Effort, model and Fast are turn/start parameters: they apply from the
  // next turn without touching the process.
  setEffort(level: string): void {
    this.config.effort = level;
  }

  setFastMode(on: boolean): void {
    this.config.fast = on || undefined;
  }

  private globalFastActive?: () => boolean;

  setGlobalFastSource(active: () => boolean): void {
    this.globalFastActive = active;
  }

  setModel(model: string, effort: string | undefined, fast: boolean): void {
    this.config.model = model;
    this.config.effort = effort;
    this.config.fast = fast || undefined;
  }

  // /goal records the user's objective, not whether Codex accepted or is pursuing it.
  get goalActive(): boolean {
    return this.nativeGoalActive;
  }

  private setNativeGoalActive(active: boolean): void {
    if (active === this.nativeGoalActive) return;
    this.nativeGoalActive = active;
    this.refreshIdleState();
    this.emit("goalState", this.nativeGoalActive);
  }

  setGoal(goal: string | null): void {
    this.config.goal = goal ?? undefined;
    this.refreshIdleState();
  }

  // Revocations take effect at call time. New grants and role instructions
  // travel with the next turn, without recycling a live app-server.
  setPanelTools(tools: PanelToolset | null): void {
    this.panelTools = tools;
    if (this.sessionId || this.client) this.refreshPanel = true;
  }

  private launchKey(): string {
    return JSON.stringify(this.config.model ? codexContextWindow(this.config.model) : null);
  }

  private env(): NodeJS.ProcessEnv {
    return applyBrowserBridgeEnv(applyNonInteractiveGitEnv(codexProcessEnv()), this.sessionEnv?.());
  }

  private connect(requireExistingThread = false): Promise<AppServerClient> {
    if (this.client && (this.launched !== this.launchKey() || this.client.stdinEnded)) {
      if (this.client.stdinEnded && this.hasActiveBackgroundWork(this.client)) {
        return Promise.reject(
          new Error("Codex is busy waiting for active background work to finish"),
        );
      }
      this.closeProcess();
    }
    if (this.client && !this.client.closed && !this.connecting) {
      return Promise.resolve(this.client);
    }
    if (!this.connecting) {
      const opening = this.open(requireExistingThread);
      this.connecting = opening;
      void opening
        .finally(() => {
          if (this.connecting === opening) {
            this.connecting = null;
            this.refreshIdleState();
          }
        })
        .catch(() => {});
    }
    return this.connecting;
  }

  private async open(requireExistingThread: boolean): Promise<AppServerClient> {
    const startedAt = performance.now();
    const key = this.launchKey();
    const env = this.env();
    const transport =
      CodexSession.hooks?.transport?.(this, env) ?? spawnAppServer({ cwd: this.config.cwd, env });
    const client: AppServerClient = new AppServerClient(transport, {
      notification: (method, params, emittedAtMs) => {
        if (client === this.client) {
          this.onNotification(method, params, emittedAtMs);
          if (!this.turn) this.refreshIdleState();
        }
      },
      // A process being shut down calls no panel tool any more.
      request: (method, params) =>
        client === this.client
          ? this.onRequest(method, params)
          : Promise.reject(new Error("This session's app-server is shutting down.")),
      close: (reason) => this.onClose(client, reason),
    });
    this.client = client;
    try {
      await client.initialize();
      const opened = await this.openThread(client, requireExistingThread);
      const { threadId } = opened;
      if (client !== this.client) throw new Error("The app-server was replaced while starting.");
      if (this.sessionId !== threadId) this.seenUsageCheckpoints.clear();
      this.observation.openThread(opened, this.sessionId);
      if (threadId !== this.sessionId) this.setNativeGoalActive(false);
      this.sessionId = threadId;
      this.codexRollout = codexRolloutBinding(threadId, opened.path);
      this.launched = key;
      this.observer?.onSpawn({
        mode: opened.resumed ? "resume" : "cold",
        startupMs: performance.now() - startedAt,
      });
    } catch (e) {
      if (this.client === client) {
        this.client = null;
        this.setNativeGoalActive(false);
      }
      client.close();
      throw e;
    }
    return client;
  }

  private allowedPanelTools() {
    const tools = this.panelTools?.tools ?? [];
    return this.config.readOnly
      ? tools.filter((t) => t.access === "read" && t.name !== questionTool.name)
      : tools;
  }

  private panelSettings(resuming: boolean) {
    const readOnly = !!this.config.readOnly;
    const tools = this.allowedPanelTools();
    const legacy = resuming ? this.legacyTools : undefined;
    const names = tools.map((t) => t.name).filter((name) => !legacy || legacy.has(name));
    const missing = legacy ? tools.filter((t) => !legacy.has(t.name)).map((t) => t.name) : [];
    const unavailable =
      resuming &&
      !this.panelGateway &&
      (legacy ? !names.length : !this.panelToolsDeclared) &&
      tools.length > 0;
    const panelInstructions = unavailable ? undefined : this.panelTools?.instructions;
    const instructions = readOnly
      ? panelInstructions?.includes(READ_ONLY_ADVISOR_INSTRUCTIONS)
        ? panelInstructions
        : [READ_ONLY_ADVISOR_INSTRUCTIONS, panelInstructions].filter(Boolean).join("\n\n")
      : panelInstructions;
    const text =
      instructions && names.includes(questionTool.name)
        ? instructions + "\n\n" + questionGuidance
        : (instructions ?? "");
    return { text, names, missing, gateway: this.panelGateway };
  }

  private async requestMemory(request: MemoryRequest) {
    const owner = this.config.agentId;
    const memory = this.panelTools?.memory;
    if (!owner || !memory) return;
    try {
      const plan = await memory(request, owner);
      if (this.panelTools?.memory === memory) return plan;
    } catch {
      // An unavailable side panel must not turn an accepted RPC into a failed send.
      console.warn(`[codex] Session memory ${request.kind} unavailable`);
    }
  }

  private memoryDelivered(traceId: string, threadId: string) {
    return this.requestMemory({
      kind: "delivered",
      traceId,
      epoch: `codex:${threadId}`,
      injected: true,
    });
  }

  private threadParams(resuming = false, core?: string): Record<string, unknown> {
    const model = this.config.model;
    const window = model ? codexContextWindow(model) : null;
    const readOnly = !!this.config.readOnly;
    const { text, names, gateway } = this.panelSettings(resuming);
    const instructions =
      resuming && this.panelToolsDeclared
        ? resumedPanelInstructions(text, names, gateway)
        : [text, core].filter(Boolean).join("\n\n");
    return {
      cwd: this.config.cwd,
      ...(model && { model: codexModelId(model) }),
      sandbox: readOnly ? "read-only" : "danger-full-access",
      approvalPolicy: "never",
      serviceTier: this.serviceTier(),
      // app-server 0.172.0 reloads feature defaults when a fresh process resumes the thread.
      config: {
        ...(window && { model_context_window: window }),
        "features.apps": false,
        "features.sleep_tool": false,
      },
      ...(instructions && { developerInstructions: instructions }),
    };
  }

  private async openThread(
    client: AppServerClient,
    requireExistingThread: boolean,
  ): Promise<UsageThreadModel & { threadId: string; path?: string | null; resumed: boolean }> {
    const threadId = this.sessionId;
    if (threadId) {
      try {
        this.refreshPanel = !!this.panelTools || this.panelToolsDeclared;
        const res = await client.request<OpenThreadResponse>("thread/resume", {
          threadId,
          ...this.threadParams(true),
          excludeTurns: true,
        });
        if (requireExistingThread && res?.thread?.id !== threadId)
          throw new Error("Could not verify the resumed Codex thread for recovery");
        if (!this.panelGateway) {
          // Pre-binding sessions only learn the rollout path from resume.
          const path = codexRolloutBinding(threadId, res.thread.path) ?? this.codexRollout;
          const declarations = legacyPanelNames(threadId, path);
          if (declarations) {
            this.panelToolsDeclared = declarations.size > 0;
            this.panelGateway = declarations.has(panelInvoke.name);
            this.legacyTools = this.panelGateway ? undefined : declarations;
          }
        }
        return {
          resumed: true,
          threadId: res?.thread?.id ?? threadId,
          path: res?.thread?.path,
          model: res?.model,
          modelProvider: res?.modelProvider,
        };
      } catch (e) {
        if (
          requireExistingThread ||
          !(e instanceof RpcRequestError) ||
          !THREAD_GONE.test(e.message)
        )
          throw e;
        this.notice(
          "warning",
          `The Codex thread could not be resumed (${e.message}); this is a fresh thread without the earlier conversation.`,
        );
      }
    }
    if (requireExistingThread) throw new Error("Missing Codex thread for recovery");
    // Developer instructions persist on the native thread, including after a
    // process restart. Only a genuinely new thread can consume initial Core.
    const core = this.panelTools?.memory ? await this.requestMemory({ kind: "core" }) : undefined;
    if (client !== this.client) throw new Error("Codex thread creation cancelled");
    const tools = this.allowedPanelTools();
    this.refreshPanel = false;
    this.legacyTools = undefined;
    const declare = !this.config.readOnly || tools.length > 0;
    const res = await client.request<OpenThreadResponse>("thread/start", {
      ...this.threadParams(false, memoryText(core)),
      ...(declare && {
        dynamicTools: [this.panelNamespace(tools)],
      }),
    });
    if (client !== this.client) throw new Error("Codex thread creation cancelled");
    this.panelGateway = declare;
    this.panelToolsDeclared = declare;
    if (!declare) this.legacyTools = new Set();
    if (core) await this.memoryDelivered(core.traceId, res.thread.id);
    return {
      resumed: false,
      threadId: res.thread.id,
      path: res.thread.path,
      model: res.model,
      modelProvider: res.modelProvider,
    };
  }

  private panelNamespace(tools: PanelToolset["tools"]): Record<string, unknown> {
    return {
      type: "namespace",
      name: PANEL_NAMESPACE,
      description: "The agent-team panel: its projects, sessions and board.",
      tools: [
        ...tools.map((t) => ({
          type: "function",
          name: t.name,
          description: t.description,
          inputSchema: panelToolJsonSchema(t),
          ...(t.tier === "deferred" && { deferLoading: true }),
        })),
        panelInvoke,
      ],
    };
  }

  private serviceTier(): string {
    const tier =
      this.config.model && (this.config.fast || this.globalFastActive?.())
        ? codexFastTier(this.config.model)
        : null;
    // Explicit either way: the user's config.toml may name a tier of its own.
    return tier ?? "default";
  }

  private turnParams() {
    const model = this.config.model;
    return {
      ...(model && { model: codexModelId(model) }),
      ...(this.config.effort && { effort: this.config.effort }),
      serviceTier: this.serviceTier(),
      // gpt-6 models default to no reasoning summary at all.
      summary: "detailed",
    };
  }

  private planMemory() {
    if (!this.sessionId || !this.panelTools?.memory) return;
    return this.requestMemory({
      kind: "plan",
      compacted: false,
      // Native Codex manages its own replay window. Recall still enforces
      // the configured Core and dynamic character budgets.
      availableTokens: Infinity,
      epoch: `codex:${this.sessionId}`,
    });
  }

  async send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void> {
    const prompt: PromptEnvelope =
      typeof input === "string" ? { text: input, inputId: "codex" } : input;
    const { text, panelContext } = prompt;
    const trimmed = text.trim();
    if (panelContext === undefined && hasCompactArguments(trimmed)) {
      if (hooks) return { disposition: "rejected", error: CODEX_COMPACT_ARGS_ERROR };
      throw new Error(CODEX_COMPACT_ARGS_ERROR);
    }
    if (this.idleRetirement) {
      const generation = this.generation;
      await this.idleRetirement;
      if (generation !== this.generation)
        return { disposition: "rejected", error: "Codex dispatch cancelled" };
    }
    if (this.turn) throw new Error("Session is busy");
    if (this.client?.stdinEnded && this.hasActiveBackgroundWork(this.client)) {
      const error = "Codex is busy waiting for active background work to finish";
      if (hooks) return { disposition: "rejected", error, retryable: true };
      throw new Error(error);
    }
    const compact = panelContext === undefined && trimmed === "/compact";
    const prepared = this.recovery.prepare(prompt, compact, this.sessionId);
    if (!prepared) return RECOVERY_REJECTED;
    const { recovery, previous, texts } = prepared;
    this.beginTurn(!compact && texts.length > 0, compact, prompt.roomDiscussion === true);
    this.observation.setTrigger(prompt.trigger ?? "user");
    // A turn stopped and replaced meanwhile: what this one's requests do
    // later is not the new turn's.
    const generation = this.generation;
    let writeClaimed = false;
    try {
      const client = await this.connect(!!previous);
      if (generation !== this.generation)
        return { disposition: "rejected", error: "Codex dispatch cancelled" };
      // Recall may wait on an embedder. Keep it before the durable write
      // claim and re-check Stop, replacement and native goal continuation.
      const planning = compact ? undefined : this.planMemory();
      const memory = planning ? await planning : undefined;
      if (planning) {
        const active = this.currentTurn();
        if (
          generation !== this.generation ||
          client !== this.client ||
          !active ||
          active.turnId ||
          active.interruptRequested
        ) {
          if (generation === this.generation && active && !active.turnId) this.endTurn();
          return { disposition: "rejected", error: "Codex dispatch cancelled" };
        }
      }
      if (previous) {
        const safe = await this.recovery.isLastFailed(client, previous).catch(() => false);
        const active = this.currentTurn();
        if (
          !safe ||
          !this.recovery.hasProof(previous) ||
          client !== this.client ||
          client.closed ||
          this.sessionId !== previous.threadId ||
          generation !== this.generation ||
          !active ||
          active.turnId ||
          active.interruptRequested
        ) {
          this.recovery.discardProof(previous);
          if (generation === this.generation && active && !active.turnId) this.endTurn();
          return RECOVERY_REJECTED;
        }
        // Workspace persists this consumed proof before it allows the write.
        this.recovery.discardProof();
      }
      hooks?.onBeforeWrite?.({
        inputId: prompt.inputId,
        reportId: prompt.reportId,
        generation,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      writeClaimed = true;
      const threadId = this.sessionId;
      if (compact) {
        await client.request("thread/compact/start", { threadId });
      } else {
        const evidence =
          recovery && this.recovery.beginAttempt(recovery.outageId, prompt.inputId, texts[0]);
        await this.startTurn(client, texts, generation, memory, evidence);
      }
    } catch (e) {
      if (previous) this.recovery.discardProof(previous);
      if (generation === this.generation && this.turn) {
        this.failTurn(e instanceof Error ? e.message : String(e));
      }
      if (hooks) {
        // A negative RPC response is definitive. A lost response after the
        // write claim cannot tell us whether the server took the turn.
        if (!writeClaimed || e instanceof RpcRequestError)
          return { disposition: "rejected", error: e instanceof Error ? e.message : String(e) };
        throw e;
      }
    } finally {
      this.refreshIdleState();
    }
  }

  private currentTurn(): CodexActiveTurn | null {
    return this.turn;
  }

  private async startTurn(
    client: AppServerClient,
    texts: string[],
    generation: number,
    memory?: MemoryPlan,
    evidence?: RecoveryTurnStart,
  ) {
    // Admission can follow a slow thread open, a queued send or a capacity retry.
    const params = this.turnParams();
    if (this.turn) this.turn.model = this.config.model;
    this.emit("turn_fast", params.serviceTier !== "default");
    // In 0.179 a resume can accept developerInstructions without inserting
    // a developer message. Application context does insert it (panel-refresh).
    const panel = this.refreshPanel ? this.panelSettings(true) : undefined;
    // Metadata only guides discovery. A native call itself proves the
    // declaration, even if a pre-upgrade rollout could not be read.
    if (this.turn) this.turn.panelNames = new Set(this.allowedPanelTools().map((t) => t.name));
    if (panel?.missing.length) {
      this.notice(
        "warning",
        `This Codex thread predates panel tool refresh. Start a new session to use ${panel.missing.join(", ")}.`,
      );
    } else if (panel?.names.length && !panel.gateway && !this.legacyTools) {
      this.notice(
        "warning",
        `Cannot verify this Codex thread's original panel tools. If any of ${panel.names.join(", ")} are missing, start a new session.`,
      );
    }
    const tools = this.panelTools;
    const delta = memoryText(memory);
    const additionalContext = {
      ...(panel && panelContext(panel.text, panel.names, panel.gateway)),
      ...(delta && { yaat_memory: { kind: "application", value: delta } }),
    };
    const res = await client.request<{ turn: CodexTurn }>("turn/start", {
      ...((panel || delta) && { additionalContext }),
      threadId: this.sessionId,
      ...evidence?.params,
      input: texts.map((text) => ({ type: "text", text, text_elements: [] })),
      ...params,
    });
    if (memory && generation === this.generation && client === this.client && this.sessionId)
      void this.memoryDelivered(memory.traceId, this.sessionId);
    if (generation === this.generation && tools === this.panelTools) this.refreshPanel = false;
    evidence?.acknowledge(res);
    const turn = this.turn;
    if (
      generation === this.generation &&
      turn &&
      !turn.turnId &&
      res.turn.status === "inProgress"
    ) {
      turn.turnId = res.turn.id;
      turn.releaseWaiters();
      this.syncSteerTurn();
    }
  }

  private retryAfterCapacity(error: TurnError, completedTurnId: string): boolean {
    const turn = this.turn;
    const delays = CodexSession.hooks?.capacityRetryDelaysMs ?? CAPACITY_RETRY_DELAYS_MS;
    if (
      !turn ||
      turn.roomDiscussion ||
      turn.compacting ||
      turn.interruptRequested ||
      turn.capacityRetries >= delays.length
    ) {
      return false;
    }
    const delay = delays[turn.capacityRetries++];
    this.emitEvent({
      kind: "retry",
      content: `${error.message} Retrying in ${Math.ceil(delay / 1000)}s (${turn.capacityRetries}/${delays.length}).`,
    });
    this.resetTurnAttempt(turn);
    // Dropped with the failed turn, like a stopped one's: the queue runs them.
    this.finishPendingSteers(completedTurnId);
    const generation = this.generation;
    turn.capacityRetry = setTimeout(() => void this.carryOn(generation), delay);
    return true;
  }

  private async carryOn(generation: number): Promise<void> {
    const turn = this.turn;
    if (!turn || generation !== this.generation) return;
    turn.capacityRetry = null;
    turn.awaitingPrompt = true;
    try {
      const client = await this.connect();
      const planning = this.planMemory();
      const memory = planning ? await planning : undefined;
      // Not when codex carried on by itself meanwhile.
      if (
        generation === this.generation &&
        this.turn === turn &&
        !turn.turnId &&
        client === this.client
      ) {
        if (turn.interruptRequested) {
          this.endTurn(this.resultEvent(turn, true));
          return;
        }
        this.observation.setTrigger("retry");
        await this.startTurn(client, [CAPACITY_CONTINUE], generation, memory);
      }
    } catch (e) {
      if (generation === this.generation && this.turn) {
        this.failTurn(e instanceof Error ? e.message : String(e));
      }
    } finally {
      this.refreshIdleState();
    }
  }

  // False is safe to requeue. A successful write stays pending for native read/end
  // evidence; on transport loss the outcome event owns the input instead.
  async steer(
    message: string,
    inputId: string,
    trigger: InputTrigger = "user",
    expectedTurnId?: string,
  ): Promise<boolean> {
    const turn = this.turn;
    if (
      !turn ||
      turn.interruptRequested ||
      turn.capacityRetry ||
      /^\/compact(?:\s|$)/.test(message.trim())
    )
      return false;
    const manual = expectedTurnId !== undefined;
    if (manual && this.steerTurnId !== expectedTurnId) return false;
    const generation = this.generation;
    if (!manual && !turn.turnId) await turn.waitForTurnId();
    const client = this.client;
    const turnId = this.turn?.turnId;
    if (
      generation !== this.generation ||
      !turnId ||
      !client ||
      client.closed ||
      this.turn?.interruptRequested
    )
      return false;

    if (this.steers.has(inputId)) return true;

    // Record before the request: read, end and denial can arrive in the same stdout chunk.
    this.recovery.discardAttempt();
    return new Promise<boolean>((resolve) => {
      const pending = { turnId, manual, resolve };
      this.steers.set(inputId, pending);
      this.observation.queueSteer(inputId, trigger);
      const unknown = () => {
        if (this.steers.get(inputId) === pending) {
          this.removeSteer(inputId);
          this.emit("steer_outcome_unknown", inputId);
        }
      };
      void client
        .request(
          "turn/steer",
          {
            threadId: this.sessionId,
            input: [{ type: "text", text: message, text_elements: [] }],
            expectedTurnId: turnId,
            clientUserMessageId: inputId,
          },
          (response) => {
            if (this.steers.get(inputId) !== pending) return;
            if (typeof response.error?.message === "string") this.removeSteer(inputId, false);
            else if ((response.result as { turnId?: unknown } | undefined)?.turnId === turnId)
              resolve(true);
            else unknown();
          },
        )
        .catch(unknown)
        .finally(() => this.refreshIdleState());
    });
  }

  // Stops the running turn; the process lives on. False when none runs.
  async interrupt(): Promise<boolean> {
    const turn = this.turn;
    if (!turn) return false;
    if (turn.capacityRetry) {
      this.endTurn(this.resultEvent(turn, true));
      return true;
    }
    turn.interruptRequested = true;
    this.syncSteerTurn();
    await this.sendInterrupt(turn);
    return true;
  }

  // Only once codex started the turn (turn/started): before, there is no
  // turn of its to stop. A failed request leaves the turn running, and a
  // second Stop tries again.
  private async sendInterrupt(turn: CodexActiveTurn): Promise<void> {
    const client = this.client;
    if (!client || !turn.started || !turn.turnId || turn.interruptSent) return;
    turn.interruptSent = true;
    const generation = this.generation;
    const tools = turn.toolAbort;
    const interrupt = client
      .request("turn/interrupt", { threadId: this.sessionId, turnId: turn.turnId })
      .then(
        () => tools.abort(),
        () => {
          if (generation === this.generation && this.turn === turn) {
            turn.interruptSent = false;
            turn.interruptRequested = false;
            this.syncSteerTurn();
          }
        },
      );
    this.questionInterrupt = interrupt;
    try {
      await interrupt;
    } finally {
      if (this.questionInterrupt === interrupt) this.questionInterrupt = undefined;
      this.refreshIdleState();
    }
  }

  private removeSteer(inputId: string, taken = true): void {
    this.steers.get(inputId)?.resolve(taken);
    this.steers.delete(inputId);
    this.observation.removeSteer(inputId);
  }

  private finishPendingSteers(completedTurnId?: string): void {
    const ids = [...this.steers]
      .filter(([, steer]) => completedTurnId === undefined || steer.turnId === completedTurnId)
      .map(([id]) => id);
    for (const id of ids) this.removeSteer(id);
    if (completedTurnId === undefined) {
      for (const id of ids) this.emit("steer_outcome_unknown", id);
    } else if (ids.length) this.emit("unread", ids);
  }

  // Ends the process. A turn it cuts off ends without a terminal event; the
  // workspace closes its message itself.
  abort(): void {
    this.advanceGeneration();
    if (this.turn) this.recovery.discardProof();
    this.closeProcess();
    if (this.turn) this.endTurn();
  }

  resetContext(): void {
    this.abort();
    this.sessionId = null;
    this.codexRollout = undefined;
    this.context = null;
    this.seenUsageCheckpoints.clear();
    this.recovery.discardProof();
    this.panelToolsDeclared = false;
    this.panelGateway = false;
    this.legacyTools = undefined;
    this.refreshPanel = false;
  }

  get deployBusy(): boolean {
    return Boolean(
      this.turn ||
      this.connecting ||
      this.client?.hasPendingRequests ||
      this.panelCalls ||
      this.idleRetirement ||
      this.retiring.size ||
      this.projector.hasActiveProcessActivity,
    );
  }

  async retireIdleProcess(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.idleRetirement) {
      await this.idleRetirement;
      signal.throwIfAborted();
    }
    if (this.deployBusy) throw new Error("Codex is busy");
    if (!this.client) return;
    await this.retireClient(this.client, "deploy");
    signal.throwIfAborted();
  }

  async dispose(): Promise<void> {
    this.abort();
    await this.idleRetirement;
    await Promise.all(this.retiring);
  }

  private closeProcess(): void {
    this.clearIdleTimer();
    const client = this.client;
    this.client = null;
    this.setNativeGoalActive(false);
    this.syncSteerTurn();
    this.connecting = null;
    if (client?.exited && !client.closed) {
      const exited = client.exited;
      this.retiring.add(exited);
      void exited.then(() => {
        this.retiring.delete(exited);
        this.refreshIdleState();
      });
    }
    this.projector.clearProcessActivity();
    client?.close();
    this.refreshIdleState();
    if (client && !this.idleRetirement) this.observer?.onClose();
  }

  private onClose(client: AppServerClient, reason: string): void {
    if (client !== this.client) return;
    this.clearIdleTimer();
    if (this.turn) this.recovery.discardProof();
    this.client = null;
    this.setNativeGoalActive(false);
    this.syncSteerTurn();
    this.projector.clearProcessActivity();
    if (this.turn) this.failTurn(reason);
    this.refreshIdleState();
    if (!this.idleRetirement) this.observer?.onClose();
  }

  private resetTurnAttempt(turn: CodexActiveTurn): void {
    turn.resetAttempt();
    this.syncSteerTurn();
    this.syncCompacting();
    this.observation.resetTurnAttempt();
  }

  private beginTurn(withPrompt: boolean, compacting = false, roomDiscussion = false): void {
    this.clearIdleTimer();
    this.advanceGeneration();
    this.questionInterrupt = undefined;
    this.turn = new CodexActiveTurn(withPrompt, compacting, roomDiscussion, this.config.model);
    if (!withPrompt) this.turn.panelNames = new Set(this.allowedPanelTools().map((t) => t.name));
    this.refreshIdleState();
    this.observation.resetTurnAttempt();
    this.recovery.discardAttempt();
    this.projector.resetTurn();
    this.syncSteerTurn();
    this.syncCompacting();
    this.syncRunState();
  }

  // turn clears before the terminal event: the workspace moves its queue
  // on that event and checks isRunning.
  private endTurn(terminal?: StreamEvent, completedTurnId?: string): void {
    const turn = this.turn;
    if (!turn) return;
    if (terminal?.kind === "error" && turn.started && !turn.compacting)
      terminal.context = turn.context;
    const terminalSpeed = turn.speed.snapshot();
    if (terminal && terminalSpeed && terminal.outputSpeed === undefined) {
      terminal.outputSpeed = terminalSpeed;
    }
    if (terminal?.context !== undefined) this.context = terminal.context;
    this.turn = null;
    turn.cleanup();
    this.recovery.discardAttempt();
    this.syncSteerTurn();
    this.syncCompacting();
    this.recordTurnUsage(turn.startedAt);
    if (completedTurnId !== undefined) this.finishPendingSteers(completedTurnId);
    this.finishPendingSteers();
    if (terminal) this.emitEvent(terminal);
    this.refreshIdleState();
    this.syncRunState();
  }

  private failTurn(message: string): void {
    this.projector.closeOpenTools("(stopped)", { clearCommands: true });
    // Process/RPC failures do not establish what the remote model or its tools did.
    this.endTurn({ kind: "error", content: `[Codex error] ${message}` });
  }

  private completeTurn(turnFrame: CodexTurn): void {
    const active = this.turn;
    if (!active || (active.turnId && turnFrame.id !== active.turnId)) {
      this.finishPendingSteers(turnFrame.id);
      return;
    }
    if (turnFrame.status === "failed") {
      const error = turnFrame.error ?? active.error;
      this.recovery.settleFailedTurn(
        turnFrame,
        this.client && this.sessionId,
        active.started && !active.interruptRequested,
      );
      this.projector.closeOpenTools("(stopped)", { clearCommands: true });
      if (error?.codexErrorInfo === "usageLimitExceeded") {
        this.endTurn(this.refused(error), turnFrame.id);
        return;
      }
      if (
        error?.codexErrorInfo === "serverOverloaded" &&
        this.retryAfterCapacity(error, turnFrame.id)
      )
        return;
      this.endTurn(codexTerminalError(error, active.error), turnFrame.id);
      return;
    }
    const interrupted = turnFrame.status === "interrupted";
    const promoted = this.projector.closeOpenTools(interrupted ? "(interrupted)" : "(no result)", {
      clearCommands: interrupted,
    });
    this.endTurn(this.resultEvent(active, interrupted), turnFrame.id);
    if (promoted) this.emit("backgroundTasks");
  }

  private resultEvent(turn: CodexActiveTurn, interrupted: boolean): StreamEvent {
    const speed = turn.speed.snapshot();
    return {
      kind: "result",
      content: "",
      ...(!(interrupted && turn.compacting) && { context: turn.context }),
      ...(speed && { outputSpeed: speed }),
      effort: this.effectiveEffort ?? undefined,
      ...(interrupted && { interrupted: true }),
    };
  }

  // Quota has its own native reset/future account-failover path, not network backoff.
  // A turn the usage limit refused (codex/usage-limit): the limit's window
  // and reset come in the account/rateLimits/updated sent just before.
  private refused(error: TurnError): StreamEvent {
    const spent = [this.rateLimits?.primary, this.rateLimits?.secondary]
      .filter((w): w is RateLimitWindow => !!w && w.usedPercent >= 100)
      .sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
    const rateLimitType = spent ? windowType(spent) : undefined;
    const resetsAt = spent?.resetsAt ?? undefined;
    this.emit("rateLimit", { rateLimitType, resetsAt });
    const label = rateLimitType ? ` (${rateLimitType.replace(/_/g, "-")})` : "";
    const reset = resetsAt
      ? ` Resets at ${new Date(resetsAt * 1000).toLocaleString("en-US")}.`
      : "";
    return {
      kind: "error",
      content: spent ? `Usage limit reached${label}.${reset}` : `[Codex error] ${error.message}`,
    };
  }

  private onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.recovery.discardAttempt();
    this.recovery.discardProof();
    if (method !== "item/tool/call")
      return Promise.reject(new Error(`agent-team does not answer ${method}`));
    this.panelCalls++;
    this.refreshIdleState();
    this.emit("deploy_activity");
    return this.callTool(params as unknown as DynamicToolCallParams).finally(() => {
      this.panelCalls--;
      this.refreshIdleState();
    });
  }

  private async callTool(call: DynamicToolCallParams): Promise<DynamicToolCallResponse> {
    const reply = (text: string, success: boolean): DynamicToolCallResponse => ({
      contentItems: [{ type: "inputText", text }],
      success,
    });
    const turn = this.turn;
    if (!turn || turn.interruptRequested || (turn.turnId && call.turnId !== turn.turnId))
      return reply("Turn ended", false);
    const target = panelInvocation(call.tool, call.arguments);
    const tool =
      call.namespace === PANEL_NAMESPACE &&
      call.threadId === this.sessionId &&
      target &&
      turn.panelNames?.has(target.name)
        ? this.allowedPanelTools().find((t) => t.name === target.name)
        : undefined;
    if (!tool || !target)
      return reply(`${target?.name ?? call.tool} is not available to this session.`, false);
    if (target.describe)
      return reply(
        JSON.stringify({ description: tool.description, inputSchema: panelToolJsonSchema(tool) }),
        true,
      );
    const args = parsePanelToolArgs(tool, target.args);
    if (!args.success) return reply(z.prettifyError(args.error), false);
    try {
      return reply(
        await tool.handler(args.data, turn.toolAbort.signal, call.callId, this.questions),
        true,
      );
    } catch (e) {
      return reply(e instanceof Error ? e.message : String(e), false);
    }
  }

  private onNotification(
    method: string,
    params: Record<string, unknown>,
    emittedAtMs?: number,
  ): void {
    const threadId = params.threadId as string | undefined;
    const root = threadId === this.sessionId;
    const started = method === "item/started";
    const itemBoundary = started || method === "item/completed";
    const item = itemBoundary ? (params.item as ThreadItem | undefined) : undefined;
    const active = this.turn;
    this.recovery.observe(
      method,
      params,
      root,
      item,
      !!active?.started,
      active ? active.turnId : null,
    );
    // Lifecycle reads the current turn and prompt state before this frame can change them.
    const lifecycleSample = this.observation.observeLifecycle(
      method,
      params,
      threadId,
      root,
      item,
      !!active?.awaitingPrompt,
      !!active?.compacting,
    );
    if (method === "turn/started" || started) this.emit("deploy_activity");
    this.observation.observeUsage(
      method,
      params,
      threadId,
      item,
      started,
      emittedAtMs,
      lifecycleSample,
    );
    if (threadId && !root) {
      if (item) {
        this.projector.projectSubagentItem(threadId, item, started);
        return;
      }
      let active = false;
      switch (method) {
        case "item/commandExecution/outputDelta":
          active = this.projector.projectSubagentCommandOutputDelta(
            threadId,
            params.itemId,
            params.delta,
          );
          break;
        case "item/commandExecution/terminalInteraction":
          active = this.projector.projectSubagentTerminalInteraction(
            threadId,
            params.itemId,
            params.stdin,
          );
          break;
        case "item/agentMessage/delta":
          active = this.projector.projectSubagentTextDelta(threadId, params.itemId, params.delta);
          break;
        case "item/reasoning/summaryTextDelta":
          active = this.projector.projectSubagentReasoningDelta(
            threadId,
            params.itemId,
            params.delta,
            "summary",
          );
          break;
        case "item/reasoning/textDelta":
          active = this.projector.projectSubagentReasoningDelta(
            threadId,
            params.itemId,
            params.delta,
            "text",
          );
          break;
        case "item/fileChange/outputDelta":
        case "item/fileChange/patchUpdated":
        case "item/mcpToolCall/progress":
          active = this.projector.hasActiveSubagent(threadId);
          break;
      }
      if (active) this.emit("stream_progress");
      return;
    }
    switch (method) {
      case "thread/goal/updated":
      case "thread/goal/cleared":
        if (root && threadId) {
          const goal = params.goal as { status?: string } | undefined;
          this.setNativeGoalActive(method === "thread/goal/updated" && goal?.status === "active");
        }
        break;
      case "turn/started": {
        const turnFrame = params.turn as CodexTurn;
        if (!this.turn) {
          // A turn codex started itself (a goal carrying on).
          this.beginTurn(false);
          this.notice("wakeup", "Codex carried on");
        }
        const turn = this.turn!;
        turn.cancelCapacityRetry();
        if (turn.turnId !== turnFrame.id) {
          turn.context = null;
          turn.compactionItems.clear();
          turn.openStep(Date.now());
          this.syncCompacting();
        }
        turn.turnId = turnFrame.id;
        turn.started = true;
        turn.releaseWaiters();
        this.syncSteerTurn();
        if (turn.interruptRequested) void this.sendInterrupt(turn);
        return;
      }
      case "turn/completed":
        return this.completeTurn(params.turn as CodexTurn);
      case "item/started":
        return this.projectItem(item as ThreadItem, true, params.turnId);
      case "item/completed":
        return this.projectItem(item as ThreadItem, false, params.turnId);
      case "item/commandExecution/outputDelta":
        if (
          root &&
          this.projector.projectCommandOutputDelta(params.itemId, params.delta) &&
          this.matchesTurn(params.turnId)
        )
          this.emit("stream_progress");
        return;
      case "item/commandExecution/terminalInteraction":
        if (
          root &&
          this.projector.projectTerminalInteraction(params.itemId, params.stdin) &&
          this.matchesTurn(params.turnId)
        )
          this.emit("stream_progress");
        return;
      case "item/fileChange/outputDelta":
      case "item/fileChange/patchUpdated":
      case "item/mcpToolCall/progress":
        if (root && this.matchesTurn(params.turnId)) this.emit("stream_progress");
        return;
      case "item/reasoning/textDelta":
        if (root && this.matchesTurn(params.turnId)) {
          this.turn?.noteModelDelta(params.itemId as string, params.delta, Date.now());
          this.emit("stream_progress");
        }
        return;
      case "item/agentMessage/delta":
        if (this.matchesTurn(params.turnId)) {
          this.turn?.noteModelDelta(params.itemId as string, params.delta, Date.now());
        }
        return this.projector.text(params.itemId as string, params.delta as string);
      case "item/reasoning/summaryTextDelta":
        if (this.matchesTurn(params.turnId)) {
          this.turn?.noteModelDelta(params.itemId as string, params.delta, Date.now());
        }
        return this.projector.thinkingDelta(params.itemId as string, params.delta as string);
      case "thread/tokenUsage/updated":
        return this.noteTokens(params.tokenUsage as ThreadTokenUsage, params.turnId);
      case "account/rateLimits/updated":
        return this.noteRateLimits(params.rateLimits as RateLimitSnapshot);
      case "error": {
        const error = params.error as TurnError;
        if (params.willRetry) {
          this.turn?.clearStep();
          this.emitEvent({ kind: "retry", content: error.message });
        } else if (this.turn) this.turn.error = error;
        break;
      }
      case "turn/plan/updated": {
        const plan = (params.plan as Array<{ step: string; status: string }>) ?? [];
        const lines = plan.map((p) => `- [${p.status === "completed" ? "x" : " "}] ${p.step}`);
        if (lines.length) this.notice("info", `**Plan**\n${lines.join("\n")}`);
        break;
      }
      case "warning": {
        const message = params.message as string;
        if (threadId && !this.warned.has(message)) {
          this.warned.add(message);
          this.notice("warning", `Codex: ${message}`);
        }
        break;
      }
    }
  }

  private notice(level: NoticeLevel, content: string): void {
    this.emitEvent({ kind: "notice", level, content });
  }

  private projectItem(item: ThreadItem, started: boolean, turnId: unknown): void {
    if (item.type === "userMessage") {
      if (!started) {
        if (this.matchesTurn(turnId)) this.turn?.advanceIdleStepStart(Date.now());
        return;
      }
      if (this.matchesTurn(turnId)) this.turn?.openStep(Date.now());
      const turn = this.turn;
      const direct = item.clientId && this.steers.get(item.clientId);
      const manualRead =
        direct && direct.manual && this.matchesTurn(turnId) && direct.turnId === turnId;
      if (!manualRead && turn?.awaitingPrompt) {
        if (!direct || !direct.manual || this.matchesTurn(turnId)) turn.awaitingPrompt = false;
        return;
      }
      const inputId = item.clientId
        ? direct && (!direct.manual || manualRead) && item.clientId
        : [...this.steers].find(([, steer]) => !steer.manual)?.[0];
      if (!inputId) return;
      this.removeSteer(inputId);
      // What follows answers the steered message: a reply of its own.
      this.turn?.speed.reset();
      this.projector.resetParagraphs();
      this.emit("steered", inputId);
      return;
    }
    if (item.type === "contextCompaction") {
      const turn = this.turn;
      if (!turn || !this.matchesTurn(turnId)) return;
      if (started) {
        if (turn.compactionItems.has(item.id)) return;
        turn.compactionItems.add(item.id);
        turn.noteCompactionBoundary(true, Date.now());
        this.syncSteerTurn();
        this.syncCompacting();
        turn.context = null;
        this.emitEvent({
          kind: "compact",
          phase: "started",
          content: "Compacting context",
        });
        return;
      }
      turn.compactionItems.delete(item.id);
      turn.noteCompactionBoundary(false, Date.now());
      this.syncSteerTurn();
      this.syncCompacting();
      // The compacted-context update can arrive before item/completed (codex/session-lifecycle).
      this.context = turn.context;
      this.emitEvent({
        kind: "compact",
        phase: "completed",
        content: "Context compacted",
        context: this.context,
      });
      return;
    }
    if (this.matchesTurn(turnId)) {
      if (started && (item.type === "agentMessage" || item.type === "reasoning")) {
        this.turn?.noteModelItemStarted(item.id, Date.now());
      } else if (CODEX_TOOL_ITEM_TYPES.has(item.type)) {
        this.turn?.noteToolBoundary(item.id, started, Date.now());
      }
    }
    this.projector.projectRootItem(item, started);
  }

  private matchesTurn(turnId: unknown): boolean {
    return this.turn !== null && this.turn.turnId !== null && turnId === this.turn.turnId;
  }

  private noteTokens(usage: ThreadTokenUsage, turnId: unknown): void {
    const last = usage.last;
    this.usage.input_tokens += last.inputTokens - last.cachedInputTokens;
    this.usage.output_tokens += last.outputTokens;
    this.usage.cache_read_tokens += last.cachedInputTokens;
    this.usage.cache_creation_tokens += last.cacheWriteInputTokens;
    if (!this.turn || !this.matchesTurn(turnId)) return;
    const { inputTokens, outputTokens, reasoningOutputTokens } = last;
    // Occupancy is estimated from the request input and retained output, not
    // from billing totals. A compact-only update can have no request counts.
    this.turn.context =
      isTokenCount(inputTokens) &&
      inputTokens > 0 &&
      isTokenCount(outputTokens) &&
      isTokenCount(reasoningOutputTokens) &&
      reasoningOutputTokens <= outputTokens
        ? estimatedContext(
            inputTokens + (outputTokens - reasoningOutputTokens),
            usage.modelContextWindow,
          )
        : null;
    const checkpoint = usage.total?.totalTokens;
    const checkpointKey =
      isTokenCount(checkpoint) && checkpoint > 0 ? `${this.sessionId ?? ""}:${checkpoint}` : null;
    if (
      isTokenCount(outputTokens) &&
      outputTokens > 0 &&
      (!checkpointKey || !this.seenUsageCheckpoints.has(checkpointKey))
    ) {
      if (checkpointKey) this.seenUsageCheckpoints.add(checkpointKey);
      const speed = this.turn.recordTokenStep(outputTokens, Date.now());
      if (speed) this.emitEvent({ kind: "output_speed", content: "", outputSpeed: speed });
    }
    if (this.turn.context && !this.isCompacting) {
      this.context = this.turn.context;
      this.emit("context", this.context);
    }
  }

  // Updates are sparse: a missing window keeps the one seen last.
  private noteRateLimits(update: RateLimitSnapshot): void {
    if (update.limitId && this.rateLimits?.limitId !== update.limitId) this.rateLimits = null;
    this.rateLimits = {
      limitId: update.limitId ?? this.rateLimits?.limitId ?? null,
      primary: update.primary ?? this.rateLimits?.primary ?? null,
      secondary: update.secondary ?? this.rateLimits?.secondary ?? null,
      planType: update.planType ?? this.rateLimits?.planType ?? null,
    };
    this.emit("quota", this.rateLimits, { ...update, limitId: this.rateLimits.limitId });
  }

  getContextUsage(): Promise<Record<string, unknown> | null> {
    return Promise.resolve(this.formatContextUsage(this.context, this.effectiveModel));
  }

  async getUsageInfo(): Promise<Record<string, unknown> | null> {
    const limits = this.rateLimits ?? (await readCodexRateLimits(this.env()));
    if (!limits) return null;
    const rate_limits: Record<string, unknown> = {};
    for (const w of [limits.primary, limits.secondary]) {
      if (!w) continue;
      rate_limits[windowType(w)] = {
        utilization: w.usedPercent,
        resets_at: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : undefined,
      };
    }
    return { rate_limits, ...(limits.planType && { subscription_type: limits.planType }) };
  }

  getState(): CodexSessionState {
    const proof = this.recovery.snapshot();
    return {
      sessionId: this.sessionId,
      config: { ...this.config },
      usage: { ...this.usage },
      ...(this.codexRollout && { codexRollout: this.codexRollout }),
      ...(this.panelToolsDeclared && { panelToolsDeclared: true }),
      ...(this.panelGateway && { panelGateway: true }),
      ...(proof && { codexRecoveryProof: proof }),
    };
  }

  static fromState(
    state: CodexSessionState,
    usageRecorder?: UsageRecorder,
    sessionEnv?: () => Record<string, string>,
  ): CodexSession {
    const session = new CodexSession(state.config, usageRecorder, sessionEnv);
    session.sessionId = state.sessionId;
    session.codexRollout = state.codexRollout;
    session.panelToolsDeclared = state.panelToolsDeclared === true;
    session.panelGateway = state.panelGateway === true;
    session.usage = { ...state.usage };
    session.recovery.restore(state.codexRecoveryProof, state.sessionId);
    return session;
  }
}

// The account's Codex limits without a turn: account/rateLimits/read on a
// short-lived app-server costs no quota. Null without a ChatGPT login.
export async function readCodexRateLimits(
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<RateLimitSnapshot | null> {
  if (signal?.aborted || CodexSession.hooks?.transport) return null;
  return probeCodexRateLimits(env, signal);
}

// Probe Codex CLI authentication without starting a thread or spending quota.
export async function probeCodexAuth(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    timeoutMs?: number;
    transport?: () => Transport;
    codexBinary?: () => string;
  },
): Promise<CodexAuthState> {
  return probeCodexAccount(env, opts);
}
