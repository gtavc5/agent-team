import {
  DEFAULT_GEMINI_POOL_PRIORITY,
  GeminiPoolRouter,
  geminiAgyRow,
  type GeminiPool,
} from "../quota/gemini-pools";
import { backendForModel } from "../config/presets";
import { QUOTA_STALE_AFTER } from "../../../shared/quota";
import { QuotaMonitor, type QuotaRefreshOptions } from "../quota/monitor";
import { oauthAdapters, type OAuthQuotaContext } from "../quota/oauth";
import { QuotaAdapterRegistry } from "../quota/registry";
import { NATIVE_CODEX, providerId, unavailable } from "../quota/schema";
import { ACP, ACP_PREPARE_STEP } from "../acp-provider/primitives/constants";
import { type AgyUpdater, inspectAcpRuntime } from "../acp-provider/agy";
import type { LocalHost } from "../session/host";
import { AcpQuotaSource, normalizeAcpSnapshot } from "./acp-quota-source";
import { CodexQuotaSource } from "./native-codex-quota";
import { PiOAuthCredentialStore } from "./pi-oauth-auth";

export interface ServerQuotaServiceDeps {
  geminiPriority: () => readonly GeminiPool[] | undefined;
  hasCodexQuota: () => boolean;
  hasAcpQuota?: () => boolean;
  dispatchAllowed: () => boolean;
  isClosing: () => boolean;
  hasClients: () => boolean;
  piHomeDir?: string;
  hostPiAgentDir?: string;
  agyUpdater?: AgyUpdater;
  broadcastQuota: (quota: ReturnType<ServerQuotaService["state"]>) => void;
}

const hasAcpModel = (models: readonly { id: string }[]) =>
  models.some((m) => m.id.startsWith(`${ACP}/`));

export class ServerQuotaService {
  private readonly codexQuota: CodexQuotaSource;
  private readonly acpQuota: AcpQuotaSource;
  private readonly oauthStore: PiOAuthCredentialStore;
  readonly monitor: QuotaMonitor<OAuthQuotaContext>;
  readonly geminiPools: GeminiPoolRouter;

  constructor(private readonly deps: ServerQuotaServiceDeps) {
    this.geminiPools = new GeminiPoolRouter({
      priority: () => deps.geminiPriority() ?? DEFAULT_GEMINI_POOL_PRIORITY,
      acpReady: () => inspectAcpRuntime().ready,
      acpRows: () => this.monitor.state().rows,
      changed: () => deps.broadcastQuota(this.state()),
    });
    this.codexQuota = new CodexQuotaSource(deps.hasCodexQuota);
    this.acpQuota = new AcpQuotaSource(
      deps.hasAcpQuota ?? (() => false),
      undefined,
      deps.agyUpdater,
    );
    this.oauthStore = new PiOAuthCredentialStore({
      piHomeDir: deps.piHomeDir,
      hostPiAgentDir: deps.hostPiAgentDir,
    });
    this.monitor = new QuotaMonitor(
      (quota) => deps.broadcastQuota(this.state(quota)),
      new QuotaAdapterRegistry<OAuthQuotaContext>(
        [this.codexQuota, this.acpQuota, ...oauthAdapters()],
        55_000,
      ),
      deps.dispatchAllowed,
    );
  }

  get inFlight(): boolean {
    return this.monitor.inFlight || this.oauthStore.inFlight;
  }

  get agyUpdateInFlight(): boolean {
    return this.acpQuota.updateInFlight;
  }

  maybeUpdateAgy(): void {
    if (!this.deps.isClosing()) void this.acpQuota.maybeUpdate(process.env);
  }

  stop(): void {
    this.monitor.stop();
    this.acpQuota.stop();
  }

  async close(): Promise<void> {
    this.stop();
    await this.acpQuota.close();
  }

  state(quota = this.monitor.state()) {
    const hasNative = quota.rows.some((row) => row.provider === NATIVE_CODEX);
    const nativeActive = quota.rows.some(
      (row) =>
        row.provider === NATIVE_CODEX &&
        (row.availability === "available" ||
          (row.reason !== "not configured" &&
            (row.reason !== undefined || this.codexQuota.isConfigured()))),
    );
    const openaiActive =
      !nativeActive &&
      quota.rows.some(
        (row) =>
          row.provider === "openai-codex" &&
          (row.availability === "available" ||
            row.windows.length > 0 ||
            (row.reason !== undefined && row.reason !== "not configured") ||
            this.oauthStore.hasOAuth("openai-codex")),
      );
    const dropCodex = openaiActive ? NATIVE_CODEX : hasNative ? "openai-codex" : undefined;
    const filtered = dropCodex
      ? quota.rows.filter((row) => row.provider !== dropCodex)
      : quota.rows;
    // Ultra has no balance endpoint: project catalog availability and settled provider evidence only.
    const rows = filtered
      .filter((row) => row.provider !== "google-ai-ultra")
      .map((row) =>
        row.provider === ACP && (geminiAgyRow(row) || !row.name) && this.geminiPools.acpActive
          ? { ...row, active: true }
          : row,
      );
    rows.push(this.geminiPools.ultraRow());
    return { ...quota, rows, setupCommand: ACP_PREPARE_STEP };
  }

  onModelsChanged(
    previous: readonly { id: string; backend?: string }[],
    current: readonly { id: string; backend?: string }[],
  ): void {
    this.geminiPools.setModels(current);
    const wasConfigured = hasAcpModel(previous);
    const nowConfigured = hasAcpModel(current);
    if (!nowConfigured && wasConfigured) {
      this.monitor.accept({ ...unavailable(ACP, Date.now()), reason: "not configured" });
    } else if (nowConfigured && !wasConfigured && this.deps.hasClients()) {
      this.refresh({ providers: [ACP], newlyReadable: [ACP] });
    }
  }

  refresh(options?: QuotaRefreshOptions): void {
    if (this.deps.isClosing()) return;
    // Trigger Windows hidden agy updates even when ACP is unready (e.g., < 1.6.4 or logged out).
    this.maybeUpdateAgy();
    void this.monitor.refresh(() => this.oauthStore.context(), options);
  }

  providerForModel(model: string): string | undefined {
    if (backendForModel(model) === "codex") return NATIVE_CODEX;
    const parsed = providerId.safeParse(model.split("/", 1)[0]);
    if (!parsed.success) return;
    return this.monitor.state().rows.some((row) => row.provider === parsed.data)
      ? parsed.data
      : undefined;
  }

  nextCodexReset(): number | undefined {
    const now = Date.now();
    let next: number | undefined;
    // The monitor retains failed observations and separate limit IDs (e.g. other model pools).
    for (const row of this.monitor.state().rows) {
      if (
        row.provider !== NATIVE_CODEX ||
        !/^codex$/i.test(row.name) ||
        row.availability !== "available" ||
        now - row.observedAt >= QUOTA_STALE_AFTER
      )
        continue;
      for (const { resetsAt } of row.windows) {
        if (resetsAt && resetsAt > now && (next === undefined || resetsAt < next)) next = resetsAt;
      }
    }
    return next;
  }

  onCodexQuotaChanged(wasQuotaConfigured: boolean, notify: boolean): void {
    if (!this.codexQuota.isConfigured()) {
      const at = wasQuotaConfigured ? Date.now() : 0;
      this.monitor.accept({ ...unavailable(NATIVE_CODEX, at), reason: "not configured" });
    } else if (notify || (!wasQuotaConfigured && this.deps.hasClients())) {
      this.refresh({
        providers: [NATIVE_CODEX],
        newlyReadable: wasQuotaConfigured ? [] : [NATIVE_CODEX],
      });
    }
  }

  hostCallbacks(): ConstructorParameters<typeof LocalHost>[2] {
    return {
      pi: (s) => {
        if (s.provider !== ACP || inspectAcpRuntime().ready)
          this.monitor.accept(normalizeAcpSnapshot(s));
      },
      codex: (limits) => {
        if (this.codexQuota.isConfigured())
          this.monitor.accept(this.codexQuota.snapshot(limits, Date.now(), true));
      },
    };
  }
}
