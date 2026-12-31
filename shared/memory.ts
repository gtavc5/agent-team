import type { ContextUsage } from "./context-usage";

// ---- Section 1: Current-session token summary ------------------------------

export type SessionAccountingStatus = "ok" | "missing" | "pending" | "ambiguous" | "unavailable";

export interface SessionTokenTotals {
  calls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** input + cacheRead + cacheWrite */
  prompt: number;
  /** prompt + output */
  total: number;
  /** cacheRead / prompt, or null when prompt is 0 */
  cacheHitRate: number | null;
}

export interface SessionAgentTokenSummary {
  agentId: string;
  agentName: string;
  backend: string;
  model: string;
  /** Live context window occupancy from agent.context (undefined = absent, null = unknown). */
  liveContext: ContextUsage | null | undefined;
  accountingStatus: SessionAccountingStatus;
  /** Main conversation inference totals (excluding monitor: rows), null when missing/pending/unavailable. */
  conversation: SessionTokenTotals | null;
  /** Separately tracked safety-monitor inference rows (acp monitor:*). */
  monitor: SessionTokenTotals | null;
  /** Count of matching rows excluded due to ambiguous workspace mapping. */
  ambiguousRows: number;
  /** Count of context clears recorded for this agent. */
  clearCount: number;
  /** Count of retained retired session epochs for this agent. */
  retiredCount: number;
  /** Whether the parent workspace is archived. */
  archived: boolean;
}

export interface SessionTokenSummaryResponse {
  memoryEnabled: boolean;
  workspaceId: string;
  workspaceName: string;
  archived: boolean;
  selectedAgentId: string | null;
  agents: SessionAgentTokenSummary[];
}

// ---- Core Memory Cards & Lineage -------------------------------------------

export type MemoryTrack = "fact" | "behavior";
export type MemoryStatus = "active" | "archived" | "superseded";
export type MemoryOrigin = "imported" | "manual" | "extracted" | "synthesized" | "core";

export interface MemoryCard {
  id: string;
  track: MemoryTrack;
  category: string;
  title: string;
  content: string;
  scopeCondition: string;
  durability: string;
  status: MemoryStatus;
  supersededBy: string | null;
  alwaysOnCore: boolean;
  protected: boolean;
  version: number;
  importRecordKey: string | null;
  origin: MemoryOrigin;
  asOf: string | null;
  asOfRange: string | null;
  sourceSentAt: string | null;
  sourceTz: string | null;
  confidence: string | null;
  projectScope: string | null;
  createdAt: number;
  updatedAt: number;
  lineageCount: number;
  hasActiveEmbedding: boolean;
}

export interface MemoryLineageEdge {
  memoryId: string;
  sourceId: string;
  relation: string;
  createdAt: number;
  /** Other card IDs sharing this exact sourceId. */
  sharedWithIds: string[];
}

export interface MemoryCardDetail extends MemoryCard {
  lineage: MemoryLineageEdge[];
  /** Model-facing prompt rendering (strictly free of source_ids / lineage). */
  promptPreview: string;
}

export interface MemoryCardCreate {
  id?: string;
  track: MemoryTrack;
  category?: string;
  title?: string;
  content: string;
  scopeCondition?: string;
  durability?: string;
  alwaysOnCore?: boolean;
  protected?: boolean;
  asOf?: string | null;
  asOfRange?: string | null;
  sourceSentAt?: string | null;
  sourceTz?: string | null;
  projectScope?: string | null;
}

export interface MemoryCardPatch {
  track?: MemoryTrack;
  category?: string;
  title?: string;
  content?: string;
  scopeCondition?: string;
  durability?: string;
  status?: MemoryStatus;
  supersededBy?: string | null;
  alwaysOnCore?: boolean;
  protected?: boolean;
  asOf?: string | null;
  asOfRange?: string | null;
  /** Optional optimistic concurrency check; rejects with HTTP 409 if the stored version differs. */
  expectedVersion?: number;
}

export interface MemoryStats {
  totalCards: number;
  activeCards: number;
  archivedCards: number;
  supersededCards: number;
  activeByTrack: { fact: number; behavior: number };
  coreCards: number;
  protectedCards: number;
  lineageEdges: number;
  distinctLineageSources: number;
  activeModelId: string | null;
  embeddedForActiveModel: number;
  staleEmbeddingsOtherModels: number;
}

// ---- Hybrid Dual-View Retrieval Sandbox ------------------------------------

export type RetrievalMode = "auto" | "hybrid" | "fts" | "vector";

export interface RetrievalSandboxRequest {
  lastUserTurn: string;
  recentTurns?: string[];
  mode?: RetrievalMode;
  maxCards?: number;
  budgetChars?: number;
  minScore?: number;
  vectorWeight?: number;
  ftsWeight?: number;
  mmrLambda?: number;
  trackFilter?: "all" | MemoryTrack;
  includeCore?: boolean;
  sessionBlockedIds?: string[];
}

export type RetrievalViewName = "last_user_turn" | "recent_3_turns";

export interface RetrievalHit {
  card: MemoryCard;
  finalScore: number;
  ftsScore: number;
  vectorScore: number | null;
  recencyBoost: number;
  mmrPenalty: number;
  matchedViews: RetrievalViewName[];
  matchedTerms: string[];
  renderedChars: number;
  /** Model-facing rendered text (strictly excludes source_ids/receipts). */
  renderedText: string;
}

export interface RetrievalSandboxResponse {
  hits: RetrievalHit[];
  meta: {
    requestedMode: RetrievalMode;
    effectiveMode: "hybrid" | "fts" | "vector";
    usedVector: boolean;
    activeModelId: string | null;
    fallbackReason: string | null;
    viewsUsed: RetrievalViewName[];
    totalActiveCandidates: number;
    suppressedByThreshold: boolean;
    budgetChars: number;
    usedChars: number;
    maxCards: number;
    durationMs: number;
  };
}

// ---- Channel A Bulk Import -------------------------------------------------

export type ImportFormat = "auto" | "jsonl" | "json" | "markdown";

export interface ImportOptions {
  format?: ImportFormat;
  defaultTrack?: MemoryTrack;
  includeCategories?: string[];
  excludeCategories?: string[];
  alwaysOnCore?: boolean;
  overwriteProtected?: boolean;
  /** Original archive only: release old scopes matching its inferred labels. */
  reconcileProjectGuesses?: boolean;
  triggerEmbeddingBackfill?: boolean;
}

export interface ImportRequest {
  /** Raw JSONL, JSON, or Markdown text payload. */
  content?: string;
  /** Optional local file path (single-owner operator import). */
  filePath?: string;
  options?: ImportOptions;
}

export interface ImportInvalidRow {
  row: number;
  reason: string;
  snippet?: string;
}

export interface ImportPreviewItem {
  id: string;
  importRecordKey: string;
  track: MemoryTrack;
  category: string;
  title: string;
  contentPreview: string;
  lineageCount: number;
  action: "create" | "update" | "unchanged" | "protected_skip";
  missingSourceSentAt: boolean;
}

export interface ImportDryRunResponse {
  detectedFormat: Exclude<ImportFormat, "auto">;
  totalRows: number;
  validRows: number;
  filteredOutRows: number;
  invalidRows: ImportInvalidRow[];
  countsByTrack: { fact: number; behavior: number };
  countsByCategory: Record<string, number>;
  newCount: number;
  updateCount: number;
  unchangedCount: number;
  protectedSkipCount: number;
  /** Total incoming records matching an existing import key (update + unchanged + protected skip). */
  existingDuplicateCount: number;
  /** Unchanged, unprotected records whose guessed labels match the stored scope. */
  projectGuessCount?: number;
  intraBatchDuplicateCount: number;
  lineageEdgeCount: number;
  distinctSourceCount: number;
  missingSourceSentAtCount: number;
  warnings: string[];
  sample: ImportPreviewItem[];
}

export interface ImportCommitResponse extends ImportDryRunResponse {
  created: number;
  updated: number;
  unchanged: number;
  protectedSkipped: number;
  lineageEdgesRecorded: number;
  jobId: string;
  backfillJobId: string | null;
}

// ---- Embedder, Settings & Jobs ---------------------------------------------

export type EmbedderMode = "local-onnx" | "openai-compatible" | "fts-only";

export interface MemoryRetrievalSettings {
  layout?: "split" | "prefix" | "tail" | "off";
  maxCards: number;
  budgetChars: number;
  minScoreHybrid: number;
  minScoreFts: number;
  vectorWeight: number;
  ftsWeight: number;
  mmrLambda: number;
  factRecencyMaxBoost: number;
  factRecencyHalfLifeDays: number;
}

export interface MemorySleepSynthesizerSettings {
  mode: "offline" | "openai-compatible";
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyEnv: string;
}

export interface MemorySleepSettings {
  enabled: boolean;
  cadenceHours: number;
  behaviorCosineThreshold: number;
  maxClusterSize: number;
  synthesizer: MemorySleepSynthesizerSettings;
}

export interface MemoryChannelBDistillerSettings {
  mode: "offline" | "openai-compatible";
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyEnv: string;
}

export interface MemoryChannelBSettings {
  distiller: MemoryChannelBDistillerSettings;
}

export interface MemorySettings {
  embedderMode: EmbedderMode;
  localOnnx: {
    modelId: string;
    hfBaseUrl: string;
    idleUnloadMs: number;
  };
  openaiCompatible: {
    baseUrl: string;
    model: string;
    hasApiKey: boolean;
    apiKeyEnv: string;
    dimensions: number | null;
  };
  retrieval: MemoryRetrievalSettings;
  sleep?: MemorySleepSettings;
  channelB?: MemoryChannelBSettings;
}

export interface MemorySettingsPatch {
  embedderMode?: EmbedderMode;
  localOnnx?: Partial<MemorySettings["localOnnx"]>;
  openaiCompatible?: {
    baseUrl?: string;
    model?: string;
    /** Plaintext key sent on save (stored 0600, never echoed back). Empty string clears. */
    apiKey?: string;
    apiKeyEnv?: string;
    dimensions?: number | null;
  };
  retrieval?: Partial<MemoryRetrievalSettings>;
  sleep?: {
    enabled?: boolean;
    cadenceHours?: number;
    behaviorCosineThreshold?: number;
    maxClusterSize?: number;
    synthesizer?: {
      mode?: "offline" | "openai-compatible";
      baseUrl?: string;
      model?: string;
      /** Plaintext key sent on save (stored 0600, never echoed back). Empty string clears. */
      apiKey?: string;
      apiKeyEnv?: string;
    };
  };
  channelB?: {
    distiller?: {
      mode?: "offline" | "openai-compatible";
      baseUrl?: string;
      model?: string;
      /** Plaintext key sent on save (stored 0600, never echoed back). Empty string clears. */
      apiKey?: string;
      apiKeyEnv?: string;
    };
  };
}

export interface EmbedderDownloadProgress {
  active: boolean;
  file: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface EmbedderRuntimeStatus {
  mode: EmbedderMode;
  activeModelId: string | null;
  ready: boolean;
  runtimeAvailable: boolean;
  modelDownloaded: boolean;
  modelLoaded: boolean;
  dimensions: number | null;
  downloading: EmbedderDownloadProgress | null;
  fallbackReason: string | null;
}

export type MemoryJobKind = "import" | "embed_backfill" | "embed_rebuild" | "sleep" | "channel_b";
export type MemoryJobStatus =
  "pending" | "running" | "paused" | "completed" | "cancelled" | "failed";

export interface MemoryJobSummary {
  id: string;
  kind: MemoryJobKind;
  status: MemoryJobStatus;
  total: number;
  processed: number;
  failed: number;
  detail: Record<string, unknown>;
  error: string | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

// ---- WebSocket Events ------------------------------------------------------

export type MemoryWsEvent =
  | { kind: "trace_changed"; workspaceId: string; agentId: string }
  | { kind: "job_progress"; job: MemoryJobSummary }
  | { kind: "embedder_status"; status: EmbedderRuntimeStatus }
  | { kind: "cards_changed"; reason: string };

export interface MemoryTraceEntry {
  cardId: string;
  version: number;
  title: string;
  content: string;
  action: "injected" | "skipped" | "revoked";
  reason: string;
}

export interface MemoryTraceTurn {
  id: string;
  createdAt: number;
  stablePrefixBytes: number | null;
  cacheRead: number | null;
  input: number | null;
  vectorFallback?: "timeout" | "unavailable";
  entries: MemoryTraceEntry[];
}

export interface SessionMemoryTrace {
  workspaceId: string;
  agentId: string;
  unsupported?: boolean;
  core: MemoryCard[];
  blockedIds: string[];
  blockedTitles: Record<string, string>;
  /** Newest first. */
  turns: MemoryTraceTurn[];
}

// ---- M3: Two-Track Sleep Consolidation -------------------------------------

export type SleepTrackScope = "all" | "fact" | "behavior";
export type SleepStage =
  | "scanning"
  | "fact_track"
  | "behavior_clustering"
  | "synthesizing"
  | "committing"
  | "completed"
  | "cancelled"
  | "failed";

export interface SleepRunRequest {
  dryRun?: boolean;
  tracks?: SleepTrackScope;
  cosineThreshold?: number;
  maxClusterSize?: number;
}

export interface SleepFactDiff {
  supersededId: string;
  supersededTitle: string;
  supersededContent: string;
  supersededAsOf: string | null;
  winnerId: string;
  winnerTitle: string;
  winnerContent: string;
  winnerAsOf: string | null;
  reason: string;
  similarity: number;
}

export interface SleepBehaviorMerge {
  synthesizedId: string;
  title: string;
  /** Structured Trigger / Bad B / Good A / Why / Boundary card body. */
  content: string;
  scopeCondition: string;
  category: string;
  sourceCardIds: string[];
  archivedCardIds: string[];
  lineageSources: string[];
  avgCosine: number;
  reviewGatePassed: boolean;
}

export type SleepConflictKind = "fact_supersede" | "behavior_merge";
export type SleepConflictResolution = "pending" | "accepted" | "rejected" | "kept_both";
export type SleepConflictAction = "accept" | "reject" | "keep_both";

export interface SleepProtectedCardInfo {
  id: string;
  title: string;
  content: string;
  version: number;
}

export interface SleepConflictProposal {
  id: string;
  jobId: string;
  track: MemoryTrack;
  kind: SleepConflictKind;
  protectedCardId: string;
  protectedCardTitle: string;
  protectedCardContent: string;
  protectedCardVersion: number;
  /** Full list of every protected card affected by this proposal (especially multi-protected behavior clusters). */
  protectedCards?: SleepProtectedCardInfo[];
  proposedCardId: string | null;
  proposedTitle: string;
  proposedContent: string;
  proposedScopeCondition: string;
  relatedCardIds: string[];
  reason: string;
  similarity: number;
  status: SleepConflictResolution;
  createdAt: number;
  resolvedAt: number | null;
  canUndoResolution?: boolean;
}

export interface SleepRunSummary {
  jobId: string;
  dryRun: boolean;
  status: MemoryJobStatus;
  stage: SleepStage;
  startedAt: number;
  finishedAt: number | null;
  undoneAt: number | null;
  canUndo: boolean;
  scannedFacts: number;
  scannedBehaviors: number;
  clustersFound: number;
  factsSuperseded: number;
  behaviorCardsCreated: number;
  behaviorCardsArchived: number;
  conflictsQueued: number;
  factDiffs: SleepFactDiff[];
  behaviorMerges: SleepBehaviorMerge[];
  conflictProposals: SleepConflictProposal[];
  error: string | null;
}

export interface SleepStatusResponse {
  settings: MemorySleepSettings;
  activeJob: MemoryJobSummary | null;
  nextScheduledAt: number | null;
  history: SleepRunSummary[];
  pendingConflicts: SleepConflictProposal[];
  resolvedConflicts: SleepConflictProposal[];
}

// ---- M3: Channel B Raw Transcript Bulk Distillation ------------------------

export type ChannelBSourceType =
  "yaat" | "pi_jsonl" | "codex_rollout" | "claude_code" | "alma" | "markdown";

export interface ChannelBScanRequest {
  sourceType: ChannelBSourceType;
  /** Local directory or file path (strictly read-only; never mutated). */
  sourcePath?: string;
  /** Inline or browser-uploaded archive payload. */
  content?: string;
  /** Virtual file name when using inline content. */
  fileName?: string;
  /** Optional cap on chunks processed in this run. */
  limit?: number;
  /** Optional override for distiller mode. */
  distillerMode?: "offline" | "openai-compatible";
}

export interface ChannelBPreviewItem {
  sourceType: ChannelBSourceType;
  sessionId: string;
  contentHash: string;
  sourceRef: string;
  timestamp: string | null;
  previewText: string;
  duplicate: boolean;
  candidateTrack: MemoryTrack | null;
}

export interface ChannelBDryRunResponse {
  sourceType: ChannelBSourceType;
  filesScanned: number;
  sessionsFound: number;
  totalMessages: number;
  filteredNoiseCount: number;
  filteredReasons: Record<string, number>;
  eligibleChunks: number;
  duplicateChunks: number;
  newChunks: number;
  estimatedCards: number;
  checkpointCursor: string | null;
  sample: ChannelBPreviewItem[];
  warnings: string[];
}

export interface ChannelBStatusResponse {
  settings: MemoryChannelBSettings;
  activeJob: MemoryJobSummary | null;
  recentJobs: MemoryJobSummary[];
}

// ---- M3: JSONL Export ------------------------------------------------------

export interface MemoryExportQuery {
  status?: "all" | MemoryStatus;
  track?: "all" | MemoryTrack;
}
