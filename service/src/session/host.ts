import type { CcpaProxy } from "../acp-proxy/proxy";
import type { QuotaSnapshot } from "../quota/schema";
import { PiProviderAdapter } from "./acp/adapter";
import type { RateLimitSnapshot } from "./codex-rpc";
import { EventEmitter } from "events";
import type {
  BackgroundTask,
  CommandInfo,
  PiAvailableModel,
  UiDialogRequest,
  UiDialogResponse,
  UiDialogResult,
  PromptEnvelope,
  InputTrigger,
  RunState,
  SendHooks,
  SendReceipt,
  SessionConfig,
  SessionState,
  UsageStats,
} from "./types";
import { CodexSession } from "./codex";
import { ReadOnlyLegacySession } from "./legacy";
import { PanelBridge } from "./panel-bridge";
import type { QuotaReader } from "../server/quota";
import { PiSession } from "./pi";
import type { PanelToolset } from "../project/tools";
import type { UsageRecorder } from "./usage-observation";

// Claim/finish contract for turn-boundary steering: explicit rejection requeues the item, while
// an unconfirmed write after a crash surfaces `outcome_unknown` without automatic replay.
export interface BoundarySteer {
  envelope: PromptEnvelope;
  claim(): boolean;
  finish(outcome: "read" | "handled" | "rejected" | "outcome_unknown"): void;
}

export interface HostSessionHandle extends EventEmitter {
  sessionId: string | null;
  usage: UsageStats;
  readonly isRunning: boolean;
  readonly dispatchBlocked?: boolean;
  readonly runState?: RunState;
  readonly effectiveEffort?: string | null;
  readonly backgroundTaskList?: BackgroundTask[];
  readonly nextTurnOptions?: { model?: string; effort?: string; fast?: boolean };
  readonly optionsPending?: boolean;
  send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void>;
  steer?(
    message: string,
    inputId: string,
    trigger?: InputTrigger,
    expectedTurnId?: string,
  ): Promise<boolean>;
  readonly steerTurnId?: string | null;
  readonly canSteer?: boolean;
  setBoundarySteerSource?(source: () => BoundarySteer | undefined): void;
  abort(): void;
  resetContext?(): void;
  dispose?(): Promise<void>;
  deployBusy?: boolean;
  retireIdleProcess?(signal: AbortSignal): Promise<void>;
  setEffort?(level: string): void;
  setFastMode?(on: boolean): void;
  setModel?(model: string, effort: string | undefined, fast: boolean): void;
  setGoal?(goal: string | null): void;
  interrupt?(): Promise<boolean>;
  readonly interruptPending?: boolean;
  cancelWake?(): string | null;
  readonly wake?: { at: number; reason: string } | null;
  readonly wakeDue?: boolean;
  takeWake?(): { prompt: string; reason: string } | null;
  setPanelTools?(tools: PanelToolset | null): void;
  setPiConfig?(
    config: Pick<SessionConfig, "piPackages" | "piExcludePackages" | "piOffline" | "piAcp">,
  ): void;
  stopTask?(taskId: string): Promise<void>;
  simulateRateLimit?(info: { rateLimitType?: string; resetsAt?: number }): void;
  getState(): SessionState;
  getContextUsage?(): Promise<Record<string, unknown> | null>;
  getUsageInfo?(): Promise<Record<string, unknown> | null>;
  readonly pendingUiDialogs?: UiDialogRequest[];
  respondToUiDialog?(
    requestId: string,
    response: UiDialogResponse,
  ): UiDialogResult | Promise<UiDialogResult>;
  getAvailableModels?(): PiAvailableModel[];
  getAvailableThinkingLevels?(model: string): string[] | undefined;
  getCommands?(): CommandInfo[];
}

export interface HostInfo {
  id: string;
  label: string;
  type: "local" | "remote";
  connected: boolean;
}

export interface Host {
  readonly id: string;
  readonly label: string;
  readonly type: "local" | "remote";
  readonly connected: boolean;
  getInfo(): HostInfo;
  createSession(agentId: string, config: SessionConfig): HostSessionHandle;
  replaceSession?(agentId: string, config: SessionConfig): HostSessionHandle;
  destroySession(agentId: string): Promise<void>;
  restoreSession(agentId: string, state: SessionState): HostSessionHandle;
  quotaReader?(): QuotaReader | undefined;
  readonly pendingCleanup?: number;
  discoverPiModels?(config: SessionConfig): Promise<PiAvailableModel[]>;
  close?(): Promise<void>;
}

export class LocalHost implements Host {
  readonly id: string;
  readonly label: string;
  readonly type = "local" as const;
  readonly connected = true;
  private sessions = new Map<string, HostSessionHandle>();
  private panel?: PanelBridge;
  private closing?: Promise<void>;
  private readonly retiring = new Set<Promise<void>>();

  get pendingCleanup(): number {
    return this.retiring.size;
  }

  constructor(
    id: string,
    label: string,
    private readonly quota?: {
      pi: (snapshot: QuotaSnapshot) => void;
      piReaderReady: (providers: string[]) => void;
      codex: (limits: RateLimitSnapshot) => void;
    },
    private readonly usageRecorder?: UsageRecorder,
    private readonly ccpaProxy?: () => CcpaProxy | undefined,
  ) {
    this.id = id;
    this.label = label;
  }

  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }

  quotaReader() {
    return this.panel?.quotaReader();
  }

  private piOptions() {
    return {
      panel: (this.panel ??= new PanelBridge(this.quota?.piReaderReady)),
      provider: new PiProviderAdapter(this.ccpaProxy?.()),
    };
  }

  private track(agentId: string, session: HostSessionHandle) {
    if (this.quota && session instanceof CodexSession)
      session.on("quota", (_local: RateLimitSnapshot, update: RateLimitSnapshot) =>
        this.quota!.codex(update),
      );
    if (this.quota && session instanceof PiSession) session.on("piQuota", this.quota.pi);
    this.sessions.set(agentId, session);
    return session;
  }

  protected workspaceUsageRecorder(workspaceId?: string): UsageRecorder | undefined {
    const recorder = this.usageRecorder;
    if (!recorder || !workspaceId) return recorder;
    // Native ownership is established by the backend before emitting a fact.
    return {
      recordUsage: (fact) => recorder.recordUsage({ ...fact, workspaceId }),
      recordJourney: (event) => recorder.recordJourney({ ...event, workspaceId }),
    };
  }

  createSession(agentId: string, config: SessionConfig): HostSessionHandle {
    return this.openSession(agentId, config);
  }

  replaceSession(agentId: string, config: SessionConfig): HostSessionHandle {
    const old = this.sessions.get(agentId);
    const session = this.createSession(agentId, config);
    if (old) {
      // Detach events immediately so the retired process cannot emit stale frames into the
      // replacement session, while tracking disposal so host shutdown still awaits child exit.
      old.removeAllListeners();
      const retirement = this.disposeSession(old);
      this.retiring.add(retirement);
      void retirement
        .finally(() => this.retiring.delete(retirement))
        .catch((error) => {
          console.error(`[host] Could not dispose replaced session ${agentId}:`, error);
        });
    }
    return session;
  }

  async destroySession(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;
    this.sessions.delete(agentId);
    await this.disposeSession(session);
  }

  private async disposeSession(session: HostSessionHandle): Promise<void> {
    if (session.dispose) await session.dispose();
    else session.abort();
  }

  restoreSession(agentId: string, state: SessionState): HostSessionHandle {
    return this.openSession(agentId, state.config, state);
  }

  private openSession(
    agentId: string,
    config: SessionConfig,
    restored?: SessionState,
  ): HostSessionHandle {
    if (this.closing) throw new Error("LocalHost is closing");
    const cfg = { ...config, agentId };
    const recorder = this.workspaceUsageRecorder(cfg.workspaceId);
    let session: HostSessionHandle;
    if (cfg.backend === "codex") {
      session = restored
        ? CodexSession.fromState({ ...restored, config: cfg }, recorder)
        : new CodexSession(cfg, recorder);
    } else if (cfg.backend === "pi") {
      const options = {
        ...this.piOptions(),
        recordUsage: recorder?.recordUsage,
      };
      session = restored
        ? PiSession.fromState({ ...restored, config: cfg }, options)
        : new PiSession(cfg, options);
    } else if (restored) {
      session = new ReadOnlyLegacySession(restored);
    } else {
      throw new Error(`Backend "${cfg.backend ?? "unknown"}" cannot create new sessions`);
    }
    return this.track(agentId, session);
  }

  async discoverPiModels(config: SessionConfig): Promise<PiAvailableModel[]> {
    if (this.closing) return [];
    const agentId = `model-catalog-${Math.random().toString(36).slice(2)}`;
    const session = new PiSession(
      { ...config, agentId },
      { catalogOnly: true, ...this.piOptions() },
    );
    this.sessions.set(agentId, session);
    try {
      await session.ensureStarted();
      return session.getAvailableModels();
    } finally {
      await this.destroySession(agentId);
    }
  }

  close(): Promise<void> {
    this.closing ??= Promise.allSettled([
      ...this.retiring,
      ...[...this.sessions.keys()].map((id) => this.destroySession(id)),
    ]).then(async (results) => {
      await this.panel?.close();
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (errors.length) throw new AggregateError(errors, "LocalHost failed to close sessions");
    });
    return this.closing;
  }
}

export class HostRegistry {
  private hosts = new Map<string, Host>();

  register(host: Host): void {
    this.hosts.set(host.id, host);
  }

  get(id: string): Host | undefined {
    return this.hosts.get(id);
  }

  getDefault(): Host | undefined {
    for (const host of this.hosts.values()) {
      if (host.type === "local") return host;
    }
    return this.hosts.values().next().value;
  }

  getAll(): Host[] {
    return [...this.hosts.values()];
  }

  getAllInfo(): HostInfo[] {
    return this.getAll().map((h) => h.getInfo());
  }
}
