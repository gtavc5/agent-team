import { backendForModel } from "../config/presets";
import {
  QuotaMonitor,
  quotaRoutes,
  type QuotaReader,
  type QuotaRefreshOptions,
} from "../quota/monitor";
import { oauthAdapters } from "../quota/oauth";
import { QuotaAdapterRegistry } from "../quota/registry";
import { NATIVE_CODEX, providerId, unavailable, type QuotaReadOptions } from "../quota/schema";
import { ACP, ACP_PREPARE_STEP, inspectAcpRuntime } from "../session/acp/auth";
import type { HostRegistry, LocalHost } from "../session/host";
import { CodexQuotaSource } from "./native-codex-quota";

export interface QuotaReadContext {
  reader: QuotaReader | undefined;
  acpReady: boolean;
}

export interface ServerQuotaServiceDeps {
  hasCodexQuota: () => boolean;
  dispatchAllowed: () => boolean;
  isClosing: () => boolean;
  hasClients: () => boolean;
  hostRegistry: () => HostRegistry;
  broadcastQuota: (quota: ReturnType<ServerQuotaService["state"]>) => void;
}

export class ServerQuotaService {
  private readonly codexQuota: CodexQuotaSource;
  readonly monitor: QuotaMonitor<QuotaReadContext>;
  private acpQuotaReady?: boolean;

  constructor(private readonly deps: ServerQuotaServiceDeps) {
    this.codexQuota = new CodexQuotaSource(deps.hasCodexQuota);
    this.monitor = new QuotaMonitor(
      (quota) => deps.broadcastQuota(this.state(quota)),
      new QuotaAdapterRegistry<QuotaReadContext>(
        [
          this.codexQuota,
          ...[ACP, ...oauthAdapters().map((a) => a.id)].map((id) => ({
            id,
            isConfigured: ({ reader, acpReady }: QuotaReadContext) =>
              (id !== ACP || acpReady) && !!reader?.configured.includes(id),
            unconfiguredReason: ({ reader, acpReady }: QuotaReadContext) =>
              id === ACP && !acpReady && reader?.configured.includes(ACP)
                ? ("waiting for ACP setup" as const)
                : reader
                  ? ("not configured" as const)
                  : ("waiting for Pi session" as const),
            fetchQuota: (
              { reader }: QuotaReadContext,
              _signal: AbortSignal,
              options?: QuotaReadOptions,
            ) =>
              id === ACP && !inspectAcpRuntime().ready
                ? Promise.resolve({ ...unavailable(id), reason: "waiting for ACP setup" as const })
                : reader!.read(id, options),
          })),
        ],
        55_000,
      ),
      deps.dispatchAllowed,
    );
  }

  get inFlight(): boolean {
    return this.monitor.inFlight;
  }

  stop(): void {
    this.monitor.stop();
  }

  state(quota = this.monitor.state()) {
    return { ...quota, acpPrepareStep: ACP_PREPARE_STEP };
  }

  checkAcpReadiness(): void {
    if (this.deps.isClosing()) return;
    const ready = inspectAcpRuntime().ready;
    if (ready === this.acpQuotaReady) return;
    this.acpQuotaReady = ready;
    this.refresh({ providers: [ACP], newlyReadable: ready ? [ACP] : [] });
  }

  refresh(options?: QuotaRefreshOptions): void {
    if (!this.deps.isClosing())
      void this.monitor.refresh(
        () => ({ reader: this.piQuotaReader(), acpReady: inspectAcpRuntime().ready }),
        options,
      );
  }

  providerForModel(model: string): string | undefined {
    if (backendForModel(model) === "codex") return NATIVE_CODEX;
    const parsed = providerId.safeParse(model.split("/", 1)[0]);
    if (!parsed.success) return;
    return this.monitor.state().rows.some((row) => row.provider === parsed.data)
      ? parsed.data
      : undefined;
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
        if (s.provider !== ACP || inspectAcpRuntime().ready) this.monitor.accept(s);
      },
      piReaderReady: (providers) => this.refresh({ newlyReadable: providers }),
      codex: (limits) => {
        if (this.codexQuota.isConfigured())
          this.monitor.accept(this.codexQuota.snapshot(limits, Date.now(), true));
      },
    };
  }

  private piQuotaReader(): QuotaReader | undefined {
    const readers = this.deps
      .hostRegistry()
      .getAll()
      .flatMap((host) => host.quotaReader?.() ?? [])
      .sort((a, b) => b.configured.length - a.configured.length);
    if (readers.length <= 1) return readers[0];
    return quotaRoutes(
      readers,
      (r) => r.configured,
      (r, id, o) => r.read(id, o),
    );
  }
}
