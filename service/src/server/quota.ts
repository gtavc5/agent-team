import {
  QUOTA_AUTO_REFRESH_INTERVAL,
  QUOTA_MANUAL_REFRESH_THROTTLE,
  unavailable,
  type QuotaRow,
  type QuotaState,
  type QuotaSnapshot,
} from "../quota/schema";
import type { QuotaAdapterRegistry } from "../quota/registry";

export interface QuotaReader {
  configured: string[];
  read(provider: string, options?: { force?: boolean }): Promise<QuotaSnapshot>;
}
/** Aggregate readers in preference order. Keep even an empty connected reader distinguishable from no reader. */
export function quotaRoutes<T>(
  owners: T[],
  providers: (owner: T) => string[],
  read: (owner: T, ...args: Parameters<QuotaReader["read"]>) => Promise<QuotaSnapshot>,
): QuotaReader | undefined {
  if (!owners.length) return;
  const byProvider = new Map<string, T>();
  for (const owner of owners)
    for (const id of providers(owner)) if (!byProvider.has(id)) byProvider.set(id, owner);
  return {
    configured: [...byProvider.keys()],
    read: async (id, options) => {
      const owner = byProvider.get(id);
      if (!owner) throw Error("Quota provider is not configured");
      return read(owner, id, options);
    },
  };
}
const MAX_QUOTA_RETRIES = 2;
export interface QuotaRefreshOptions {
  force?: boolean;
  providers?: readonly string[];
  newlyReadable?: readonly string[];
}

// Undefined targets every provider; an empty list targets none.
type ProviderScope = readonly string[] | undefined;
interface QuotaRefresh<C> extends Omit<QuotaRefreshOptions, "force"> {
  context: () => C;
  forcedProviders: ProviderScope;
}

function unionIds(first?: readonly string[], second?: readonly string[]): string[] {
  return [...new Set([...(first ?? []), ...(second ?? [])])];
}

function unionScopes(first: ProviderScope, second: ProviderScope): ProviderScope {
  return first && second ? unionIds(first, second) : undefined;
}

export class QuotaMonitor<C> {
  private providers = new Map<
    string,
    {
      failureAt: number;
      latestAt: number;
      rows: Map<string, QuotaRow & { availabilityAt: number }>;
    }
  >();
  private lastAttempt = new Map<string, number>();
  private readonly retries = new Map<
    string,
    { count: number; timer?: ReturnType<typeof setTimeout> }
  >();
  private readonly shutdown = new AbortController();
  private running = false;
  private refreshing = false;
  private queuedRefresh?: QuotaRefresh<C>;

  constructor(
    private readonly changed: (state: QuotaState) => void,
    private readonly registry: Pick<
      QuotaAdapterRegistry<C>,
      "ids" | "configured" | "unconfigured" | "read"
    >,
    private readonly canRefresh = () => true,
  ) {
    for (const id of registry.ids) this.merge(unavailable(id, 0));
  }
  get inFlight(): boolean {
    return this.running;
  }

  state(): QuotaState {
    return {
      refreshing: this.refreshing,
      rows: [...this.providers.values()].flatMap((p) =>
        [...p.rows.values()].map(({ availabilityAt: _, ...row }) => row),
      ),
    };
  }
  accept(s: QuotaSnapshot, confirmedAt?: number) {
    if (this.shutdown.signal.aborted || !this.merge(s, confirmedAt)) return;
    if (s.availability === "available" || s.reason !== "usage unavailable")
      this.clearRetry(s.provider);
    this.changed(this.state());
  }
  private merge(
    { provider, observedAt, availability, reason, groups }: QuotaSnapshot,
    confirmedAt?: number,
  ): boolean {
    let p = this.providers.get(provider);
    if (!p) {
      if (this.providers.size >= 32) {
        const oldest = [...this.providers]
          .filter(([id]) => !this.registry.ids.includes(id))
          .sort((a, b) => a[1].latestAt - b[1].latestAt)[0];
        if (!oldest || observedAt < oldest[1].latestAt) return false;
        this.providers.delete(oldest[0]);
      }
      this.providers.set(provider, (p = { failureAt: 0, latestAt: 0, rows: new Map() }));
    }
    // A live reader can confirm a provider-cached sample after reconnect. Its
    // windows are still ordered (and aged) by their original observation.
    const availabilityAt = Math.max(observedAt, confirmedAt ?? 0);
    if (
      availabilityAt < p.failureAt ||
      (availability === "available" && confirmedAt === undefined && availabilityAt === p.failureAt)
    )
      return false;
    p.latestAt = Math.max(p.latestAt, observedAt);
    let changed = false;
    if (availability !== "available") {
      p.failureAt = availabilityAt;
      if (!p.rows.size || p.rows.has("")) {
        const observation = { observedAt, availability, reason };
        p.rows.set("", { provider, name: "", availabilityAt, ...observation, windows: [] });
        changed = true;
      }
      for (const [key, row] of p.rows)
        if (
          row.availabilityAt <= availabilityAt &&
          (row.availability !== availability || row.reason !== reason)
        ) {
          p.rows.set(key, { ...row, availability, availabilityAt, reason });
          changed = true;
        }
    } else {
      p.rows.delete("");
      for (const group of groups) {
        const prior = p.rows.get(group.name);
        if (prior && observedAt < prior.observedAt) {
          if (confirmedAt !== undefined && availabilityAt >= prior.availabilityAt) {
            p.rows.set(group.name, {
              ...prior,
              availability: "available",
              availabilityAt,
              reason: undefined,
            });
            changed = true;
          }
          continue;
        }
        if (
          prior?.observedAt === observedAt &&
          prior.availability === "available" &&
          JSON.stringify(prior.windows) === JSON.stringify(group.windows)
        ) {
          prior.availabilityAt = Math.max(prior.availabilityAt, availabilityAt);
          continue;
        }
        if (!prior && p.rows.size >= 32) {
          const oldest = [...p.rows.values()]
            .filter((row) => !groups.some((g) => g.name === row.name))
            .sort((a, b) => a.observedAt - b.observedAt)[0];
          if (!oldest || observedAt < oldest.observedAt) continue;
          p.rows.delete(oldest.name);
        }
        p.rows.set(group.name, {
          provider,
          ...group,
          availabilityAt: Math.max(prior?.availabilityAt ?? 0, availabilityAt),
          availability,
          observedAt,
        });
        changed = true;
      }
    }
    return changed;
  }

  stop(): void {
    this.shutdown.abort();
    this.queuedRefresh = undefined;
    for (const id of this.retries.keys()) this.clearRetry(id);
  }

  private clearRetry(id: string, resetCount = true): void {
    const retry = this.retries.get(id);
    if (!retry) return;
    clearTimeout(retry.timer);
    retry.timer = undefined;
    if (resetCount) this.retries.delete(id);
  }

  private scheduleRetry(id: string, context: () => C): void {
    const count = this.retries.get(id)?.count ?? 0;
    if (count >= MAX_QUOTA_RETRIES) return;
    const timer = setTimeout(
      () => void this.refresh(context, { providers: [id] }),
      QUOTA_AUTO_REFRESH_INTERVAL * 2 ** count,
    ).unref();
    this.retries.set(id, { count: count + 1, timer });
  }

  async refresh(context: () => C, options?: QuotaRefreshOptions) {
    if (this.shutdown.signal.aborted || !this.canRefresh()) return;
    const providers = options?.providers;
    const forcedProviders = options?.force ? providers : [];
    if (this.running) {
      const queued = this.queuedRefresh;
      this.queuedRefresh = {
        context,
        // Keep manual force scoped even when an automatic hint expands the read.
        forcedProviders: unionScopes(queued ? queued.forcedProviders : [], forcedProviders),
        // A full refresh subsumes any queued provider-specific refreshes.
        providers: unionScopes(queued ? queued.providers : [], providers),
        newlyReadable: unionIds(queued?.newlyReadable, options?.newlyReadable),
      };
      return;
    }
    this.running = true;
    try {
      let next: QuotaRefresh<C> | undefined = {
        context,
        forcedProviders,
        providers,
        newlyReadable: options?.newlyReadable,
      };
      while (next && !this.shutdown.signal.aborted) {
        this.queuedRefresh = undefined;
        await this.readProviders(next);
        next = this.queuedRefresh;
      }
    } finally {
      this.running = false;
      const announced = this.refreshing;
      this.refreshing = false;
      if (announced && !this.shutdown.signal.aborted) this.changed(this.state());
    }
  }

  private async readProviders(refresh: QuotaRefresh<C>) {
    const { context, forcedProviders, providers, newlyReadable } = refresh;
    const ctx = context();
    const now = Date.now();
    const run = async (id: string) => {
      if (!this.registry.configured(id, ctx)) {
        this.clearRetry(id);
        this.accept(this.registry.unconfigured(id, ctx, now));
        return;
      }
      const force = !forcedProviders || forcedProviders.includes(id);
      // A newly readable provider can recover without waiting for the previous cooldown.
      const justReady = newlyReadable?.includes(id);
      if (justReady) this.clearRetry(id);
      else {
        const throttle = force ? QUOTA_MANUAL_REFRESH_THROTTLE : QUOTA_AUTO_REFRESH_INTERVAL;
        if (now - (this.lastAttempt.get(id) ?? -Infinity) < throttle) return;
      }
      const rows = [...(this.providers.get(id)?.rows.values() ?? [])];
      if (
        !force &&
        rows.length > 0 &&
        rows.every(
          (r) => r.availability === "available" && now - r.observedAt < QUOTA_AUTO_REFRESH_INTERVAL,
        )
      )
        return;
      if (rows.some((r) => r.reason === "waiting for ACP setup")) {
        this.accept({ ...unavailable(id, now), reason: "checking usage" });
      }
      if (!this.refreshing) {
        this.refreshing = true;
        this.changed(this.state());
      }
      this.lastAttempt.set(id, now);
      this.clearRetry(id, false);
      const result = await this.registry.read(id, ctx, this.shutdown.signal, { force });
      if (this.shutdown.signal.aborted) return;
      this.accept(result, now);
      if (
        result.reason === "usage unavailable" &&
        [...(this.providers.get(id)?.rows.values() ?? [])].some((r) => r.reason === result.reason)
      )
        this.scheduleRetry(id, context);
      else this.clearRetry(id);
    };
    await Promise.all(
      this.registry.ids.filter((id) => !providers || providers.includes(id)).map(run),
    );
  }
}
