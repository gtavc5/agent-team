import { createHash } from "node:crypto";
import { z } from "zod";
import { PendingQuotaReads, type QuotaProviderAdapter } from "./registry";
import { QUOTA_AUTO_REFRESH_INTERVAL as TTL, roundedUsedPct, snapshotSchema } from "./schema";
import type { QuotaSnapshot, QuotaWindow } from "./schema";

export interface OAuthQuotaContext {
  hasOAuth(id: string): boolean;
  token(id: string, signal?: AbortSignal): Promise<string | undefined>;
}

function oauthAdapter(
  id: string,
  url: string,
  name: string,
  windows: (raw: unknown) => QuotaWindow[],
  extraHeaders?: (token: string) => Record<string, string>,
): QuotaProviderAdapter<OAuthQuotaContext> {
  const pending = new PendingQuotaReads();
  let login: string | undefined;
  let cached: QuotaSnapshot | undefined;
  return {
    id,
    coalescesByCredential: true,
    isConfigured: (ctx) => ctx.hasOAuth(id),
    async fetchQuota(ctx, signal, options) {
      const observedAt = Date.now();
      const token = await ctx.token(id, signal);
      signal.throwIfAborted();
      // Key both cache validity and in-flight coalescing by a digest of the bearer token so
      // credential rotation invalidates stale samples without retaining raw secrets in memory keys.
      const identity = token && createHash("sha256").update(token).digest("hex");
      if (login !== identity) {
        login = identity;
        cached = undefined;
      }
      if (!token || !identity) throw new Error("Missing OAuth token");
      if (cached && !options?.force && Date.now() < cached.observedAt + TTL) return cached;
      cached = undefined;

      return pending.join(identity, signal, async (transport) => {
        // Refuse redirects so bearer tokens can never be forwarded off the configured origin.
        const response = await fetch(url, {
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
            ...extraHeaders?.(token),
          },
          redirect: "error",
          signal: transport,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Usage endpoint unavailable");
        }
        const raw: unknown = await response.json();
        transport.throwIfAborted();
        const sample = snapshotSchema.parse({
          provider: id,
          observedAt,
          availability: "available",
          groups: [{ name, windows: windows(raw) }],
        });
        if (login === identity) cached = sample;
        return sample;
      });
    },
  };
}

const count = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative());
const kimiDetail = z.object({
  limit: count,
  used: count.optional(),
  remaining: count.optional(),
  resetTime: z.string().optional(),
  resetAt: z.string().optional(),
});
const kimiRatio = z
  .object({ used_ratio: z.number().min(0).max(1), reset_time: z.string().optional() })
  .optional();
const kimiLimit = z.object({
  window: z.object({ duration: count, timeUnit: z.string() }).optional(),
  detail: kimiDetail,
});
const kimiUsage = z.object({
  usages: z
    .object({ limit_5h: kimiRatio, limit_month_total: kimiRatio, limit_month_code: kimiRatio })
    .optional(),
  usage: kimiDetail.optional(),
  limits: z.array(kimiLimit).max(15).optional(),
});
// Prefer normalized `usages` (`5h` and `monthly`, preferring `limit_month_total` over
// `limit_month_code`); fall back to legacy `usage`/`limits[]` only when `usages` is absent.
function kimiWindows(raw: unknown): QuotaWindow[] {
  const { usage, usages, limits } = kimiUsage.parse(raw);
  const monthly = usages?.limit_month_total ?? usages?.limit_month_code;
  if (usages?.limit_5h || monthly) {
    const out: QuotaWindow[] = [];
    for (const [label, b] of [
      ["5h", usages?.limit_5h],
      ["monthly", monthly],
    ] as const) {
      if (!b) continue;
      out.push({
        label,
        usedPct: roundedUsedPct(b.used_ratio, b.used_ratio >= 1),
        ...(b.reset_time && { resetsAt: Date.parse(b.reset_time) }),
      });
    }
    return out;
  }
  const windows = new Map<string, QuotaWindow>();
  const addDetail = (d: z.infer<typeof kimiDetail>, label: string) => {
    const used = d.used ?? (d.remaining !== undefined ? d.limit - d.remaining : undefined);
    if (!d.limit || used === undefined || used < 0 || used > d.limit) return;
    const reset = d.resetTime ?? d.resetAt;
    windows.set(label, {
      label,
      usedPct: roundedUsedPct(used / d.limit, used >= d.limit),
      ...(reset && { resetsAt: Date.parse(reset) }),
    });
  };
  if (usage) addDetail(usage, "weekly");
  for (const [i, { window: w, detail }] of (limits ?? []).entries()) {
    const minutes = w?.timeUnit.includes("MINUTE")
      ? w.duration
      : w?.timeUnit.includes("HOUR")
        ? 60 * w.duration
        : undefined;
    addDetail(
      detail,
      minutes ? (minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`) : `Limit ${i + 1}`,
    );
  }
  return [...windows.values()];
}

const openaiWindow = z.object({
  used_percent: z.number().min(0).max(100),
  limit_window_seconds: z.number().int().positive(),
  reset_at: z.number().int().positive().nullish(),
});
const rateLimit = z.object({
  primary_window: openaiWindow.nullish(),
  secondary_window: openaiWindow.nullish(),
});
const authClaim = "https://api.openai.com/auth";
const account = z.object({ chatgpt_account_id: z.string().min(1).max(128) });

function openaiWindows(raw: unknown): QuotaWindow[] {
  const { primary_window, secondary_window } = z
    .object({ rate_limit: rateLimit })
    .parse(raw).rate_limit;
  return [primary_window, secondary_window]
    .filter((w) => w != null)
    .map((w) => {
      const seconds = w.limit_window_seconds;
      const label =
        seconds === 604800 ? "weekly" : seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds}s`;
      return { label, usedPct: w.used_percent, ...(w.reset_at && { resetsAt: w.reset_at * 1000 }) };
    });
}

export function codexAccountId(token: string): string {
  const payload = Buffer.from(token.split(".")[1], "base64url").toString("utf8");
  const claims = z.object({ [authClaim]: account }).parse(JSON.parse(payload));
  return claims[authClaim].chatgpt_account_id;
}

export const oauthAdapters = (): QuotaProviderAdapter<OAuthQuotaContext>[] => [
  oauthAdapter(
    "openai-codex",
    "https://chatgpt.com/backend-api/wham/usage",
    "Codex",
    openaiWindows,
    (token) => ({ "chatgpt-account-id": codexAccountId(token) }),
  ),
  // Kimi CLI's /usage reads GET <coding base>/usages (ui/shell/usage.py).
  oauthAdapter("kimi-coding", "https://api.kimi.com/coding/v1/usages", "Kimi Code", kimiWindows),
];
