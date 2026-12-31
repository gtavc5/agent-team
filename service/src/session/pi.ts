import { samePathOrId, relativeUnder } from "../storage/path-identity";
import { QuestionDialogs } from "./questions";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { RpcExtensionUIRequest } from "@earendil-works/pi-coding-agent";
import { READ_ONLY_ADVISOR_INSTRUCTIONS, READ_ONLY_PI_TOOLS } from "../../../shared/aside";
import { estimatedContext, type ContextUsage } from "../../../shared/context-usage";
import { TurnOutputSpeed } from "../../../shared/output-speed";
import type { PanelToolset } from "./panel-tools";
import { classifyNetworkFailure } from "./network-failure";
import { expandHome } from "../storage/host-paths";
import * as storage from "../storage/layout";
import { lifecycleWriter, type LifecycleRecord } from "./lifecycle";
import { attachments, dispatchAttempt, persistedInput, verifySessionHeader } from "./pi-storage";
import {
  compactionEntries,
  completedCompaction,
  compactionFailure,
  replayBudgetFailure,
} from "./pi-compaction";
import { futureReset, isRateLimitError } from "../quota/reset";
import { applyNonInteractiveGitEnv } from "./git-env";
import { applyBrowserBridgeEnv } from "./browser-env";
import { PI_CAPABILITIES, type BoundarySteer, type SessionEventMeta } from "./handle";
import { HostSessionBase } from "./session-base";
import { PanelBridge, type PanelReadyReport } from "./panel-bridge";
import { PiProviderAdapter, type PiFailure, type NativeTool } from "./acp/adapter";
import { DEFAULT_IDLE_RETIRE_SECONDS, DEFAULT_PI_SUBAGENTS_DELEGATION } from "../config/config";
import type {
  BackendRetireReason,
  BackendSessionEvents,
  ManagedBackend,
} from "./backend-lifecycle";
import { allowsBoundarySteer, bundledProvider } from "./acp/capabilities";

import {
  AcpProcessStillRunningError,
  providerProcessTarget,
  type AcpProcessTarget,
} from "./acp/process-exit";
import {
  discoverLocalPiPackages,
  isWorkflowScriptsDisabled,
  prepareControlledPiAgentHome,
  readSubagentConfig,
} from "./pi-agent-home";
import { PiExtensionUi } from "./pi-extension-ui";
import { PiRpcClient, PiRpcResponseError, type PiRpcSpawnOptions, type Command } from "./pi-rpc";
import { encodePrompt } from "./pi-recovery";
import { PiSubagents } from "./pi-subagents";
import {
  contentText as userText,
  formatPiToolUse,
  extractPiToolResultText,
} from "./pi-tool-format";
import { isTokenCount, piAssistantUsage, type UsageRecorder } from "./usage-observation";
import * as host from "./types";
import { PiReply } from "./pi-stream";
import { PiCatalog } from "./pi-catalog";
import { GOOGLE_AI_ULTRA, piUltraLimit } from "./pi-ultra-limit";
import { row as obj, rows, string as str, type Row } from "./lf-json";

export interface PiSessionOptions extends Pick<host.SessionConfig, "piBinary" | "piArgs"> {
  panel?: PanelBridge;
  provider?: PiProviderAdapter;
  rpcFactory?: (options: PiRpcSpawnOptions) => PiRpcClient;
  recordUsage?: UsageRecorder["recordUsage"];
  env?: NodeJS.ProcessEnv;
  sessionEnv?: () => Record<string, string>;
  catalogOnly?: boolean;
  readyTimeoutMs?: number;
  interruptTimeoutMs?: number;
  dialogFallbackTimeoutMs?: number;
}
const rejected = (error: string, retryable?: boolean): host.SendReceipt =>
  host.definedFields({ disposition: "rejected", error, retryable });

type Engine = {
  rpc: PiRpcClient;
  token: string;
  agentDir: string;
  managedRoot?: string;
  acpBoundarySteer: boolean;
  acpTarget?: AcpProcessTarget;
  applying?: Promise<void>;
  replayModel?: string;
};

type PendingSteer = {
  wire: string;
  input: BoundarySteer;
  writing: boolean;
  observed: boolean;
};

function readOnlyToolset(tools: PanelToolset | null): PanelToolset {
  const filtered =
    tools?.tools.filter((t) => t.access === "read" && t.name !== "ask_questions") ?? [];
  const base = tools?.instructions?.trim() ?? "";
  const instructions = !base
    ? READ_ONLY_ADVISOR_INSTRUCTIONS
    : base.includes(READ_ONLY_ADVISOR_INSTRUCTIONS)
      ? base
      : `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\n${base}`;
  return { tools: filtered, instructions, continuity: tools?.continuity, memory: tools?.memory };
}

const MEDIA_WARN_BYTES = 20 * 1024 * 1024;
const SUBAGENT_RUN_TOOLS = new Set(["subagent", "subagent_workflow", "subagent_resume"]);
const MEDIA_EXT = new Set(
  "png jpg jpeg gif webp bmp tif tiff heic heif avif mp4 mov webm mkv avi m4v mpeg mpg 3gp wav mp3 m4a ogg flac aac amr opus wma pdf".split(
    " ",
  ),
);

function pendingText({ text, panelContext }: host.PromptEnvelope) {
  return panelContext === undefined ? [text] : [text, panelContext];
}

class Turn {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  readonly reply = new PiReply();
  readonly speed = new TurnOutputSpeed();
  readonly tools = new Map<
    string,
    { name: string; start: number; readPath?: string; native?: true }
  >();
  accepted = false;
  failure?: PiFailure & { rateLimited?: boolean };
  stoppedMessage?: AssistantMessage;
  settling?: { interrupted: boolean; drained: Promise<void> };
  reset = 0;
  ultraLimit?: ReturnType<typeof piUltraLimit>;
  refusal = "";
  attempt?: host.DispatchAttempt;
  modelStep = "";
  wakePending = false;
  nextTrigger = "";
  stepStartedAt?: number;
  firstDeltaAt?: number;
  compacting?: { startedAt: number; floor?: number; failure?: string; deferred?: host.StreamEvent };
  thresholdBlocked = false;
  firstDelta = false;
  // Pi exposes agent-loop boundaries, but no native turn ID in its RPC frames.
  steerCycleId?: string;
  provider?: string;
  steer?: PendingSteer;

  constructor(readonly envelope?: host.PromptEnvelope) {}
}

type Life =
  | { phase: "idle" }
  | { phase: "starting"; boot: Promise<void>; cancel?: () => Promise<void> }
  | { phase: "ready"; engine: Engine }
  | { phase: "running" | "compacting" | "precompacting"; engine: Engine; turn: Turn }
  | { phase: "closing"; closed: Promise<void>; isolation?: "proxy" | "local" };

// Owns one `pi --mode rpc` process paired with an authenticated PanelBridge TCP
// route. `generation` advances on every close() so late RPC or bridge callbacks
// from a retired process cannot mutate a replacement engine.
export class PiSession extends HostSessionBase implements ManagedBackend {
  static hooks: { idleTimeoutMs?: number } | null = null;
  private idleRetireSeconds: number;
  private idleTimer?: NodeJS.Timeout;
  private idleRetirement?: Promise<void>;
  private idleSince: number | null = null;
  private activeApplies = 0;
  private observer: BackendSessionEvents | null = null;
  private fileMaterialized = false;
  readonly capabilities = PI_CAPABILITIES;
  readonly canSteer = false; // Only the explicit Pi turn boundary can claim a queued input.
  private file: string | null = null;
  private acpBound: boolean;
  private mediaContext?: host.SessionState["mediaContext"];

  private life: Life = { phase: "idle" };
  // Set by send() to block concurrent sends across async startup, and retained
  // alongside `life.turn` until the startup receipt or send() cleanup clears it;
  // both fields can temporarily point to the same Turn.
  private opening?: Turn;
  private disposed = false;
  // Tracked holds stay blocked until the captured OS process tree actually exits;
  // unverified holds (e.g. ACP vanished before capture or snapshot failed) block
  // unattended dispatch until an explicit user action clears them.
  private isolationHold:
    | null
    | {
        kind: "tracked";
        checkExited: () => Promise<boolean>;
        acpUnverified: boolean;
        checking?: Promise<boolean>;
        timer?: NodeJS.Timeout;
        delayMs: number;
      }
    | { kind: "unverified" } = null;
  private routed = false;
  private routing = false;
  private reloading = false;
  private stopping?: Promise<boolean>;
  private resetting?: Promise<void>;

  private bridge: PanelBridge;
  private provider: PiProviderAdapter;
  private tools: PanelToolset | null = null;
  private ownerTools = new Set<string>();
  private children: PiSubagents;
  private childRoot?: string;
  private catalog: PiCatalog;
  private context: ContextUsage | null = null;
  private stats?: Row;
  private boundary?: (explicitOnly: boolean) => BoundarySteer | undefined;

  private readonly questions = new QuestionDialogs(
    () => (this.turn && !this.stopping ? this.identity() : undefined),
    (e, r, reason) => this.emit(e, r, reason),
    () => {
      const seconds = PiProviderAdapter.capabilities(
        this.turn?.provider ?? this.catalog.applied?.split("/", 1)[0],
      ).toolTimeoutSeconds;
      return seconds === undefined ? undefined : seconds * 1000;
    },
  );
  private readonly extUi: PiExtensionUi;
  private log: ReturnType<typeof lifecycleWriter>;

  constructor(
    private config: host.SessionConfig,
    private options: PiSessionOptions = {},
    restored?: host.SessionState,
  ) {
    super();
    this.idleRetireSeconds = config.idleRetireSeconds ?? DEFAULT_IDLE_RETIRE_SECONDS;
    this.bridge = options.panel ?? new PanelBridge();
    this.provider = options.provider ?? new PiProviderAdapter();
    this.catalog = new PiCatalog(config, (content) => {
      this.event({ kind: "notice", level: "warning", content });
      this.emit("effort_preset_cleared");
    });
    this.extUi = new PiExtensionUi(
      {
        identity: () => this.identity(),
        sendResponse: (payload) => {
          void this.engine?.rpc.sendExtensionUIResponse(payload).catch(() => undefined);
        },
        onExtensionUi: (event) => {
          const active = this.turn?.compacting;
          const change = event.change;
          if (
            active &&
            change.kind === "notify" &&
            change.level === "error" &&
            compactionFailure(change.message)
          ) {
            active.failure = change.message;
            if (active.deferred && change.message === replayBudgetFailure) return;
          }
          this.emit("extension_ui", event);
        },
        onDialogRequest: (request) => {
          this.refreshIdleState();
          this.emit("ui_dialog_request", request);
        },
        onDialogResolved: (request) => {
          this.refreshIdleState();
          this.emit("ui_dialog_resolved", request, request.reason);
        },
      },
      options.dialogFallbackTimeoutMs ?? 110_000,
    );

    const anchor = obj(obj(restored).persistedSessionAnchor);
    // A restored state stays authoritative (its nulls mean the context was
    // reset); a brand-new session may instead start from a pre-materialized
    // branched file, e.g. an aside fork, without spawning Pi yet.
    this.sessionId = restored
      ? (restored.sessionId ?? (str(anchor.sessionId) || null))
      : (config.initialSession?.sessionId ?? null);
    this.file = restored
      ? (restored.sessionFile ?? (str(anchor.sessionFile) || null))
      : (config.initialSession?.sessionFile ?? null);
    this.fileMaterialized = !!this.file;
    this.acpBound = restored?.acpBound === true;
    const media = restored?.mediaContext;
    if (
      this.sessionId &&
      media &&
      Number.isSafeInteger(media.bytes) &&
      media.bytes > 0 &&
      Number.isSafeInteger(media.files) &&
      media.files > 0
    )
      this.mediaContext = { ...media };
    if (restored) this.usage = { ...restored.usage };
    this.log = lifecycleWriter(config, "pi", () => this.sessionId);

    const children = (this.children = this.makeSubagents(restored?.asyncTasks));
    this.initSyncedState();
    if (restored?.asyncTasks?.length)
      setImmediate(() => void children.recover(this.file ?? this.sessionId));
  }

  private makeSubagents(targets?: host.SessionState["asyncTasks"]) {
    return new PiSubagents(
      (event) => {
        this.event(event);
        this.emit("backgroundTasks");
        this.syncRunState();
      },
      async (method, params) => {
        const engine = this.engine;
        if (!engine) throw new Error("Panel connection unavailable");
        return this.bridge.request(engine.token, { kind: "subagents", method, params });
      },
      targets,
      () => this.file ?? this.sessionId,
    );
  }

  static fromState(s: host.SessionState, o?: PiSessionOptions) {
    return new PiSession(s.config, o, s);
  }

  private get engine() {
    return "engine" in this.life ? this.life.engine : undefined;
  }

  private get native() {
    return this.file && this.sessionId ? { file: this.file, id: this.sessionId } : undefined;
  }

  private get turn() {
    return "turn" in this.life ? this.life.turn : undefined;
  }

  get backgroundTaskList() {
    return this.children.tasks;
  }

  get runState(): host.RunState {
    if (this.isRunning) return "working";
    return this.children.hasBackgroundWork ? "waiting" : "idle";
  }

  get isRunning() {
    return !!(this.turn || this.opening || this.reloading);
  }

  get isCompacting() {
    return !!this.turn?.compacting;
  }

  get dispatchBlocked() {
    return this.isolationHold !== null || !!(this.life.phase === "closing" && this.life.isolation);
  }

  recheckIsolation(): Promise<boolean> {
    return this.verifyIsolationCleared();
  }

  releaseUnverifiedIsolation(): boolean {
    if (this.disposed || this.life.phase === "closing") return false;
    if (this.isolationHold?.kind === "unverified") {
      this.clearIsolationHold();
      return true;
    }
    if (this.isolationHold?.kind === "tracked") void this.verifyIsolationCleared();
    return false;
  }

  private enterIsolationHold(error: unknown) {
    if (this.isolationHold?.kind === "tracked") clearTimeout(this.isolationHold.timer);
    if (error instanceof AcpProcessStillRunningError) {
      this.isolationHold = {
        kind: "tracked",
        checkExited: error.checkExited,
        acpUnverified: error.acpUnverified,
        delayMs: 250,
      };
      this.scheduleIsolationCheck();
    } else {
      this.isolationHold = { kind: "unverified" };
    }
  }

  private scheduleIsolationCheck() {
    const hold = this.isolationHold;
    if (!hold || hold.kind !== "tracked" || this.disposed) return;
    clearTimeout(hold.timer);
    hold.timer = setTimeout(() => {
      if (this.isolationHold !== hold) return;
      hold.timer = undefined;
      void this.verifyIsolationCleared().then((cleared) => {
        if (!cleared && this.isolationHold === hold && !this.disposed) {
          hold.delayMs = Math.min(hold.delayMs * 2, 5_000);
          this.scheduleIsolationCheck();
        }
      });
    }, hold.delayMs);
    hold.timer.unref?.();
  }

  private verifyIsolationCleared(): Promise<boolean> {
    const hold = this.isolationHold;
    if (!hold) return Promise.resolve(!(this.life.phase === "closing" && this.life.isolation));
    if (hold.kind !== "tracked") return Promise.resolve(false);
    if (hold.checking) return hold.checking;
    const checking = hold
      .checkExited()
      .then(
        (exited) => {
          if (this.disposed || this.isolationHold !== hold)
            return !this.disposed && this.isolationHold === null;
          if (!exited) return false;
          if (hold.acpUnverified) {
            clearTimeout(hold.timer);
            this.isolationHold = { kind: "unverified" };
            return false;
          }
          this.clearIsolationHold();
          return true;
        },
        () => false,
      )
      .finally(() => {
        if (hold.checking === checking) hold.checking = undefined;
      });
    hold.checking = checking;
    return checking;
  }

  private clearIsolationHold() {
    const hold = this.isolationHold;
    if (!hold) return;
    if (hold.kind === "tracked") clearTimeout(hold.timer);
    this.isolationHold = null;
    this.emit("isolation_cleared");
  }

  get steerTurnId(): string | null {
    const turn = this.turn;
    return this.life.phase === "running" &&
      turn?.accepted &&
      !turn.compacting &&
      !this.stopping &&
      turn.provider &&
      allowsBoundarySteer(turn.provider, this.life.engine.acpBoundarySteer)
      ? (turn.steerCycleId ?? null)
      : null;
  }

  get effectiveModel() {
    return this.engine ? this.catalog.applied : this.config.model;
  }

  get effectiveEffort() {
    return this.catalog.effort ?? null;
  }

  get optionsPending() {
    const { model, effort } = this.config;
    return (
      !!this.engine &&
      ((!!model && model !== this.catalog.applied) || (!!effort && effort !== this.catalog.effort))
    );
  }

  // Live model confirmation only; effort-only drift is reported via optionsPending.
  get modelConfirmed(): boolean {
    const { model } = this.config;
    return !!this.engine && !!this.catalog.applied && (!model || model === this.catalog.applied);
  }

  get interruptPending() {
    return !!this.stopping;
  }

  get deployBusy() {
    return (
      !!this.idleRetirement ||
      this.activeApplies > 0 ||
      this.runState !== "idle" ||
      !!this.extUi.size ||
      this.routing ||
      this.life.phase === "starting" ||
      this.life.phase === "closing"
    );
  }

  get backendLive(): boolean {
    return (
      !this.options.catalogOnly &&
      (!!this.engine || this.life.phase === "starting" || this.life.phase === "closing")
    );
  }

  get canAutoRetire(): boolean {
    return (
      !this.options.catalogOnly &&
      !this.disposed &&
      this.life.phase === "ready" &&
      !this.deployBusy &&
      !this.pendingUiDialogs.length &&
      !this.config.goal &&
      !this.stopping &&
      !this.resetting &&
      !this.life.engine.rpc.hasPendingRequests
    );
  }

  get idleSinceMs(): number | null {
    return this.canAutoRetire ? this.idleSince : null;
  }

  setLifecycleObserver(observer: BackendSessionEvents | null): void {
    this.observer = observer;
  }

  setGoal(goal: string | null): void {
    this.config.goal = goal ?? undefined;
    this.refreshIdleState();
  }

  setIdleRetireSeconds(seconds: number): void {
    this.idleRetireSeconds = seconds;
    this.scheduleIdleRetirement();
  }

  protected override syncRunState(): void {
    super.syncRunState();
    this.refreshIdleState();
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
    const timeoutMs = PiSession.hooks?.idleTimeoutMs ?? this.idleRetireSeconds * 1000;
    const since = this.idleSinceMs;
    if (timeoutMs <= 0 || since === null) return;
    const remaining = Math.max(1, timeoutMs - (Date.now() - since));
    this.idleTimer = setTimeout(() => {
      void this.tryAutoRetire("idle_ttl").catch((error: unknown) => {
        console.warn("[pi] automatic idle retirement failed:", error);
      });
    }, remaining).unref();
  }

  async tryAutoRetire(reason: "idle_ttl" | "lru_cap"): Promise<boolean> {
    if (!this.canAutoRetire || this.life.phase !== "ready") {
      this.scheduleIdleRetirement();
      return false;
    }
    await this.retireEngine(this.life.engine, reason);
    return true;
  }

  private hasActiveEngineWork(engine: Engine): boolean {
    return (
      this.life.phase !== "ready" ||
      this.life.engine !== engine ||
      !!this.opening ||
      this.runState !== "idle" ||
      this.pendingUiDialogs.length > 0 ||
      this.routing ||
      this.activeApplies > 0 ||
      engine.rpc.hasPendingRequests
    );
  }

  private retireEngine(engine: Engine, reason: BackendRetireReason): Promise<void> {
    const idleMs = Math.max(0, Date.now() - (this.idleSince ?? Date.now()));
    this.clearIdleTimer();
    let retired = false;
    let closed = false;
    // Publish a non-rejecting settlement fence for concurrent sends/dispose before EOF can trigger close callbacks.
    const task = Promise.resolve().then(async () => {
      try {
        await engine.rpc.retire();
        if (this.engine === engine) await this.close("Pi retired");
        else if (this.life.phase === "closing") await this.life.closed;
        retired = true;
      } catch (error) {
        if (reason === "deploy") {
          // retireOnEof ends stdin before waiting; tear down an idle half-dead engine
          // so subsequent seal retries and user turns do not wedge, while keeping active
          // unsolicited work intact and still failing this seal attempt closed.
          try {
            if (this.engine === engine && !this.hasActiveEngineWork(engine)) {
              await this.close("Pi closed after failed deploy retirement");
              closed = true;
            } else if (this.life.phase === "closing") {
              await this.life.closed;
              closed = true;
            } else if (this.engine !== engine) {
              closed = true;
            }
          } catch (closeError) {
            closed = this.engine !== engine;
            console.warn("[pi] deploy retirement cleanup failed:", closeError);
          }
          throw error;
        }
        try {
          if (this.engine === engine) await this.close("Pi closed during idle retirement");
          else if (this.life.phase === "closing") await this.life.closed;
          retired = true;
        } catch (closeError) {
          console.warn("[pi] idle retirement cleanup failed:", closeError);
        }
      } finally {
        this.idleRetirement = undefined;
        this.refreshIdleState();
        if (!retired && closed) this.observer?.onClose();
      }
      if (retired) this.observer?.onRetire({ reason, idleMs });
      else if (!closed) this.observer?.onClose();
    });
    this.idleRetirement = task.catch(() => undefined);
    this.refreshIdleState();
    return task;
  }

  getState(): host.SessionState {
    return {
      sessionId: this.sessionId,
      sessionFile: this.fileMaterialized ? this.file : null,
      ...(this.mediaContext && { mediaContext: { ...this.mediaContext } }),
      ...(this.acpBound ? { acpBound: true } : {}),
      config: { ...this.config },
      usage: { ...this.usage },
      asyncTasks: this.children.targets,
    };
  }

  getAvailableModels = () => this.catalog.models;

  getAvailableThinkingLevels(id = this.catalog.applied) {
    if (id === this.catalog.applied || this.catalog.find(id)?.id === this.catalog.applied)
      return this.catalog.levels;
  }

  getCommands = () => this.catalog.displayCommands;

  getContextUsage() {
    return Promise.resolve(this.formatContextUsage(this.context, this.catalog.applied));
  }

  getUsageInfo = () => Promise.resolve(this.stats ?? null);

  setPanelTools(tools: PanelToolset | null) {
    this.tools = this.config.readOnly ? readOnlyToolset(tools) : tools;
    if (this.engine) this.bridge.notifyToolsetChanged(this.engine.token);
  }

  setPiConfig = (config: Partial<host.SessionConfig>) => {
    Object.assign(this.config, config);
    this.catalog.invalidateFilter();
  };

  setModel(model: string, effort?: string) {
    const switching = this.engine && model !== this.config.model;
    if (switching) this.catalog.invalidateFilter();
    const resolved = this.catalog.resolve(model, effort);
    if (switching && !resolved) throw Error(`Pi model not available: ${model}`);
    const next = resolved?.model.id ?? model;
    const nextEffort = effort ?? resolved?.effort;
    if (next !== this.config.model) this.routed = false;
    this.config.model = next;
    this.config.effort = nextEffort;
    if (
      this.life.phase === "ready" &&
      !this.opening &&
      !this.reloading &&
      !this.routing &&
      !this.idleRetirement &&
      !this.life.engine.rpc.stdinEnded
    ) {
      const generation = this.generation;
      void this.applyOptions(this.life.engine).catch((error: unknown) => {
        if (this.generation !== generation || this.config.model !== next) return;
        const reason = error instanceof Error ? error.message : String(error);
        this.event({
          kind: "notice",
          level: "warning",
          content: `Could not apply Pi settings for ${next}: ${reason}`,
        });
      });
    }
  }

  get routedModel() {
    return this.routed && this.engine ? this.catalog.applied : undefined;
  }

  private async waitForRetirement(): Promise<boolean> {
    // A normal close advances the generation once, unless it has already begun.
    const generation = this.generation + (this.engine ? 1 : 0);
    const id = this.sessionId;
    await this.idleRetirement;
    return generation === this.generation && id === this.sessionId;
  }

  async setRoutedModel(model: string, effort?: string): Promise<void> {
    if (this.idleRetirement && !(await this.waitForRetirement()))
      throw Error("Pi routed model change cancelled");
    if (this.isolationHold?.kind === "tracked") await this.verifyIsolationCleared();
    if (this.disposed || this.dispatchBlocked || this.isRunning || this.routing)
      throw Error("Pi is not idle for a routed model change");
    if (this.life.phase !== "idle" && this.life.phase !== "ready")
      throw Error("Pi is not ready for a routed model change");
    if (this.engine && model !== this.catalog.applied) this.catalog.invalidateFilter();
    const target = { model: this.catalog.find(model)?.id ?? model, effort };
    if (this.life.phase === "ready") {
      if (this.life.engine.rpc.stdinEnded) {
        await this.close("Pi stdin ended");
        if (this.disposed || this.dispatchBlocked || this.isRunning || this.routing)
          throw Error("Pi is not idle for a routed model change");
      } else {
        const engine = this.life.engine;
        this.routing = true;
        try {
          await this.applyOptions(engine, target);
          if (this.life.phase !== "ready" || this.engine !== engine)
            throw Error("Pi process changed during routed model selection");
        } finally {
          this.routing = false;
          this.refreshIdleState();
        }
      }
    }
    this.routed = true;
    Object.assign(this.config, target);
  }

  private applyOptions(engine: Engine, route?: { model: string; effort?: string }) {
    const apply = async () => {
      if (this.engine !== engine || this.life.phase !== "ready")
        throw Error("Pi is not ready for a model change");
      const previous = this.catalog.applied;
      await this.catalog.apply(
        engine.rpc,
        route,
        () => this.engine === engine && this.life.phase === "ready",
      );
      if (
        this.engine === engine &&
        this.life.phase === "ready" &&
        (previous !== this.catalog.applied || (!this.opening && !route))
      )
        this.emit("config_applied");
    };
    this.activeApplies++;
    this.refreshIdleState();
    const pending = (engine.applying ?? Promise.resolve()).then(apply);
    engine.applying = pending.catch(() => undefined);
    return pending.finally(() => {
      this.activeApplies--;
      this.refreshIdleState();
    });
  }

  setEffort(level: string) {
    this.setModel(this.config.model ?? this.catalog.applied ?? "", level);
  }

  setBoundarySteerSource(source: (explicitOnly: boolean) => BoundarySteer | undefined) {
    this.boundary = source;
  }

  private event = (e: host.StreamEvent) => this.emitEvent(e);

  private set(life: Life) {
    this.life = life;
    this.syncRunState();
    this.syncSteerTurn();
  }

  async ensureStarted(): Promise<void> {
    if (this.idleRetirement && !(await this.waitForRetirement()))
      throw Error("Pi startup cancelled");
    if (this.disposed) throw new Error("Pi session is disposed");
    // A cold reload may inspect the new engine, but cannot admit prompts until it succeeds.
    if (this.isolationHold && !(this.reloading && this.isolationHold.kind === "unverified")) {
      if (!(await this.verifyIsolationCleared()))
        throw new Error("ACP process isolation was not confirmed");
      if (this.disposed) throw new Error("Pi session is disposed");
    }
    if (this.resetting) {
      await this.resetting;
      return this.ensureStarted();
    }
    if (this.engine) {
      if (!this.engine.rpc.stdinEnded) return;
      if (this.life.phase !== "ready") return;
      await this.close("Pi stdin ended");
      return this.ensureStarted();
    }
    if (this.life.phase === "starting") return this.life.boot;
    if (this.life.phase === "closing") {
      await this.life.closed;
      return this.ensureStarted();
    }
    const generation = this.generation;
    const boot = this.start(generation).catch((error) => {
      if (generation === this.generation) this.set({ phase: "idle" });
      throw error;
    });
    this.set({ phase: "starting", boot });
    return boot;
  }

  private async start(generation: number) {
    const startedAt = performance.now();
    const c = this.config,
      options = this.options,
      cwd = fs.realpathSync.native(c.cwd),
      layout = storage.yaatLayout(storage.resolveInstanceDir(c.dataDir, cwd));
    const dir = c.piSessionDir ?? layout.piSessionDir(c.workspaceId ?? "local");
    storage.ensurePrivateDir(dir, c.piSessionDir ?? layout.root);
    const id = (this.sessionId ??= randomUUID());
    if (this.native) verifySessionHeader(this.native, cwd);

    const resuming = !!this.file;
    const args = this.file ? ["--session", this.file] : ["--session-dir", dir, "--session-id", id];
    const home = c.piAgentDir ? undefined : prepareControlledPiAgentHome(c, layout.root);
    const agentDir = c.piAgentDir ?? home!.piAgentDir;
    const packages =
      home?.resolvedPackages ??
      discoverLocalPiPackages(agentDir, c.piPackages, c.piExcludePackages);
    this.childRoot = c.readOnly ? undefined : (c.piSubagentsRoot ?? packages.piSubagentsRoot);

    const { port } = await this.bridge.listen();
    if (generation !== this.generation) throw new Error("Pi startup cancelled");
    const children = this.children;
    const current = () => generation === this.generation && children === this.children;
    const reconcile = async () => {
      if (current()) await children.recover(this.file ?? this.sessionId, !!this.childRoot);
    };
    const token = this.bridge.registerSession({
      agentId: c.agentId,
      compactIntent: () => ({
        inputId: this.turn?.envelope?.inputId,
        // The panel socket can beat compaction_start on stdout. The fenced
        // command already identifies its origin before either channel replies.
        manual:
          this.life.phase === "compacting" &&
          !!this.turn?.attempt &&
          this.turn.envelope?.trigger === "user" &&
          !this.turn.envelope.recovery &&
          !this.turn.envelope.reportId &&
          !this.stopping,
        pending:
          this.life.phase === "precompacting" && this.turn?.envelope
            ? pendingText(this.turn.envelope)
            : undefined,
      }),
      dialogs: this.questions,
      getToolset: () => (c.readOnly ? readOnlyToolset(this.tools) : this.tools),
      onTools: (names) => {
        this.ownerTools = new Set(names);
      },
      onReconnect: reconcile,
      onOp: async (op) => {
        if (!current()) return;
        if (op.kind === "quota") this.emit("piQuota", op.snapshot);
        if (op.kind === "steer") await this.steerBoundary(op.open);
        if (op.kind === "jobs_changed") {
          if (op.foreground) return children.onForegroundComplete(op.foreground);
          if (op.started) children.onAsyncStarted(op.started);
          if (op.completion) children.onAsyncComplete(op.completion);
          await children.refresh();
        }
      },
    });

    let rpc: PiRpcClient | undefined;
    let shutdown: Promise<void> | undefined;
    // Closing can race either the panel handshake or a later catalog RPC.
    const cancel = () => {
      this.bridge.unregisterSession(token);
      return (shutdown ??= rpc?.shutdown() ?? Promise.resolve());
    };
    try {
      const workflowScriptsDisabled = home
        ? home.workflowScriptsDisabled
        : isWorkflowScriptsDisabled(readSubagentConfig(agentDir));
      const subagentsDelegation = c.piSubagents?.delegation ?? DEFAULT_PI_SUBAGENTS_DELEGATION;
      const env = applyNonInteractiveGitEnv({
        ...process.env,
        ...options.env,
        PI_CODING_AGENT_DIR: agentDir,
        YAAT_PANEL_TOKEN: token,
        YAAT_PANEL_OWNER: id,
        YAAT_PANEL_PORT: String(port),
        ...(this.childRoot
          ? {
              YAAT_PI_SUBAGENTS_ROOT: this.childRoot,
              YAAT_PI_SUBAGENTS_DELEGATION: subagentsDelegation,
              YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: workflowScriptsDisabled ? "1" : "0",
            }
          : undefined),
      });
      applyBrowserBridgeEnv(env, options.catalogOnly ? undefined : options.sessionEnv?.());
      if (!this.childRoot) {
        delete env.YAAT_PI_SUBAGENTS_ROOT;
        delete env.YAAT_PI_SUBAGENTS_DELEGATION;
        delete env.YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED;
      }
      // Do not inherit a retired parent-session panel key into newly spawned children.
      delete env.YAAT_PANEL_KEY;
      if (c.readOnly) env.YAAT_READ_ONLY = "1";
      else delete env.YAAT_READ_ONLY;
      // Strip parent-session markers when YAAT itself runs inside a host Pi or subagent.
      for (const name of Object.keys(env))
        if (/^PI_(?:SUBAGENT_(?:CHILD|PARENT_SESSION|RUNNER_PID)|SESSION_(?:ID|FILE))$/.test(name))
          delete env[name];
      if (c.piOffline !== false || options.catalogOnly) env.PI_OFFLINE = "1";
      else delete env.PI_OFFLINE;

      env.PI_ANTIGRAVITY_BINDING_IDLE_MS ??= String(c.piAcpBindingIdleMs ?? bundledProvider.idleMs);

      const extraArgs = options.piArgs ?? c.piArgs ?? [];
      const extensionsDisabled = extraArgs.some(
        (arg) => arg === "--no-extensions" || arg === "-ne",
      );
      const providerEntry = extensionsDisabled
        ? undefined
        : (c.piAntigravityEntryPath ?? packages.piAntigravityEntryPath);
      const acpBoundarySteer = !!providerEntry;
      env.YAAT_PI_ACP_BOUNDARY_STEER = acpBoundarySteer ? "1" : undefined;
      this.provider.bind(env, providerEntry, options.catalogOnly, {
        piSessionId: id,
        workspaceId: c.workspaceId,
        record: options.recordUsage,
      });

      const extension =
        c.piBridgeExtensionPath ??
        [
          path.join(__dirname, "pi-extension.mjs"),
          path.resolve(__dirname, "../../../dist/pi-extension.mjs"),
        ].find(fs.existsSync);
      if (!extension) throw new Error("Standalone Pi extension not found");

      const acpTarget = providerProcessTarget(env, providerEntry, packages.piAntigravityEntryPath);
      const binary = options.piBinary ?? c.piBinary ?? env.YAAT_PI_BIN;
      args.unshift("--mode", "rpc");
      const effectiveExtraArgs: string[] = [];
      if (c.readOnly) {
        for (let i = 0; i < extraArgs.length; i++) {
          const arg = extraArgs[i];
          if (arg === "--tools") {
            i++;
            continue;
          }
          if (arg.startsWith("--tools=") || arg === "--no-tools" || arg === "--no-builtin-tools") {
            continue;
          }
          effectiveExtraArgs.push(arg);
        }
        args.push("--tools", READ_ONLY_PI_TOOLS.join(","));
      } else {
        effectiveExtraArgs.push(...extraArgs);
      }
      args.push("-e", extension);
      if (providerEntry) args.push("-e", providerEntry);
      args.push(...effectiveExtraArgs);
      if (this.routed && c.model) {
        args.push("--model", c.model);
        if (c.effort) args.push("--thinking", c.effort);
      }
      const { rpcFactory } = options;
      const spawnOptions = { binary, cwd, env, args };
      rpc = rpcFactory ? rpcFactory(spawnOptions) : PiRpcClient.spawn(spawnOptions);
      const engine: Engine = {
        rpc,
        token,
        agentDir,
        managedRoot: home && layout.root,
        acpBoundarySteer,
        acpTarget,
      };
      if (this.life.phase === "starting") this.life.cancel = cancel;

      // Pi creates the session JSONL file lazily on the first persisted message; harden it once it appears.
      let hardened = !!c.piSessionDir;
      rpc.on("event", (frame) => {
        if (this.engine !== engine || !current()) return;
        if (!this.fileMaterialized && this.file && fs.existsSync(this.file))
          this.fileMaterialized = true;
        if (
          !hardened &&
          this.fileMaterialized &&
          this.file &&
          relativeUnder(dir, path.dirname(this.file)) === ""
        ) {
          storage.restrictPrivateFile(this.file, layout.root);
          hardened = true;
        }
        this.frame(obj(frame));
      });
      rpc.once("closed", (error: Error) => {
        if (this.engine === engine)
          void this.close(error.message).catch((closeError: unknown) => {
            console.warn("[pi] process close cleanup failed:", closeError);
          });
        else this.bridge.unregisterSession(token);
      });

      await this.loadCatalog(engine, generation);
      if (generation !== this.generation) throw new Error("Pi startup identity mismatch");
      if (!resuming) engine.replayModel = this.catalog.applied;
      this.set({ phase: "ready", engine });
      if (!options.catalogOnly)
        this.observer?.onSpawn({
          mode: resuming ? "resume" : "cold",
          startupMs: performance.now() - startedAt,
        });
      this.emit("commands", this.getCommands());
      this.emit("thinking_levels");
      if (this.childRoot || this.children.targets.length)
        void reconcile().finally(() => this.refreshIdleState());
    } catch (e) {
      await cancel();
      if (generation === this.generation) this.provider.dispose();
      throw e;
    }
  }

  private async loadCatalog(engine: Engine, generation: number, replacement?: PanelReadyReport) {
    const c = this.config,
      options = this.options;
    const timeoutMs = options.readyTimeoutMs ?? 15_000;
    const query = <C extends Command>(command: C) =>
      engine.rpc.call(command, undefined, { timeoutMs });
    const [state, ready, { models }, { commands }, levels] = await Promise.all([
      query("get_state"),
      replacement ?? this.bridge.waitForReady(engine.token, timeoutMs),
      query("get_available_models"),
      query("get_commands"),
      query("get_available_thinking_levels").catch((error: unknown) => {
        if (replacement) throw error;
        return undefined;
      }),
    ]);

    if (generation !== this.generation || state.sessionId !== this.sessionId)
      throw new Error("Pi startup identity mismatch");
    if (this.file && (!state.sessionFile || !samePathOrId(this.file, state.sessionFile)))
      throw new Error("Pi resumed a different session file");
    if (this.childRoot) {
      const childId = ready.subagentsSessionId;
      if (!childId || !ready.requiredExtensionsRegistered)
        throw Error("Pi subagent RPC unavailable");
      if (
        replacement &&
        childId !== state.sessionId &&
        (!state.sessionFile || !samePathOrId(state.sessionFile, childId))
      )
        throw Error("Pi reloaded a different subagent session");
    }
    if (replacement && (state.isStreaming || state.isCompacting || state.pendingMessageCount))
      throw Error("Pi did not reload the idle session");

    this.file = state.sessionFile ?? null;
    if (this.file && fs.existsSync(this.file)) this.fileMaterialized = true;
    this.catalog.effort = state.thinkingLevel;
    this.catalog.levels = levels?.levels;
    this.catalog.applied = state.model && `${state.model.provider}/${state.model.id}`;
    this.catalog.load(models, commands, engine.agentDir, options.catalogOnly);
    if (!this.routed && (!c.model || this.catalog.applied === c.model)) this.catalog.validate();
    if (!this.routed && !options.catalogOnly) {
      // A resumed (e.g. aside-forked) session reports the thinking level its
      // history parked at; apply this agent's configured model/effort now so
      // the first send does not silently run at the parent's effort.
      await this.catalog.apply(engine.rpc, undefined, () => generation === this.generation);
    }
  }

  async reload(): Promise<void> {
    const held = this.isolationHold?.kind === "unverified" ? this.isolationHold : undefined;
    const requireIdle = () => {
      if (
        this.disposed ||
        (this.dispatchBlocked && this.isolationHold !== held) ||
        this.stopping ||
        this.resetting ||
        this.turn ||
        this.children.targets.length ||
        this.backgroundTaskList.length ||
        this.pendingUiDialogs.length
      )
        throw Error("Pi reload requires an idle session with no active subagents");
    };
    if (this.isolationHold?.kind === "tracked") await this.verifyIsolationCleared();
    requireIdle();
    if (this.deployBusy) throw Error("Pi reload requires an idle session");

    // Reserve dispatch before cold startup, without creating a Turn or a delivery receipt.
    this.reloading = true;
    this.syncRunState();
    try {
      const warm = this.engine;
      await this.ensureStarted();
      const engine = this.engine;
      if (
        !engine ||
        !this.catalog.commands.some(
          ({ name, source }) => source === "extension" && name === "yaat-reload",
        )
      )
        throw Error("Pi reload is unavailable");
      const check = () => {
        if (this.engine !== engine || this.life.phase !== "ready")
          throw Error("Pi reload cancelled");
        requireIdle();
      };
      check();
      if (this.childRoot) {
        // Recovery reconciles known run IDs only. A cold panel can have no saved
        // targets while the native session still owns running or queued children.
        const status = await this.bridge.request(engine.token, {
          kind: "subagents",
          method: "status",
        });
        const runs = obj(obj(status).asyncSnapshot).runs;
        if (!Array.isArray(runs)) throw Error("Unable to verify Pi subagent status");
        if (rows(runs).some(({ state }) => state === "running" || state === "queued"))
          throw Error("Pi reload requires an idle session with no active subagents");
        check();
      }
      if (warm === engine && engine.managedRoot)
        prepareControlledPiAgentHome(this.config, engine.managedRoot);
      const timeoutMs = this.options.readyTimeoutMs ?? 15_000;
      try {
        const { report, signal } = await this.bridge.reload(
          engine.token,
          timeoutMs,
          async (instanceId) => {
            const receipt = await engine.rpc.input("prompt", `/yaat-reload ${instanceId}`, {
              timeoutMs,
              onBeforeWrite: check,
            });
            if (receipt?.disposition !== "handled") throw Error("Pi did not handle reload");
          },
        );
        check();
        await this.loadCatalog(engine, this.generation, report);
        signal.throwIfAborted();
        check();
        this.emit("commands", this.getCommands());
        this.emit("thinking_levels");
        this.releaseUnverifiedIsolation();
      } catch (error) {
        // Never dispatch against an unverified or partially replaced extension runner.
        if (this.engine === engine) await this.close("Pi reload failed");
        throw error;
      }
    } finally {
      this.reloading = false;
      this.syncRunState();
    }
  }

  async send(
    input: string | host.PromptEnvelope,
    hooks?: host.SendHooks,
  ): Promise<host.SendReceipt> {
    if (this.idleRetirement && !(await this.waitForRetirement()))
      return rejected("Pi dispatch cancelled");
    if (this.isolationHold && !(await this.verifyIsolationCleared()))
      return rejected("ACP process isolation is not confirmed");
    if (this.dispatchBlocked || (this.life.phase === "closing" && this.life.isolation === "proxy"))
      return rejected("ACP process isolation is not confirmed");
    if (this.disposed || this.isRunning || this.routing)
      return rejected("Pi session is busy or disposed", !this.disposed);
    if (this.life.phase === "ready" && this.life.engine.rpc.stdinEnded) {
      await this.close("Pi stdin ended");
      if (this.dispatchBlocked) return rejected("ACP process isolation is not confirmed");
      if (this.disposed || this.isRunning || this.routing)
        return rejected("Pi session is busy or disposed", !this.disposed);
    }
    const envelope = typeof input === "string" ? { inputId: randomUUID(), text: input } : input;
    const turn = (this.opening = new Turn(envelope));
    const compact =
      envelope.panelContext === undefined &&
      /^\/compact(?:\s+([\s\S]+))?$/.exec(envelope.text.trim());

    try {
      this.syncRunState();
      const images = attachments(this.config.uploadsDir, envelope.attachmentIds);
      if (compact && images?.length) throw new Error("/compact does not accept attachments");
      await this.ensureStarted();

      const engine = this.engine!;
      const model =
        this.catalog.find(this.config.model)?.id ?? this.config.model ?? this.catalog.applied;
      const policy = this.provider.preflight(envelope.text, model);
      if (policy) throw new Error(policy);
      await this.applyOptions(
        engine,
        this.routed && model ? { model, effort: this.config.effort } : undefined,
      );
      if (this.opening !== turn || this.life.phase !== "ready" || this.engine !== engine)
        throw new Error("Pi is already processing a turn");

      if (!compact) await this.precompactReplay(engine, turn, envelope);
      else if (
        this.catalog.applied &&
        this.catalog.replaysContext(this.catalog.applied) &&
        this.catalog.find()?.provider === bundledProvider.id
      ) {
        // An older checkpoint may itself be the leaf Pi refuses to compact.
        await this.bridge.request(engine.token, {
          kind: "replay_check",
          target: this.catalog.applied,
          pending: [],
        });
      }
      if (this.opening !== turn || this.engine !== engine || (this.turn && this.turn !== turn))
        throw new Error("Prompt dispatch cancelled");
      const wire = encodePrompt(envelope, engine.token);
      this.set({ phase: compact ? "compacting" : "running", engine, turn });
      const onBeforeWrite = () => {
        if (this.turn !== turn) throw new Error("Pi is already processing a turn");
        const attempt = dispatchAttempt(envelope, this.generation, this.native, this.config.cwd);
        hooks?.onBeforeWrite?.(attempt);
        turn.attempt = attempt;
        this.beginProviderTurn();
      };

      if (compact) {
        try {
          await engine.rpc.call(
            "compact",
            { customInstructions: compact[1] || undefined },
            { timeoutMs: 15 * 60_000, onBeforeWrite },
          );
        } catch (error) {
          if (!turn.accepted || this.turn === turn) throw error;
        }
        if (this.turn === turn) {
          turn.accepted = true;
          this.settle(turn, false);
        }
        return { disposition: "handled" };
      }

      const receipt = await engine.rpc.input("prompt", wire, {
        images,
        onBeforeWrite,
        onStarted: () => {
          if (this.opening !== turn) return;
          this.opening = undefined;
          this.set({ phase: "running", engine, turn });
        },
        timeoutMs: envelope.text.startsWith("/quota") ? 50_000 : undefined,
      });

      const disposition = receipt?.disposition;
      if (disposition === "started") return { disposition };
      if (disposition !== "handled") throw new Error("Pi returned an unknown prompt disposition");
      engine.replayModel = undefined; // An extension command can change the active branch.
      this.releasePrompt(turn);
      return envelope.panelContext !== undefined
        ? rejected("Pi did not run the paired prompt")
        : { disposition };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Pre-write errors and explicit RPC rejections leave the process clean; post-write transport errors do not.
      if (!turn.attempt || error instanceof PiRpcResponseError) {
        const message =
          error instanceof PiRpcResponseError ? this.provider.explain(reason) : reason;
        this.releasePrompt(turn);
        return rejected(message, /already processing/i.test(reason) || undefined);
      }
      if (this.turn === turn || this.opening === turn) await this.close(reason);
      throw error;
    } finally {
      if (this.opening === turn) {
        this.opening = undefined;
        this.syncRunState();
      }
    }
  }

  private async precompactReplay(engine: Engine, turn: Turn, envelope: host.PromptEnvelope) {
    const target = this.catalog.applied;
    if (!target || target === engine.replayModel || !this.catalog.replaysContext(target)) return;
    const command = envelope.panelContext === undefined && /^\/([^\s]+)/.exec(envelope.text);
    if (
      command &&
      this.catalog.commands.some(
        ({ name, source }) => source === "extension" && name === command[1],
      )
    )
      return;

    const current = () => {
      if (this.opening !== turn || this.engine !== engine || this.catalog.applied !== target)
        throw new Error("Prompt dispatch cancelled");
    };
    const checkReplay = async () => {
      const isAcp = this.catalog.find()?.provider === bundledProvider.id;
      const result = await this.bridge.request(
        engine.token,
        {
          kind: "replay_check",
          target,
          ...(isAcp && {
            pending: pendingText(envelope),
            // Shorter than the 60s host bridge timeout so the extension aborts
            // and cleans up a stalled agy restore before the host rejects dispatch.
            timeoutMs: 50_000,
          }),
        },
        isAcp ? 60_000 : undefined,
      );
      current();
      if (typeof result !== "boolean") throw new Error("Pi replay estimation returned no result");
      return result;
    };
    const needsCompaction = await checkReplay();
    if (this.life.phase !== "ready") throw new Error("Pi is already processing a turn");
    if (needsCompaction) {
      // Compaction writes only a checkpoint. The delivery fence belongs to the prompt below.
      this.set({ phase: "precompacting", engine, turn });
      try {
        await engine.rpc.call("compact", undefined, {
          timeoutMs: 15 * 60_000,
          onBeforeWrite: current,
        });
        current();
      } catch (error) {
        if (!(error instanceof PiRpcResponseError) && this.turn === turn && this.engine === engine)
          await this.close("Pi pre-dispatch compaction did not complete");
        throw error;
      }
      if (await checkReplay())
        throw new Error("The retained Pi context still exceeds the replay budget after compaction");
    }
    engine.replayModel = target;
  }

  private beginProviderTurn() {
    const model = this.catalog.find();
    this.provider.begin(model?.provider, model?.modelId, model?.variants, (content) => {
      if (this.turn && !this.stopping) this.event({ kind: "retry", content });
    });
  }

  private releasePrompt(turn: Turn) {
    if (this.turn !== turn) return;
    this.provider.end();
    this.set({ phase: "ready", engine: this.engine! });
  }
  // Confirm acceptance only once the prompt entry is durable in Pi's JSONL log,
  // not merely written to stdin, so crash recovery never drops or double-sends.
  private acknowledge(turn: Turn, expected = turn.envelope?.text) {
    const attempt = turn.attempt;
    if (turn.accepted || !attempt || !persistedInput(attempt, this.config.cwd, expected)) return;
    turn.accepted = true;
    this.syncSteerTurn();
    const { inputId, reportId, generation } = attempt;
    this.emit("user_message_accepted", { inputId, reportId, generation });
    this.mark(turn, "user", "stepEnd", attempt.inputId);
  }

  private mark(
    turn: Turn,
    kind: LifecycleRecord["kind"],
    marker: LifecycleRecord["marker"],
    stepId: string,
    detail: Partial<LifecycleRecord> = {},
  ) {
    const trigger = turn.envelope?.trigger ?? "auto";
    this.log?.({ turnId: turn.id, stepId, kind, marker, at: Date.now(), trigger, ...detail });
  }

  private uncertain(turn: Turn, reason: string) {
    this.acknowledge(turn);
    if (turn.steer)
      this.finishSteer(turn, turn.steer, turn.steer.writing ? "outcome_unknown" : "rejected");
    if (turn.attempt && !turn.accepted)
      this.emit("prompt_outcome_unknown", { inputId: turn.attempt.inputId, reason });
  }

  // Claim a queued steer only inside onBeforeWrite while the extension's turn_end
  // window is still open; finish as "read" only after Pi echoes it and starts work.
  private async steerBoundary(open: () => boolean) {
    const engine = this.engine;
    const turn = this.turn;
    const turnId = this.steerTurnId;
    const valid = () => this.turn === turn && this.steerTurnId === turnId && open();
    if (!engine || !turn || !turnId || turn.steer || !valid()) return;
    const input = this.boundary?.(PiProviderAdapter.capabilities(turn.provider).explicitSteer);
    if (!input) return;
    const wire = `[Panel input ${input.envelope.inputId}]\n${input.envelope.text}`;
    const pending: PendingSteer = { input, wire, writing: false, observed: false };
    turn.steer = pending;
    try {
      await engine.rpc.input("steer", wire, {
        images: attachments(this.config.uploadsDir, input.envelope.attachmentIds),
        timeoutMs: 1500,
        onBeforeWrite: () => {
          if (!valid() || !input.claim()) throw new Error("Boundary expired");
          if (turn.steer !== pending || !valid()) throw new Error("Boundary expired");
          pending.writing = true;
        },
        onResponse: (data, rejected) => {
          const disposition = obj(data).disposition;
          if (rejected) this.finishSteer(turn, pending, "rejected");
          else if (disposition !== "queued")
            this.finishSteer(
              turn,
              pending,
              disposition === "handled" ? "handled" : "outcome_unknown",
            );
        },
      });
    } catch {
      this.finishSteer(turn, pending, pending.writing ? "outcome_unknown" : "rejected");
    } finally {
      this.refreshIdleState();
    }
  }

  private finishSteer(
    turn: Turn,
    pending: PendingSteer,
    outcome: Parameters<BoundarySteer["finish"]>[0],
  ) {
    if (turn.steer !== pending) return;
    turn.steer = undefined;
    pending.input.finish(outcome);
  }

  private confirmSteer(turn: Turn) {
    const pending = turn.steer;
    if (pending?.observed && !this.interruptPending) {
      turn.reply.split();
      turn.speed.reset();
      this.finishSteer(turn, pending, "read");
    }
  }

  private announceWake(turn: Turn, content?: string) {
    turn.wakePending = false;
    this.event({ kind: "notice", level: "wakeup", content: content || "Pi carried on" });
  }

  private frame(f: Row) {
    const pending = this.turn?.settling;
    if (pending) {
      const owner = this.engine;
      const children = this.children;
      void pending.drained.then(() => {
        if (this.engine === owner && this.children === children) this.frame(f);
      });
      return;
    }
    if (f.type === "extension_ui_request")
      return this.extUi.handle(f as unknown as RpcExtensionUIRequest);
    const engine = this.engine!;

    // Autonomous wakes arrive with no turn (or before send() reaches onBeforeWrite);
    // if send() already wrote stdin, keep `opening` so onStarted restores its Turn.
    if (f.type === "agent_start" && (!this.turn || this.turn === this.opening)) {
      const opening = this.opening;
      if (!opening?.attempt) this.opening = undefined;
      const turn = new Turn();
      this.set({ phase: "running", engine, turn });
      if (!opening?.attempt) {
        this.beginProviderTurn();
        // Wait for the triggering custom message before falling back to a generic wake.
        turn.wakePending = true;
      }
    }

    let turn = this.turn;
    if (f.type === "agent_start" && turn && this.life.phase === "running") {
      turn.steerCycleId = randomUUID();
      turn.provider = this.catalog.applied?.split("/", 1)[0];
      if (PiProviderAdapter.capabilities(turn.provider).stateful) this.acpBound = true;
      this.syncSteerTurn();
    } else if (f.type === "agent_end" && turn) {
      turn.steerCycleId = undefined;
      this.syncSteerTurn();
    }
    const history = () => compactionEntries(this.native, this.config.cwd);
    const reason = this.life.phase === "precompacting" ? "pre-dispatch" : f.reason;

    if (f.type === "compaction_start") {
      const startedAt = Date.now();
      if (
        f.reason === "manual" &&
        this.life.phase === "compacting" &&
        this.opening?.attempt &&
        this.opening === turn
      ) {
        turn = this.opening;
        this.opening = undefined;
        turn.accepted = true;
        this.set({ phase: "compacting", engine, turn });
        this.emit("user_message_accepted", { inputId: turn.envelope!.inputId });
      }
      if (!turn) this.set({ phase: "compacting", engine, turn: (turn = new Turn()) });
      turn.compacting = { startedAt };
      turn.stepStartedAt = undefined;
      turn.firstDeltaAt = undefined;
      turn.firstDelta = false;
      this.emit("compaction_changed");
      this.syncSteerTurn();
      if (this.log) turn.compacting.floor = history()?.length;
      const start: host.StreamEvent = {
        kind: "compact",
        phase: "started",
        content: `Compacting context (${String(reason)})`,
      };
      // Pi starts before the hook can test the new suffix. Keep controls live
      // while holding only the banner after a deterministic budget rejection.
      if (turn.thresholdBlocked && reason === "threshold") turn.compacting.deferred = start;
      else this.event(start);
      return;
    }

    if (f.type === "compaction_end") {
      if (f.willRetry) this.provider.retry();
      const at = Date.now();
      const window = this.catalog.find()?.contextWindow;
      const active = turn?.compacting;
      const blocked =
        reason === "threshold" &&
        f.aborted === true &&
        !f.errorMessage &&
        active?.failure === replayBudgetFailure;
      const { event, marker } = completedCompaction(
        { ...f, reason },
        window,
        history,
        active?.floor,
        active?.failure,
      );
      if (turn) {
        const durationMs = active && Math.max(0, at - active.startedAt);
        if (marker)
          this.mark(turn, "compaction", "compaction", randomUUID(), { ...marker, at, durationMs });
        turn.thresholdBlocked = blocked;
        turn.compacting = undefined;
      }
      if (marker) this.mediaContext = undefined;
      if (event.context !== undefined) this.context = event.context;
      this.emit("compaction_changed");
      if (!active?.deferred || !blocked) {
        if (active?.deferred) this.event(active.deferred);
        this.event(event);
      }
      if (turn && this.life.phase === "compacting") {
        if (turn.envelope) {
          if (f.errorMessage) this.event({ kind: "error", content: event.content });
          this.settle(turn, f.aborted === true);
        } else this.set({ phase: "ready", engine });
      }
      this.syncSteerTurn();
      return;
    }

    const msg = obj(f.message);
    if (!turn || this.life.phase === "precompacting") return;

    if (f.type === "message_start" && msg.role === "assistant") {
      const provider = str(msg.provider);
      if (PiProviderAdapter.capabilities(provider, msg.api).stateful) this.acpBound = true;
      if (provider) {
        turn.provider = provider;
        this.syncSteerTurn();
      }
      if (turn.wakePending) this.announceWake(turn);
      turn.reply.nextMessage();
      turn.stoppedMessage = undefined;
      turn.failure = undefined;
      turn.reset = 0;
      turn.ultraLimit = undefined;
      turn.modelStep = randomUUID();
      turn.stepStartedAt = Date.now();
      turn.firstDeltaAt = undefined;
      turn.firstDelta = false;
      const trigger = turn.steer?.observed
        ? (turn.steer.input.envelope.trigger ?? "user")
        : turn.nextTrigger || (turn.accepted ? (turn.envelope?.trigger ?? "user") : "auto");
      this.mark(turn, "model", "stepStart", turn.modelStep, { model: str(msg.model), trigger });
      turn.nextTrigger = "continuation";
    } else if (f.type === "message_update") {
      const update = obj(f.assistantMessageEvent);
      if (!turn.firstDelta && update.delta && turn.modelStep) {
        turn.firstDelta = true;
        turn.firstDeltaAt = Date.now();
        this.mark(turn, "model", "firstDelta", turn.modelStep);
      }
      if (update.nativeActivity === true) {
        if (update.type === "thinking_end" && update.nativeTool) {
          this.confirmSteer(turn);
          this.nativeTool(turn, update.nativeTool as NativeTool);
        }
        return;
      }
      const content = str(update.delta ?? update.content) ?? "";
      if (content || update.type === "toolcall_start") this.confirmSteer(turn);
      turn.reply.update(
        Number(update.contentIndex),
        String(update.type),
        content,
        this.event,
        update.backgroundToolActivity === true,
      );
    } else if (f.type === "message_end") {
      if (msg.role === "user" || msg.role === "custom") turn.thresholdBlocked = false;
      if (msg.role === "user") {
        const input = userText(msg.content);
        if (turn.steer && input === turn.steer.wire) turn.steer.observed = true;
        if (this.opening !== turn && input) this.acknowledge(turn, input);
      }
      if (msg.role === "custom") {
        const content = msg.display !== false ? userText(msg.content) : "";
        if (content || msg.customType === "subagent-notify") this.announceWake(turn, content);
      }
      if (msg.role === "assistant") this.assistant(turn, msg);
      this.acknowledge(turn);
    } else if (f.type === "turn_start" || f.type === "turn_end") this.acknowledge(turn);
    else if (f.type === "agent_settled") this.settle(turn, f.aborted === true);
    else if (f.type === "auto_retry_start") {
      turn.nextTrigger = "retry";
      turn.stoppedMessage = undefined;
      turn.failure = undefined;
      turn.reset = 0;
      turn.ultraLimit = undefined;
      turn.modelStep = "";
      turn.stepStartedAt = undefined;
      turn.firstDeltaAt = undefined;
      turn.firstDelta = false;
      this.provider.retry();
      const delay = Math.round(Number(f.delayMs) / 1000);
      this.event({
        kind: "retry",
        content: `Retrying (${String(f.attempt)}/${String(f.maxAttempts)} in ${delay >= 60 ? Math.round(delay / 60) + "m" : delay + "s"}): ${String(f.errorMessage)}`,
      });
    } else if (f.type === "auto_retry_end") {
      const raw = str(f.finalError);
      // Pi echoes the terminal assistant error here, except on cancellation.
      // A replacement error has no corroborating observation from message_end.
      if (f.success === false && raw && raw !== turn.failure?.raw) {
        turn.failure = { raw, content: raw };
        turn.reset = 0;
        turn.ultraLimit = undefined;
      }
      this.event({ kind: "retry", content: "" });
    } else if (String(f.type).startsWith("tool_execution_")) this.tool(turn, f);
  }

  private tokens(tokens: Row, add = false) {
    const { input, output, cacheRead = 0, cacheWrite = 0 } = tokens;
    if (typeof input !== "number" || typeof output !== "number") return;
    const update = (key: keyof host.SessionState["usage"], value: number) =>
      (this.usage[key] = value + (add ? (this.usage[key] ?? 0) : 0));
    update("input_tokens", input);
    update("output_tokens", output);
    update("cache_read_tokens", Number(cacheRead));
    update("cache_creation_tokens", Number(cacheWrite));
  }

  private assistant(turn: Turn, msg: Row) {
    const stepEndAt = Date.now();
    if (["stop", "toolUse", "length"].includes(String(msg.stopReason))) this.confirmSteer(turn);
    rows(msg.content).forEach((b, i) => {
      if (b.type === "text" || (b.type === "thinking" && !b.nativeActivity))
        turn.reply.update(
          i,
          `${b.type}_end`,
          str(b[b.type]) ?? "",
          this.event,
          b.backgroundToolActivity === true,
        );
    });
    const message = msg as unknown as AssistantMessage;
    const { totalTokens, input, output, cacheRead, cacheWrite } = obj(message.usage);
    const speed = isTokenCount(output)
      ? turn.speed.recordStep({
          outputTokens: output,
          stepStartAt: turn.stepStartedAt,
          firstDeltaAt: turn.firstDeltaAt,
          stepEndAt,
        })
      : null;
    turn.stepStartedAt = undefined;
    turn.firstDeltaAt = undefined;
    turn.firstDelta = false;
    if (speed) this.event({ kind: "output_speed", content: "", outputSpeed: speed });
    // Pi's calculateContextTokens describes the whole request at this boundary,
    // including retained output and cache hits. Never accumulate across tool steps.
    const tokens =
      Number(totalTokens) ||
      Number(input) + Number(output) + Number(cacheRead) + Number(cacheWrite);
    const valid = message.stopReason !== "error" && message.stopReason !== "aborted" && tokens > 0;
    const model =
      message.provider && message.model ? `${message.provider}/${message.model}` : undefined;
    this.engine!.replayModel = valid ? model : undefined;
    if (valid) {
      const window = this.catalog.find(model)?.contextWindow ?? this.catalog.find()?.contextWindow;
      const context = estimatedContext(tokens, window);
      if (context) {
        this.context = context;
        this.emit("context", context);
      }
    }
    if (PiProviderAdapter.capabilities(message.provider, msg.api).stateful) this.acpBound = true;
    turn.stoppedMessage = message.stopReason === "stop" ? message : undefined;
    const classified = message.stopReason === "error" ? this.provider.classify(message) : undefined;
    turn.failure =
      msg.stopReason === "error"
        ? this.provider.diagnose(
            str(msg.errorMessage) || "Pi assistant failed",
            message.diagnostics,
          )
        : undefined;
    turn.refusal = turn.failure ? userText(msg.content) : "";
    const ultra = message.provider === GOOGLE_AI_ULTRA;
    turn.ultraLimit =
      ultra &&
      message.api === "google-interactions" &&
      `${message.provider}/${message.model}` === this.catalog.applied &&
      turn.failure
        ? piUltraLimit(turn.failure.raw, message.model)
        : undefined;
    const native = PiProviderAdapter.capabilities(message.provider, message.api).nativeLimitReset;
    if (native && !ultra && turn.failure)
      turn.failure.rateLimited =
        msg.yaatRateLimited === true ||
        typeof msg.yaatLimitReset === "number" ||
        isRateLimitError(turn.failure.raw);
    const nativeReset =
      native && (!ultra || turn.ultraLimit?.kind === "allowance")
        ? futureReset(msg.yaatLimitReset)
        : undefined;
    turn.reset = classified?.resetsAt ?? nativeReset ?? 0;

    const usage = this.sessionId && piAssistantUsage(this.sessionId, msg);
    if (usage) {
      if (usage.id) this.options.recordUsage?.({ ...usage, id: usage.id });
      this.tokens(usage, true);
    }
    this.mark(turn, "model", "stepEnd", turn.modelStep || randomUUID(), {
      model: str(msg.model),
      ...(usage && {
        inferenceId: usage.id,
        piMessageKey: usage.piMessageKey,
        promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
      }),
    });
  }

  private mediaRead(file: string, native = false) {
    if (this.config.readOnly || !MEDIA_EXT.has(path.extname(file).slice(1).toLowerCase())) return;
    let stat: fs.Stats;
    try {
      // Pi normalizes pasted file references before reading. Native ACP paths are already absolute.
      const raw = native
        ? file
        : file.replace(/^@/u, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu, " ");
      const resolved = raw.startsWith("file://")
        ? fileURLToPath(raw)
        : path.resolve(this.config.cwd, expandHome(raw));
      stat = fs.statSync(resolved);
    } catch {
      return;
    }
    if (!stat.isFile() || !stat.size) return;
    const previous = this.mediaContext?.bytes ?? 0;
    const bytes = previous + stat.size;
    const files = (this.mediaContext?.files ?? 0) + 1;
    this.mediaContext = { bytes, files };
    if (Math.floor(bytes / MEDIA_WARN_BYTES) > Math.floor(previous / MEDIA_WARN_BYTES))
      this.event({
        kind: "notice",
        level: "warning",
        ...(native && { backgroundToolActivity: true }),
        content: `This session has loaded ${files} media file${files === 1 ? "" : "s"} (${(bytes / 1024 / 1024).toFixed(1)} MiB) since the last compaction. Large media can slow each request. Run /compact or inspect media in a subagent.`,
      });
  }

  private nativeTool(turn: Turn, tool: NativeTool) {
    const { id } = tool;
    if (tool.status === "in_progress") {
      turn.tools.set(id, { name: tool.name, start: tool.startedAt, native: true });
      this.mark(turn, "tool", "toolStart", id, { toolCallId: id });
      this.event(turn.reply.nativeUse(tool));
      return;
    }
    if (!tool.hidden) {
      const call = turn.tools.get(id);
      if (!call?.native) return;
      turn.tools.delete(id);
      this.mark(turn, "tool", "toolResult", id, { toolCallId: id });
      this.event({
        kind: "tool_result",
        toolName: call.name,
        toolUseId: id,
        content: tool.content,
        durationMs: tool.durationMs,
        isError: tool.status === "failed",
        ...(call.name === "WebSearch" && tool.status === "completed" && { isMarkdown: true }),
      });
    }
    if (tool.file?.name === "Read") this.mediaRead(tool.file.path, true);
  }

  private tool(turn: Turn, f: Row) {
    const id = str(f.toolCallId),
      name = str(f.toolName);
    if (!id || !name) return;
    const done = f.type === "tool_execution_end",
      result = obj(done ? f.result : f.partialResult);

    if (f.type === "tool_execution_start") {
      const startedAt = Date.now();
      const args = obj(f.args);
      if (SUBAGENT_RUN_TOOLS.has(name)) this.children.start(id, args, name);
      const use = formatPiToolUse(name, args, this.ownerTools, this.tools?.tools);
      turn.tools.set(id, {
        name: use.toolName,
        start: startedAt,
        readPath: name === "read" ? str(args.path ?? args.file_path) : undefined,
      });
      this.mark(turn, "tool", "toolStart", id, { toolCallId: id });
      this.event({ kind: "tool_use", ...use, toolUseId: id, startedAt });
      return;
    }

    const content = done ? extractPiToolResultText(result.content) : undefined;
    if (SUBAGENT_RUN_TOOLS.has(name)) {
      this.children.tool(id, result.details, done, {
        isError: done && f.isError === true,
        content,
        userStop: this.interruptPending,
      });
    }
    if (f.type === "tool_execution_update" && turn.tools.has(id)) this.emit("stream_progress");
    if (done) {
      const call = turn.tools.get(id);
      turn.tools.delete(id);
      this.mark(turn, "tool", "toolResult", id, { toolCallId: id });
      this.event({
        kind: "tool_result",
        toolName: call?.name ?? name,
        toolUseId: id,
        content: content ?? "",
        isError: f.isError === true,
        durationMs: call && Date.now() - call.start,
      });
      if (call?.readPath && f.isError === false) this.mediaRead(call.readPath);
    }
  }

  private settle(turn: Turn, interrupted: boolean) {
    if (this.turn !== turn) return;
    if (turn.settling) {
      turn.settling.interrupted ||= interrupted;
      return;
    }
    const draining = turn.stoppedMessage && this.provider.draining;
    if (draining) {
      const pending = (turn.settling = { interrupted, drained: draining });
      void draining.then(() => {
        turn.settling = undefined;
        this.settle(turn, pending.interrupted);
      });
      return;
    }
    const engine = this.engine!;
    turn.steerCycleId = undefined;
    this.syncSteerTurn();
    // Pi may retain a native queued steer after abort; settlement alone is not a rejection.
    this.uncertain(turn, "Pi settled without confirming the input");
    this.cancelDialogs();
    // Synchronous foreground subagent calls cannot outlive turn settlement.
    this.children.endForeground({ userStop: this.interruptPending });
    if (!turn.envelope || turn.accepted)
      this.emit("agent_settled", { inputId: turn.envelope?.inputId });

    this.recordTurnUsage(turn.startedAt);
    // A newer primary stream can complete between message_end and agent_settled.
    const swallowed = turn.stoppedMessage && this.provider.classify(turn.stoppedMessage);
    if (swallowed?.error && this.stopping) interrupted = true;
    // tool_execution_start/end own this map across assistant slices. An absent
    // result is not a failure receipt: the tool may already have had side effects.
    const verifyTools = !!swallowed?.error && turn.tools.size > 0;
    const localTransport = swallowed?.error !== undefined && swallowed.localTransport === true;
    for (const [id, call] of turn.tools)
      if (call.native)
        this.nativeTool(turn, {
          id,
          status: "failed",
          content: interrupted ? "Interrupted" : "No result received",
          durationMs: Math.max(0, Date.now() - call.start),
        });
    const failure = swallowed?.error
      ? {
          raw: swallowed.error,
          content:
            swallowed.error +
            (verifyTools
              ? " A tool has no recorded result. Verify its effects before retrying; no automatic retry will run."
              : ""),
        }
      : turn.failure;
    const canRecover = failure && turn.accepted && !interrupted;
    const ultraLimit = canRecover && !this.stopping ? turn.ultraLimit : undefined;
    const ultraReset =
      ultraLimit?.kind === "allowance"
        ? (futureReset(turn.reset) ?? futureReset(ultraLimit.resetsAt))
        : undefined;
    const limit: SessionEventMeta["limit"] =
      ultraLimit?.kind === "allowance"
        ? {
            resetsAt: ultraReset || Date.now() / 1000 + 30 * 60,
            refusalText: turn.refusal,
            ...(!ultraReset && { rateLimitType: "ultra_cooldown" }),
          }
        : canRecover && !turn.ultraLimit && futureReset(turn.reset)
          ? { resetsAt: turn.reset, refusalText: turn.refusal }
          : undefined;
    const rateLimit: SessionEventMeta["rateLimit"] =
      ultraLimit?.kind === "unavailable"
        ? { rateLimitType: "ultra_unavailable", turnFinal: true }
        : undefined;
    const terminalSpeed = turn.speed.snapshot();
    const queueCooldown =
      canRecover && !this.stopping && !limit && turn.failure?.rateLimited
        ? { refusalText: turn.refusal }
        : undefined;
    const terminal: host.StreamEvent =
      failure && !interrupted
        ? {
            kind: "error",
            content: failure.content,
            ...((!swallowed?.error || (localTransport && !verifyTools)) &&
              !queueCooldown &&
              !this.stopping &&
              classifyNetworkFailure({
                backend: "pi",
                errorMessage: failure.raw,
                proxyFailure: failure.proxyFailure,
                diagnostics: failure.diagnostics,
              }) === "transient" && { networkFailure: true }),
          }
        : {
            kind: "result",
            content: turn.reply.text,
            effort: this.catalog.effort,
            interrupted,
            ...(terminalSpeed && { outputSpeed: terminalSpeed }),
          };

    if (swallowed?.error) {
      // Fence the old engine before even a synchronous terminal listener can send again.
      const isolated = this.close(swallowed.error, localTransport ? "local" : "proxy");
      // A standalone consumer may not implement workspace recovery.
      void isolated.catch(() => {});
      terminal.context = null;
      this.emitEvent(terminal, {
        isolation: {
          isolated,
          refusalText: swallowed.refusalText,
          retry:
            turn.accepted && !interrupted && !verifyTools && !localTransport
              ? turn.envelope
              : undefined,
          source: "ACP",
        },
      });
      this.emit("done", terminal);
      return;
    }
    const compact = this.life.phase === "compacting";
    const ready: Life = { phase: "ready", engine };
    this.provider.end();
    const readContext = async () => {
      const stats = await engine.rpc.getSessionStats();
      const { tokens, contextWindow, window } = obj(stats.contextUsage);
      const context = estimatedContext(tokens, contextWindow ?? window);
      if (this.life === ready) {
        this.stats = stats;
        this.tokens(obj(stats.tokens));
        this.context = context;
        this.emit("usage", this.usage);
      }
      return context;
    };
    const contextPending =
      compact || engine.rpc.stdinEnded
        ? undefined
        : readContext()
            .catch(() => null)
            .finally(() => this.refreshIdleState());
    this.set(ready);
    terminal.context = compact ? this.context : null;
    const meta: SessionEventMeta | undefined =
      contextPending || limit || rateLimit || queueCooldown
        ? { contextPending, limit, rateLimit, queueCooldown }
        : undefined;
    this.emitEvent(terminal, meta);
    this.emit("done", terminal);
  }

  get pendingUiDialogs() {
    return [...this.questions.requests, ...this.extUi.requests];
  }

  private identity() {
    const { workspaceId = "", agentId = "" } = this.config;
    return { workspaceId, agentId, processGeneration: this.generation };
  }

  respondToUiDialog(
    id: string,
    r: host.UiDialogResponse,
    actor: host.UiDialogResponder = "user",
  ): host.UiDialogResult {
    if (actor !== "user") return "forbidden";
    const question = this.questions.respond(id, r, actor);
    if (question !== "not_found") return question;
    return this.extUi.respond(id, r, actor);
  }

  private cancelDialogs() {
    this.questions.stop();
    this.extUi.cancelAll();
  }

  async stopTask(id: string) {
    const root = this.childRoot ?? this.config.piSubagentsRoot;
    await this.children.stop(id, this.file ?? this.sessionId, root, !!this.engine);
  }

  interrupt(): Promise<boolean> {
    const engine = this.engine;
    if (!engine || !this.turn) return Promise.resolve(false);
    if (this.stopping) return this.stopping;
    if (this.life.phase === "precompacting") return this.stopProcess().then(() => true);
    const timeoutMs = this.options.interruptTimeoutMs ?? 2000;
    const interrupt = async () => {
      const settled = once(this, "done", { signal: AbortSignal.timeout(timeoutMs) });
      try {
        await Promise.all([settled, engine.rpc.call("abort", undefined, { timeoutMs })]);
        return true;
      } catch {
        if (this.engine === engine) await this.close("Pi interrupt not confirmed");
        return false;
      } finally {
        this.stopping = undefined;
        this.refreshIdleState();
        this.syncSteerTurn();
      }
    };
    this.stopping = interrupt();
    this.syncSteerTurn();
    this.questions.stop();
    return this.stopping;
  }

  abort() {
    if (this.life.phase !== "closing")
      void this.stopProcess().catch((error: unknown) => {
        console.warn("[pi] abort cleanup failed:", error);
      });
  }

  private async stopProcess() {
    if (this.turn && this.life.phase !== "precompacting") this.settle(this.turn, true);
    if (this.turn?.settling) {
      const owner = this.engine;
      await once(this, "done");
      if (this.engine !== owner) {
        if (this.life.phase === "closing") await this.life.closed;
        return;
      }
    }
    await this.close("Pi stopped");
  }

  resetContext() {
    if (this.resetting) return;
    // An interrupted turn can still be draining provider evidence. Do not resume that engine.
    this.resetting = this.stopProcess().finally(() => {
      this.resetting = undefined;
    });
    void this.resetting.catch(() => undefined);
    this.file = this.sessionId = null;
    this.fileMaterialized = false;
    this.acpBound = false;
    this.mediaContext = undefined;
    this.context = null;
    // Old runners belong to the retired conversation, not the next session file.
    this.children.endForeground({ processExit: true, userStop: this.interruptPending });
    this.children.endAsync();
    this.children = this.makeSubagents();
  }

  async retireIdleProcess(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.idleRetirement) {
      await this.idleRetirement;
      signal.throwIfAborted();
    }
    if (this.deployBusy) throw new Error("Pi is busy");
    if (!this.engine) return;
    await this.retireEngine(this.engine, "deploy");
    signal.throwIfAborted();
  }

  private async cancelStartup(starting: Extract<Life, { phase: "starting" }>) {
    try {
      await starting.cancel?.();
    } finally {
      // The boot caller owns its rejection. Close still reports any shutdown failure.
      await starting.boot.catch(() => undefined);
    }
  }

  private async close(reason: string, isolation?: "proxy" | "local") {
    if (this.life.phase === "closing") return this.life.closed;
    this.clearIdleTimer();
    if (this.file && !this.fileMaterialized) {
      if (fs.existsSync(this.file)) this.fileMaterialized = true;
      else this.file = null;
    }
    const starting = this.life.phase === "starting" ? this.life : undefined;
    const engine = this.engine,
      turn = this.turn;
    this.children.endForeground({ processExit: true, userStop: this.interruptPending });
    if (this.opening && this.opening !== turn) this.uncertain(this.opening, reason);
    if (turn && !isolation && this.life.phase !== "precompacting") {
      turn.steerCycleId = undefined;
      this.syncSteerTurn();
      for (const [toolUseId, call] of turn.tools)
        this.event({
          kind: "tool_result",
          toolUseId,
          toolName: call.name,
          isError: true,
          content: reason,
        });
      this.uncertain(turn, reason);
      const speed = turn.speed.snapshot();
      const terminal: host.StreamEvent = {
        kind: "error",
        content: reason,
        ...(speed && { outputSpeed: speed }),
      };
      this.event(terminal);
      this.emit("done", terminal);
    }
    this.opening = undefined;
    this.cancelDialogs();
    this.advanceGeneration();
    this.emit("extension_ui", { ...this.identity(), change: { kind: "reset" } });
    this.provider.dispose();
    if (engine) this.bridge.unregisterSession(engine.token);
    const closed = starting
      ? this.cancelStartup(starting)
      : ((isolation ? engine?.rpc.isolateAcp(engine.acpTarget) : engine?.rpc.shutdown()) ??
        Promise.resolve());
    this.set({ phase: "closing", closed, isolation });
    // With no engine the selected model owns the next prompt. An idle retirement
    // has no runState transition to publish the new window.
    if (
      engine &&
      !turn &&
      !this.disposed &&
      this.config.model &&
      this.config.model !== this.catalog.applied
    )
      this.emit("config_applied");
    try {
      await closed;
    } catch (error) {
      if (isolation) this.enterIsolationHold(error);
      throw error;
    } finally {
      this.set({ phase: "idle" });
      if (!this.idleRetirement && (engine || starting)) this.observer?.onClose();
    }
  }

  async dispose() {
    this.disposed = true;
    this.clearIdleTimer();
    if (this.isolationHold?.kind === "tracked") clearTimeout(this.isolationHold.timer);
    if (this.idleRetirement) await this.idleRetirement;
    this.children.endForeground({ processExit: true });
    this.children.closed = true;
    // Detached package runners have their own control inbox, outside the parent process group.
    await Promise.allSettled(this.children.targets.map((t) => this.stopTask(t.taskId)));
    await this.close("Pi disposed");
    if (!this.options.panel) await this.bridge.close();
  }
}
