export interface JourneyEvent {
  id: string;
  source: UsageObservation["source"];
  sessionId: string;
  turnId?: string;
  timestamp: number | null;
  workspaceId?: string;
  kind: "tool" | "compaction";
  name: string;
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
  unit: UsageObservation["unit"];
  source?: UsageObservation["source"];
  channel?: string;
  model?: string;
  workspace?: string;
  /** Exact panel session ID, independent of the workspace text filter. */
  workspaceId?: string;
  session?: string;
  turn?: string;
}

type TokenCounts = Pick<UsageObservation, "input" | "cacheRead" | "cacheWrite" | "output">;
export const usageUnits = ["inference", "turn", "session"] as const;

interface UsageMetadata {
  /** Units present in the ledger, independent of the selected window and filters. */
  availableUnits: UsageObservation["unit"][];
}

interface UsageRankTotals {
  tokens: number;
  calls: number;
  cacheRead: number;
  prompt: number;
}

export interface UsageOverview extends TokenCounts, UsageMetadata {
  count: number;
  promptBearing: number;
  eligible: number;
  at96: number;
  unpriced: number;
  costs: Record<Exclude<UsagePrice["kind"], "unpriced">, number | null>;
  trend: ({
    day: string;
    prompt: number;
    models: { model: string | null; tokens: number }[];
    other: number;
  } & TokenCounts)[];
  ranking: (UsageRankTotals & { model: string | null })[];
  sessionRanking: (UsageRankTotals & { workspaceId: string; workspaceName?: string })[];
}

export interface UsageJourney extends UsageMetadata {
  rows: ((UsageObservation | JourneyEvent) & { workspaceName?: string })[];
  total: number;
  page: number;
  pageSize: number;
  nextCursor: string | null;
}
