import { QUOTA_STALE_AFTER, type QuotaRow, type QuotaWindow } from "../../../shared/quota";
import { isZh } from "../ui/i18n";
import { tWorkspace } from "../ui/i18n/workspace";

export function quotaTone(pct: number): "danger" | "warn" | "normal" {
  if (pct >= 80) return "danger";
  if (pct >= 50) return "warn";
  return "normal";
}

export function quotaConstraintTone(pct: number, available: boolean): ReturnType<typeof quotaTone> {
  return !available || pct < 80 ? "normal" : pct >= 100 ? "danger" : "warn";
}

export function remaining(used: number) {
  const pct = Math.max(0, Math.min(100, 100 - used));
  return {
    pct,
    text: pct > 0 && pct < 1 ? "<1" : String(Math.round(pct)),
    tone: pct <= 10 ? "critical" : pct <= 25 ? "warning" : "healthy",
  };
}
export function resetCountdown(at: number, now: number) {
  const minutes = Math.ceil((at - now) / 60000);
  if (minutes <= 0) return tWorkspace("quotaAwaitingRefresh");
  const hours = Math.floor(minutes / 60);
  return hours >= 24
    ? `${Math.floor(hours / 24)}d ${hours % 24}h`
    : hours
      ? minutes % 60
        ? `${hours}h ${minutes % 60}m`
        : `${hours}h`
      : `${minutes}m`;
}
export const GOOGLE_AI_ULTRA = "google-ai-ultra";

const PROVIDER_SHORT_LABEL: Record<string, string> = {
  [GOOGLE_AI_ULTRA]: "Google AI Ultra",
  "antigravity-acp": "Agy",
  "openai-codex": "Codex",
  "native-codex": "Codex",
  "kimi-coding": "Kimi",
};

function baseQuotaRowName(row: Pick<QuotaRow, "provider" | "name">): string {
  const name = row.name.trim();
  const provider = row.provider;
  const shortProvider = PROVIDER_SHORT_LABEL[provider] ?? provider;
  if (!name || provider === GOOGLE_AI_ULTRA) return shortProvider;
  if (provider === "antigravity-acp") {
    const label = name.replace(/^antigravity(?:[\s·:/-]+)?/i, "").trim();
    return label ? `Agy: ${label}` : "Agy";
  }
  if (provider === "openai-codex" || provider === "native-codex") {
    if (/^codex$/i.test(name)) return "Codex";
    const sub = name.match(/^codex[\s·:/-]+(.+)$/i);
    return sub ? `Codex: ${sub[1].trim()}` : `Codex: ${name}`;
  }
  if (provider === "kimi-coding") {
    if (/^kimi(?:\s+(?:code|coding))?$/i.test(name)) return "Kimi";
    const sub = name.match(/^kimi(?:\s+(?:code|coding))?[\s·:/-]+(.+)$/i);
    return sub ? `Kimi: ${sub[1].trim()}` : `Kimi: ${name}`;
  }
  const lowerName = name.toLowerCase();
  const lowerProvider = provider.toLowerCase();
  if (lowerName === lowerProvider || lowerName.startsWith(`${lowerProvider} `)) return name;
  return `${provider}: ${name}`;
}

// Disambiguate colliding base labels (e.g. native-codex vs Pi openai-codex on the same account).
export function quotaRowLabels(rows: QuotaRow[]): string[] {
  const bases = rows.map(baseQuotaRowName);
  const providersByBase = new Map<string, Set<string>>();
  for (let i = 0; i < rows.length; i++) {
    let set = providersByBase.get(bases[i]);
    if (!set) {
      set = new Set();
      providersByBase.set(bases[i], set);
    }
    set.add(rows[i].provider);
  }
  return rows.map((row, i) => {
    const base = bases[i];
    if ((providersByBase.get(base)?.size ?? 0) <= 1) return base;
    if (row.provider === "native-codex") return tWorkspace("quotaNativeLabel", { base });
    if (row.provider === "openai-codex") return `${base} (Pi)`;
    return `${base} (${row.provider})`;
  });
}

export function windowLabel(label: string) {
  const trimmed = label.trim();
  if (/^5h$/i.test(trimmed)) return "5H";
  if (/^(7d|weekly|168h)$/i.test(trimmed)) return "7D";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function resetLabel(label: string, at: number, now: number) {
  if (at <= now || label === "5H") return resetCountdown(at, now);
  const date = new Date(at);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export { formatShortDateTime } from "../ui/format";

export function isQuotaStale(row: QuotaRow, now: number): boolean {
  return (
    row.availability === "available" &&
    row.windows.length > 0 &&
    row.observedAt > 0 &&
    now - row.observedAt >= QUOTA_STALE_AFTER
  );
}

export function shortWindowLabel(label: string): string {
  const trimmed = label.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "weekly" || lower === "week" || lower === "7d")
    return tWorkspace("quotaShortWeekly");
  if (lower === "daily" || lower === "day" || lower === "1d") return tWorkspace("quotaShortDaily");
  if (lower === "monthly" || lower === "month" || lower === "30d" || lower === "monthly total")
    return tWorkspace("quotaShortMonthly");
  if (lower === "monthly code") return tWorkspace("quotaShortCode");
  if (lower === "primary") return tWorkspace("quotaShortPrimary");
  if (lower === "secondary") return tWorkspace("quotaShortSecondary");
  return trimmed;
}

export function detailWindowLabel(label: string): string {
  const trimmed = label.trim();
  if (isZh()) {
    const lower = trimmed.toLowerCase();
    if (lower === "weekly" || lower === "week") return tWorkspace("quotaDetailWeekly");
    if (lower === "daily" || lower === "day") return tWorkspace("quotaDetailDaily");
    if (lower === "monthly" || lower === "month") return tWorkspace("quotaDetailMonthly");
    if (lower === "monthly total") return tWorkspace("quotaDetailMonthlyTotal");
    if (lower === "monthly code") return tWorkspace("quotaDetailMonthlyCode");
    if (lower === "primary") return tWorkspace("quotaDetailPrimary");
    if (lower === "secondary") return tWorkspace("quotaDetailSecondary");
    const hours = trimmed.match(/^(\d+)h$/i);
    if (hours) return tWorkspace("quotaDetailHours", { n: hours[1] });
    const days = trimmed.match(/^(\d+)d$/i);
    if (days) return tWorkspace("quotaDetailDays", { n: days[1] });
    const minutes = trimmed.match(/^(\d+)m$/i);
    if (minutes) return tWorkspace("quotaDetailMinutes", { n: minutes[1] });
  }
  if (/^[a-z]/.test(trimmed)) return trimmed[0].toUpperCase() + trimmed.slice(1);
  return trimmed;
}

export function selectSummaryWindows(windows: QuotaWindow[]): QuotaWindow[] {
  if (windows.length <= 2) return windows;
  return windows
    .map((w, i) => ({ w, i }))
    .sort((a, b) => b.w.usedPct - a.w.usedPct || a.i - b.i)
    .slice(0, 2)
    .map((entry) => entry.w);
}

export function quotaAvailabilityLabel(availability: QuotaRow["availability"]): string {
  switch (availability) {
    case "available":
      return tWorkspace("quotaAvailabilityAvailable");
    case "unavailable":
      return tWorkspace("quotaAvailabilityUnavailable");
    case "unsupported":
      return tWorkspace("quotaAvailabilityUnsupported");
  }
}

export function quotaReasonLabel(
  reason: NonNullable<QuotaRow["reason"]> | "waiting for Pi session",
): string {
  switch (reason) {
    case "not configured":
      return tWorkspace("quotaNotConfigured");
    case "waiting for provider setup":
      return tWorkspace("quotaReasonWaitingAcpSetup");
    case "waiting for Pi session":
      return tWorkspace("quotaReasonWaitingPiSession");
    case "checking usage":
      return tWorkspace("quotaReasonCheckingUsage");
    case "usage unavailable":
      return tWorkspace("quotaReasonUsageUnavailable");
    case "no quota adapter":
      return tWorkspace("quotaReasonNoQuotaAdapter");
  }
}

export function quotaWaitingHint(row: QuotaRow): string | undefined {
  switch (row.reason) {
    case "not configured":
      return tWorkspace("quotaNotConfigured");
    case "waiting for provider setup":
      return tWorkspace("quotaWaitingSetup");
    case "checking usage":
      return tWorkspace("quotaWarmingUp");
    default:
      return row.observedAt === 0 && !row.reason ? tWorkspace("quotaWarmingUp") : undefined;
  }
}
