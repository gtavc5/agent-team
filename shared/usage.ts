export const CODEX_CLI_CHANNEL = "openai";

export const USAGE_VENDORS = [
  {
    id: "antigravity-acp",
    label: "Google",
    channels: [
      { id: "antigravity-acp", label: "Agy" },
      { id: "google-ai-ultra", label: "𝝿-Native" },
    ],
  },
  {
    id: CODEX_CLI_CHANNEL,
    label: "OpenAI",
    channels: [
      { id: CODEX_CLI_CHANNEL, label: "Codex" },
      { id: "openai-codex", label: "𝝿-Native" },
    ],
  },
  { id: "kimi-coding", label: "Kimi", channels: [{ id: "kimi-coding", label: "Kimi" }] },
  { id: "xai", label: "xAI", channels: [{ id: "xai", label: "xAI" }] },
] as const;

export function usageVendors(availableChannels: readonly string[]) {
  const available = new Set(availableChannels);
  return USAGE_VENDORS.flatMap<{
    id: string;
    label: string;
    channels: { id: string; label: string }[];
  }>(({ id, label, channels }) => {
    const present = channels.filter((channel) => available.delete(channel.id));
    return present.length ? [{ id, label, channels: present }] : [];
  }).concat([...available].map((id) => ({ id, label: id, channels: [{ id, label: id }] })));
}

export type UsagePrice = {
  kind: "api-equivalent" | "channel-estimate" | "reported" | "unpriced";
  usd: number | null;
  asOf?: string;
};

/** Counts are disjoint. Reasoning already included in output is never added again. */
export interface UsageObservation {
  id: string;
  source: "acp" | "pi" | "codex" | "memory";
  unit: "inference" | "turn" | "session" | "memory";
  sessionId: string;
  timestamp: number | null;
  model: string | null;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  workspaceId?: string;
  piSessionId?: string;
  piMessageKey?: string;
  channel?: string;
  turnId?: string;
  toolCalls?: { id: string; name: string }[];
  price: UsagePrice;
}

export const MEMORY_USAGE_ROLES = [
  "extract",
  "channel_b",
  "sleep",
  "resolution",
  "embed_index",
  "embed_query",
] as const;

export type MemoryUsageRole = (typeof MEMORY_USAGE_ROLES)[number];

export interface MemoryUsageContext {
  role: MemoryUsageRole;
  /** Job ID, `${workspaceId}:${agentId}`, or `"global"` when unscoped. */
  scope?: string;
  workspaceId?: string;
  turnId?: string;
}

export interface MemoryUsageEvent extends MemoryUsageContext {
  baseUrl: string;
  model: string | null;
  timestamp?: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export type MemoryUsageSink = (event: MemoryUsageEvent) => void;

export interface MemoryUsageRecording {
  sink: MemoryUsageSink;
  context: MemoryUsageContext;
}

export type UsageGranularity = "hour" | "day";
export interface UsageFilters {
  granularity?: UsageGranularity;
  since: number;
  until: number;
  source?: UsageObservation["source"];
  channel?: string;
  channels?: readonly string[];
  model?: string;
  workspace?: string;
  /** Exact panel session ID, independent of the workspace text filter. */
  workspaceId?: string;
  session?: string;
  turn?: string;
}

type TokenCounts = Pick<UsageObservation, "input" | "cacheRead" | "cacheWrite" | "output">;

interface UsageRankTotals {
  tokens: number;
  calls: number;
  cacheRead: number;
  prompt: number;
}

export interface UsageSourceStatus {
  since: number;
  until: number;
  incompleteSources: number;
  sourcesPending: boolean;
}

export interface UsageOverview extends TokenCounts {
  count: number;
  promptBearing: number;
  unpriced: number;
  costs: Record<Exclude<UsagePrice["kind"], "unpriced">, number | null>;
  /** Distinct inference channels, including historical Codex CLI, independent of channel/window filters. */
  availableChannels: string[];
  trend: ({
    day: string;
    prompt: number;
    models: { model: string | null; tokens: number }[];
    other: number;
  } & TokenCounts)[];
  ranking: (UsageRankTotals & { model: string | null })[];
  sessionRanking: (UsageRankTotals & { workspaceId: string; workspaceName?: string })[];
  otherSessions: { count: number; tokens: number };
  unattributed: {
    tokens: number;
    calls: number;
    sources: Partial<Record<UsageObservation["source"], { calls: number; tokens: number }>>;
  };
}

export interface UsageOverviewResponse extends UsageOverview, UsageSourceStatus {}

export type MemoryUsageFilters = Pick<UsageFilters, "since" | "until" | "granularity">;

export interface MemoryUsageTotals extends TokenCounts {
  calls: number;
  unpriced: number;
  costs: Record<Exclude<UsagePrice["kind"], "unpriced">, number | null>;
}

export interface MemoryUsageByRole extends TokenCounts {
  role: MemoryUsageRole;
  model: string | null;
  channel: string | null;
  calls: number;
  usd: number | null;
  unpricedCalls: number;
}

export interface MemoryUsageTrendBucket extends TokenCounts {
  day: string;
  roles: { role: MemoryUsageRole; tokens: number }[];
}

export interface MemoryUsageOverview {
  totals: MemoryUsageTotals;
  byRole: MemoryUsageByRole[];
  trend: MemoryUsageTrendBucket[];
}

export interface MemoryUsageOverviewResponse extends MemoryUsageOverview, UsageSourceStatus {}
