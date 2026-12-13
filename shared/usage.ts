export const CODEX_CLI_CHANNEL = "openai";

export const USAGE_VENDORS = [
  {
    id: "antigravity-acp",
    label: "Google",
    channels: [
      { id: "antigravity-acp", label: "Agy" },
      { id: "google-ai-ultra", label: "Pi-Native" },
    ],
  },
  {
    id: CODEX_CLI_CHANNEL,
    label: "OpenAI",
    channels: [
      { id: CODEX_CLI_CHANNEL, label: "Codex" },
      { id: "openai-codex", label: "Pi-Native" },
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
  source: "acp" | "pi" | "codex";
  unit: "inference" | "turn" | "session";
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
