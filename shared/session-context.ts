export const CONTEXT_CATEGORY_IDS = ["system", "schema", "user", "assistant", "tool"] as const;
export type ContextCategoryId = (typeof CONTEXT_CATEGORY_IDS)[number];

export const CONTEXT_SOURCE_KINDS = [
  "pi",
  "acp-transcript",
  "acp-usage-fallback",
  "codex",
  "codex-usage-fallback",
  "none",
] as const;
export type ContextSourceKind = (typeof CONTEXT_SOURCE_KINDS)[number];

export const CONTEXT_STATUSES = ["ok", "fallback", "unavailable"] as const;
export type ContextStatus = (typeof CONTEXT_STATUSES)[number];

export const CONTEXT_STEP_EVENTS = ["compact", "edit", "model"] as const;
export type ContextStepEvent = (typeof CONTEXT_STEP_EVENTS)[number];

export const CONTEXT_PREVIEW_KINDS = ["text", "diff", "code"] as const;
export type ContextPreviewKind = (typeof CONTEXT_PREVIEW_KINDS)[number];

export const CONTEXT_ITEM_SOURCES = [
  "pi-session",
  "acp-transcript-full",
  "acp-transcript",
  "codex-rollout",
] as const;

export const CONTEXT_EPOCH_BACKENDS = ["codex", "pi"] as const;

export interface SessionContextAgent {
  id: string;
  name: string;
  avatar: string;
  color: string;
  model: string;
  isDefault: boolean;
  backend: string;
}

export interface SessionContextSummary {
  totalSteps: number;
  totalTurns: number;
  cumulativeInput: number;
  cumulativeCacheRead: number;
  cumulativeCacheWrite: number;
  cumulativeOutput: number;
  cumulativeTotal: number;
  cacheHitRate: number | null;
  livePromptTokens: number | null;
  peakPromptTokens: number | null;
  compactionCount: number;
  contextEditCount: number;
  modelSwitchCount: number;
  hasRecordedSystem: boolean;
}

export const CONTEXT_TIMING_BASES = ["active", "elapsed", "partial"] as const;
export type TimingBasis = (typeof CONTEXT_TIMING_BASES)[number];
export const CONTEXT_TIMING_MODES = ["3-part", "2-part", "none"] as const;

export interface SessionContextTiming {
  available: boolean;
  mode: (typeof CONTEXT_TIMING_MODES)[number];
  /** Denominator basis: "active" (Pi/ACP), "elapsed" (Codex turn wall-clock), or "partial" (observed subset without model/turn denominator). */
  basis?: TimingBasis;
  totalActiveMs: number;
  ttftMs: number | null;
  ttftCalls: number;
  decodeMs: number | null;
  decodeCalls: number;
  toolMs: number;
  toolRuns: number;
  compactionMs: number | null;
  compactionRuns: number;
  tps: number | null;
  tpsBasis: "output / decode" | "output / model" | null;
}

export interface SessionContextCategorySlice {
  id: ContextCategoryId;
  tokens: number;
}

export interface SessionContextStep {
  step: number;
  /** 1-based turn index when turn boundaries are known; null for ledger fallback observations. */
  turn: number | null;
  entryId: string;
  timestamp: number | null;
  model: string | null;
  promptTokens: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  deltaTokens: number | null;
  durationMs: number | null;
  ttftMs: number | null;
  decodeMs: number | null;
  toolMs: number | null;
  event: ContextStepEvent | null;
  eventNote?: string;
  categories: SessionContextCategorySlice[];
  unestimatedTokens: number;
  userSummary: string;
  toolName: string | null;
  toolSummary: string;
  replySummary: string;
}

export interface SessionContextTimeline {
  totalSteps: number;
  loadedRange: { firstStep: number; lastStep: number } | null;
  hasOlder: boolean;
  olderCount: number;
  nextBeforeStep: number | null;
  steps: SessionContextStep[];
}

export interface SessionContextBrowserItem {
  id: string;
  category: ContextCategoryId;
  step: number;
  tag: string;
  label: string;
  timestamp: number | null;
  estimatedTokens: number;
  ok: boolean | null;
  durationMs: number | null;
  lineCount: number;
  preview?: string;
  previewKind: ContextPreviewKind;
  language?: string;
  hasMoreBody: boolean;
}

export const DEFAULT_VISIBLE_TOOL_STEPS = 3;
export const DEFAULT_TOOL_PAGE_SIZE = 10;

/** Distinct `step` numbers of the most recent tool calls (descending order). */
export function recentToolStepSet(
  items: readonly Pick<SessionContextBrowserItem, "step">[],
  limit = DEFAULT_VISIBLE_TOOL_STEPS,
): Set<number> {
  const distinct = [...new Set(items.map((item) => item.step))].sort((a, b) => b - a);
  return new Set(distinct.slice(0, limit));
}

export interface SessionContextCategoryGroup {
  id: ContextCategoryId;
  name: string;
  estimatedTokens: number;
  recorded: boolean;
  items: SessionContextBrowserItem[];
}

export interface SessionContextBrowser {
  step: number;
  isLive: boolean;
  measuredPromptTokens: number | null;
  estimatedTotalTokens: number;
  unestimatedTokens: number;
  categories: SessionContextCategoryGroup[];
}

export interface SessionContextEpoch {
  id: string;
  current: boolean;
  backend: (typeof CONTEXT_EPOCH_BACKENDS)[number];
  model: string | null;
  clearedAt: number | null;
  lastPromptTokens: number | null;
}

export interface SessionContextResponse {
  workspaceId: string;
  workspaceName: string;
  agents: SessionContextAgent[];
  selectedAgentId: string | null;
  /** Clear-context history is always attached by the current worker. */
  clearCount: number;
  selectedEpochId: string;
  epochs: SessionContextEpoch[];
  retiredSessionsLimit: number;
  status: ContextStatus;
  statusReason?: string;
  sourceKind: ContextSourceKind;
  /** Opaque session identity for detecting same-backend session resets across paged/step requests. */
  sessionKey?: string | null;
  /** Stable logical session identity (e.g. Pi session ID across ACP registry lookups) for reload preservation. */
  logicalSessionKey?: string | null;
  partial: boolean;
  model: string | null;
  channel: string | null;
  contextWindow: number | null;
  summary: SessionContextSummary;
  timing: SessionContextTiming;
  timeline: SessionContextTimeline;
  browser: SessionContextBrowser | null;
}

export interface SessionContextItemBody {
  itemId: string;
  title: string;
  step: number;
  category: ContextCategoryId;
  estimatedTokens: number;
  lineCount: number;
  truncated: boolean;
  source: (typeof CONTEXT_ITEM_SOURCES)[number];
  /** Opaque session identity matching the parent snapshot's sessionKey. */
  sessionKey?: string | null;
  previewKind: ContextPreviewKind;
  language?: string;
  /** Canonical inline preview matching the browser item (present when returned by /context/item). */
  preview?: string;
  content: string;
}
