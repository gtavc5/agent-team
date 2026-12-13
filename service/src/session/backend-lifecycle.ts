import { DEFAULT_IDLE_RETIRE_SECONDS, DEFAULT_MAX_LIVE_BACKENDS } from "../config/config";

export const DEFAULT_BACKEND_IDLE_PROTECTION_MS = 30_000;
export type BackendRetireReason = "idle_ttl" | "lru_cap" | "deploy";

export interface BackendIdentity {
  workspaceId?: string;
  agentId: string;
  backend: "pi" | "codex";
}

export interface ManagedBackend {
  readonly backendLive: boolean;
  readonly canAutoRetire: boolean;
  readonly idleSinceMs: number | null;
  setIdleRetireSeconds(seconds: number): void;
  tryAutoRetire(reason: "idle_ttl" | "lru_cap"): Promise<boolean>;
  setLifecycleObserver(observer: BackendSessionEvents | null): void;
}

export interface BackendSessionEvents {
  onSpawn(info: { mode: "cold" | "resume"; startupMs: number }): void;
  onStateChange(): void;
  onRetire(info: { reason: BackendRetireReason; idleMs: number }): void;
  onClose(): void;
}

export interface BackendObserver {
  track(session: ManagedBackend, identity: BackendIdentity): void;
  untrack(session: ManagedBackend): void;
}

type Policy = { idleRetireSeconds: number; maxLiveBackends: number };
type Entry = { session: ManagedBackend; retiring: boolean };

export class BackendLifecycleCoordinator implements BackendObserver {
  private readonly entries = new Map<ManagedBackend, Entry>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly protectionMs: number;
  private idleRetireSeconds: number;
  private maxLiveBackends: number;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    options: Partial<Policy> & {
      protectionMs?: number;
      now?: () => number;
      log?: (line: string) => void;
    } = {},
  ) {
    this.idleRetireSeconds = options.idleRetireSeconds ?? DEFAULT_IDLE_RETIRE_SECONDS;
    this.maxLiveBackends = options.maxLiveBackends ?? DEFAULT_MAX_LIVE_BACKENDS;
    this.protectionMs = options.protectionMs ?? DEFAULT_BACKEND_IDLE_PROTECTION_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.log(line));
  }

  get liveCount(): number {
    let count = 0;
    for (const session of this.entries.keys()) if (session.backendLive) count++;
    return count;
  }

  track(session: ManagedBackend, id: BackendIdentity): void {
    if (this.closed) return;
    if (!this.entries.has(session)) this.entries.set(session, { session, retiring: false });
    session.setIdleRetireSeconds(this.idleRetireSeconds);
    const label =
      id.workspaceId && id.workspaceId !== "model-catalog"
        ? `${id.backend} ws=${id.workspaceId} agent=${id.agentId}`
        : undefined;
    session.setLifecycleObserver({
      onSpawn: ({ mode, startupMs }) => {
        if (label)
          this.log(
            `[backend] spawn ${label} mode=${mode} startupMs=${Math.round(startupMs)} live=${this.liveCount}`,
          );
        this.evaluate();
      },
      onRetire: ({ reason, idleMs }) => {
        if (label)
          this.log(
            `[backend] retire ${label} reason=${reason} idleSec=${(idleMs / 1000).toFixed(1)} live=${this.liveCount}`,
          );
        this.evaluate();
      },
      onStateChange: () => this.evaluate(),
      onClose: () => this.evaluate(),
    });
    if (session.backendLive) this.evaluate();
  }

  untrack(session: ManagedBackend): void {
    if (!this.entries.delete(session)) return;
    session.setLifecycleObserver(null);
    this.evaluate();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const session of this.entries.keys()) session.setLifecycleObserver(null);
    this.entries.clear();
  }

  configure({ idleRetireSeconds, maxLiveBackends }: Policy): void {
    this.idleRetireSeconds = idleRetireSeconds;
    this.maxLiveBackends = maxLiveBackends;
    for (const session of this.entries.keys()) session.setIdleRetireSeconds(idleRetireSeconds);
    this.evaluate();
  }

  private evaluate(): void {
    clearTimeout(this.timer);
    if (this.closed || this.maxLiveBackends <= 0) return;
    const live = [...this.entries.values()].filter(
      ({ session, retiring }) => session.backendLive && !retiring,
    );
    const needed = live.length - this.maxLiveBackends;
    if (needed <= 0) return;

    const now = this.now();
    let delay = Infinity;
    const ready: { entry: Entry; since: number }[] = [];
    for (const entry of live) {
      if (!entry.session.canAutoRetire) continue;
      const since = entry.session.idleSinceMs;
      if (since === null) continue;
      const age = now - since;
      if (age >= this.protectionMs) ready.push({ entry, since });
      else if (age >= 0) delay = Math.min(delay, this.protectionMs - age);
    }
    if (ready.length < needed && Number.isFinite(delay)) {
      this.timer = setTimeout(() => this.evaluate(), Math.max(1, delay)).unref();
    }
    const selected = ready.sort((a, b) => a.since - b.since).slice(0, needed);
    // A session may notify us synchronously as it starts closing.
    for (const { entry } of selected) entry.retiring = true;
    for (const { entry } of selected) {
      void entry.session
        .tryAutoRetire("lru_cap")
        .catch((error: unknown) => {
          console.warn("[backend] LRU idle retirement failed:", error);
        })
        .finally(() => {
          entry.retiring = false;
          this.evaluate();
        });
    }
  }
}
