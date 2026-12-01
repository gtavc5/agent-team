import { addAbortListener } from "node:events";
import { snapshotSchema, unavailable, type QuotaReadOptions, type QuotaSnapshot } from "./schema";

export interface QuotaProviderAdapter<C> {
  id: string;
  coalescesByCredential?: boolean;
  isConfigured(ctx: C): boolean;
  unconfiguredReason?(ctx: C): QuotaSnapshot["reason"];
  fetchQuota(ctx: C, signal: AbortSignal, options?: QuotaReadOptions): Promise<QuotaSnapshot>;
}

type PendingRead = { abort: AbortController; readers: number; sample: Promise<QuotaSnapshot> };

export class PendingQuotaReads {
  private readonly pending = new Map<string | symbol, PendingRead>();

  async join(
    key: string | symbol,
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<QuotaSnapshot>,
  ): Promise<QuotaSnapshot> {
    signal.throwIfAborted();
    let entry = this.pending.get(key);
    if (!entry) {
      const abort = new AbortController();
      const sample = Promise.resolve().then(() => {
        abort.signal.throwIfAborted();
        return read(abort.signal);
      });
      this.pending.set(key, (entry = { abort, readers: 0, sample }));
    }
    entry.readers++;
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new Error("Quota read aborted", { cause: signal.reason }));
    });
    using _listener = addAbortListener(signal, abort);
    try {
      return await Promise.race([entry.sample, cancelled]);
    } finally {
      if (--entry.readers === 0) {
        this.pending.delete(key);
        if (signal.aborted) entry.abort.abort(signal.reason);
      }
    }
  }
}

export class QuotaAdapterRegistry<C> {
  private readonly adapters = new Map<string, QuotaProviderAdapter<C>>();
  private readonly reads = new PendingQuotaReads();

  constructor(
    adapters: QuotaProviderAdapter<C>[],
    private readonly timeoutMs = 45_000,
  ) {
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.id)) throw new Error(`Duplicate quota adapter: ${adapter.id}`);
      this.adapters.set(adapter.id, adapter);
    }
  }

  get ids() {
    return [...this.adapters.keys()];
  }

  configured(id: string, ctx: C) {
    try {
      return this.adapters.get(id)?.isConfigured(ctx) === true;
    } catch {
      return false;
    }
  }

  unconfigured(id: string, ctx: C, at = Date.now()): QuotaSnapshot {
    return {
      ...unavailable(id, at),
      reason: this.adapters.get(id)?.unconfiguredReason?.(ctx) ?? "not configured",
    };
  }

  async read(
    id: string,
    ctx: C,
    caller?: AbortSignal,
    options?: QuotaReadOptions,
  ): Promise<QuotaSnapshot> {
    const adapter = this.adapters.get(id);
    if (!adapter)
      return { ...unavailable(id), availability: "unsupported", reason: "no quota adapter" };
    if (!this.configured(id, ctx)) return this.unconfigured(id, ctx);
    const at = Date.now();
    try {
      const deadline = AbortSignal.timeout(this.timeoutMs);
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      // Adapters that coalesce internally by token digest use a unique Symbol here so two callers
      // racing across a token refresh do not share the pre-rotation request.
      const key = adapter.coalescesByCredential ? Symbol() : id;
      const raw = await this.reads.join(key, signal, (abort) =>
        adapter.fetchQuota(ctx, abort, options),
      );
      signal.throwIfAborted();
      const sample = snapshotSchema.parse(raw);
      if (sample.provider !== id) throw new Error("Incorrect quota source");
      return sample;
    } catch {
      return { ...unavailable(id, at), reason: "usage unavailable" };
    }
  }
}
