import type { WebSocket } from "ws";
import type { HostSessionHandle } from "./handle";

import type { QuotaSnapshot } from "../quota/schema";
import { RunGate } from "../storage/run-gate";
import { PiProviderAdapter, type ProviderProxy } from "./acp/adapter";
import type { BackendObserver } from "./backend-lifecycle";
import type { RateLimitSnapshot } from "./codex-rpc";

import type { SessionConfig, SessionState } from "./types";
import type { Backend, PiAvailableModel } from "../config/presets";
import { CodexSession } from "./codex";
import { PanelBridge } from "./panel-bridge";
import { PiSession } from "./pi";

import type { UsageRecorder } from "./usage-observation";
import { genId } from "../storage/id";

import type { HostInfo } from "../../../shared/workspace-types";
export type { HostInfo };

export type PiConfigUpdate = Parameters<NonNullable<HostSessionHandle["setPiConfig"]>>[0];

export interface Host {
  readonly id: string;
  readonly label: string;
  readonly type: "local";
  readonly connected: boolean;
  getInfo(): HostInfo;
  createSession(agentId: string, config: SessionConfig): HostSessionHandle;
  replaceSession?(agentId: string, config: SessionConfig): HostSessionHandle;
  destroySession(agentId: string): Promise<void>;
  restoreSession(agentId: string, state: SessionState): HostSessionHandle;
  readonly terminals?: {
    attach(socket: WebSocket, workspaceId: string, cwd: string): void;
    remove(workspaceId: string, idleOnly?: boolean): Promise<void>;
    close(): Promise<void>;
  };
  readonly pendingCleanup?: number;
  readonly panelPort?: number;
  getAvailableModels?(filter?: (workspaceId: string | undefined) => boolean): PiAvailableModel[];
  getLiveBackends?(filter?: (workspaceId: string | undefined) => boolean): Set<Backend>;
  setPiConfig?(config: PiConfigUpdate): void;
  discoverPiModels?(config: SessionConfig): Promise<PiAvailableModel[]>;
  close?(): Promise<void>;
}

// Observe the lazy bind, without opening a panel listener just to check a preview.
class HostPanel extends PanelBridge {
  port?: number;
  override async listen() {
    const address = await super.listen();
    this.port = address.port;
    return address;
  }
}

export class LocalHost implements Host {
  readonly id: string;
  readonly label: string;
  readonly type = "local" as const;
  readonly connected = true;
  private sessions = new Map<string, HostSessionHandle>();
  // Catalog-only probes participate in shutdown but not workspace discovery or reload.
  private readonly tracked = new Map<
    string,
    { session: HostSessionHandle; workspaceId?: string; backend: Backend }
  >();
  private panel?: HostPanel;
  get panelPort() {
    return this.panel?.port;
  }
  private closing?: Promise<void>;
  private readonly gate = new RunGate();
  private readonly retiring = new Set<Promise<void>>();

  get pendingCleanup(): number {
    return this.gate.pending;
  }

  constructor(
    id: string,
    label: string,
    private readonly quota?: {
      pi: (snapshot: QuotaSnapshot) => void;
      codex: (limits: RateLimitSnapshot) => void;
    },
    private readonly usageRecorder?: UsageRecorder,
    private readonly ccpaProxy?: () => ProviderProxy | undefined,
    private readonly backendObserver?: BackendObserver,
    private readonly sessionEnv?: () => Record<string, string>,
    readonly terminals?: Host["terminals"],
  ) {
    this.id = id;
    this.label = label;
  }

  getInfo(): HostInfo {
    return { id: this.id, label: this.label, type: this.type, connected: this.connected };
  }

  private piOptions() {
    return {
      panel: (this.panel ??= new HostPanel()),
      provider: new PiProviderAdapter(this.ccpaProxy?.()),
    };
  }

  private track(agentId: string, session: HostSessionHandle, workspaceId?: string) {
    if (this.quota && session instanceof CodexSession)
      session.on("quota", (_local: RateLimitSnapshot, update: RateLimitSnapshot) =>
        this.quota!.codex(update),
      );
    if (this.quota && session instanceof PiSession) session.on("piQuota", this.quota.pi);
    if (this.backendObserver && (session instanceof CodexSession || session instanceof PiSession)) {
      this.backendObserver.track(session, {
        workspaceId,
        agentId,
        backend: session instanceof CodexSession ? "codex" : "pi",
      });
    }
    this.sessions.set(agentId, session);
    const backend = session.getState().config.backend;
    if (backend === "pi" || backend === "codex") {
      this.tracked.set(agentId, { session, workspaceId, backend });
    }
    return session;
  }

  getAvailableModels(filter?: (workspaceId: string | undefined) => boolean): PiAvailableModel[] {
    const models: PiAvailableModel[] = [];
    for (const entry of this.tracked.values()) {
      if (filter && !filter(entry.workspaceId)) continue;
      if (entry.session.getAvailableModels) models.push(...entry.session.getAvailableModels());
    }
    return models;
  }

  getLiveBackends(filter?: (workspaceId: string | undefined) => boolean): Set<Backend> {
    const backends = new Set<Backend>();
    for (const entry of this.tracked.values()) {
      if (filter && !filter(entry.workspaceId)) continue;
      backends.add(entry.backend);
    }
    return backends;
  }

  setPiConfig(config: PiConfigUpdate): void {
    for (const entry of this.tracked.values()) entry.session.setPiConfig?.(config);
  }

  private untrackBackend(session: HostSessionHandle) {
    if (this.backendObserver && (session instanceof CodexSession || session instanceof PiSession)) {
      this.backendObserver.untrack(session);
    }
  }

  protected workspaceUsageRecorder(workspaceId?: string): UsageRecorder | undefined {
    const recorder = this.usageRecorder;
    if (!recorder || !workspaceId) return recorder;
    // Native ownership is established by the backend before emitting a fact.
    return {
      recordUsage: (fact) => recorder.recordUsage({ ...fact, workspaceId }),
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
      this.untrackBackend(old);
      old.removeAllListeners();
      const retirement = this.gate.track(this.disposeSession(old));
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
    this.tracked.delete(agentId);
    this.untrackBackend(session);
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
    if (this.gate.isClosed) throw new Error("LocalHost is closing");
    const cfg = { ...config, agentId };
    const recorder = this.workspaceUsageRecorder(cfg.workspaceId);
    let session: HostSessionHandle;
    if (cfg.backend === "codex") {
      session = restored
        ? CodexSession.fromState({ ...restored, config: cfg }, recorder, this.sessionEnv)
        : new CodexSession(cfg, recorder, this.sessionEnv);
    } else if (cfg.backend === "pi") {
      const options = {
        ...this.piOptions(),
        recordUsage: recorder?.recordUsage,
        sessionEnv: this.sessionEnv,
      };
      session = restored
        ? PiSession.fromState({ ...restored, config: cfg }, options)
        : new PiSession(cfg, options);
    } else {
      throw new Error(`Backend "${cfg.backend ?? "unknown"}" cannot create new sessions`);
    }
    return this.track(agentId, session, cfg.workspaceId);
  }

  async discoverPiModels(config: SessionConfig): Promise<PiAvailableModel[]> {
    if (this.gate.isClosed) return [];
    const agentId = genId("model-catalog");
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
    this.gate.close();
    this.closing ??= Promise.allSettled([
      this.terminals?.close(),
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

  getAvailableModels(filter?: (workspaceId: string | undefined) => boolean): PiAvailableModel[] {
    return this.getAll().flatMap((h) => h.getAvailableModels?.(filter) ?? []);
  }

  getLiveBackends(filter?: (workspaceId: string | undefined) => boolean): Set<Backend> {
    const backends = new Set<Backend>();
    for (const host of this.getAll()) {
      for (const backend of host.getLiveBackends?.(filter) ?? []) backends.add(backend);
    }
    return backends;
  }

  setPiConfig(config: PiConfigUpdate): void {
    for (const host of this.getAll()) host.setPiConfig?.(config);
  }
}
