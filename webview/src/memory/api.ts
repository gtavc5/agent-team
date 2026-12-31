import type {
  ChannelBDryRunResponse,
  ChannelBScanRequest,
  ChannelBStatusResponse,
  MemoryExportQuery,
  SleepConflictAction,
  SleepConflictProposal,
  SleepRunRequest,
  SleepRunSummary,
  SleepStatusResponse,
  EmbedderMode,
  EmbedderRuntimeStatus,
  ImportCommitResponse,
  ImportDryRunResponse,
  ImportRequest,
  MemoryCard,
  MemoryCardCreate,
  MemoryCardDetail,
  MemoryCardPatch,
  MemoryJobSummary,
  MemorySettings,
  MemorySettingsPatch,
  MemoryStats,
  MemoryStatus,
  MemoryTrack,
  RetrievalSandboxRequest,
  RetrievalSandboxResponse,
  SessionMemoryTrace,
  SessionTokenSummaryResponse,
} from "../../../shared/memory";

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string"
        ? parsed.error
        : `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

export function fetchSessionTokenSummary(
  workspaceId: string,
  agentId?: string,
  signal?: AbortSignal,
): Promise<SessionTokenSummaryResponse> {
  const qs = new URLSearchParams({ workspaceId });
  if (agentId) qs.set("agentId", agentId);
  return apiJson(`/api/memory/session-summary?${qs.toString()}`, { signal });
}

export function fetchMemoryStats(signal?: AbortSignal): Promise<MemoryStats> {
  return apiJson("/api/memory/stats", { signal });
}

export function fetchMemoryCards(
  params: {
    q?: string;
    track?: "all" | MemoryTrack;
    status?: "all" | MemoryStatus;
    coreOnly?: boolean;
    protectedOnly?: boolean;
    limit?: number;
    offset?: number;
  },
  signal?: AbortSignal,
): Promise<{ cards: MemoryCard[]; total: number }> {
  const qs = new URLSearchParams();
  if (params.q?.trim()) qs.set("q", params.q.trim());
  if (params.track && params.track !== "all") qs.set("track", params.track);
  if (params.status && params.status !== "all") qs.set("status", params.status);
  if (params.coreOnly) qs.set("coreOnly", "1");
  if (params.protectedOnly) qs.set("protectedOnly", "1");
  if (params.limit != null) qs.set("limit", String(params.limit));
  if (params.offset != null) qs.set("offset", String(params.offset));
  return apiJson(`/api/memory/cards?${qs.toString()}`, { signal });
}

export function fetchMemoryCardDetail(id: string, signal?: AbortSignal): Promise<MemoryCardDetail> {
  return apiJson(`/api/memory/cards/${encodeURIComponent(id)}`, { signal });
}

export function createMemoryCard(body: MemoryCardCreate): Promise<MemoryCard> {
  return apiJson("/api/memory/cards", { method: "POST", body: JSON.stringify(body) });
}

export function patchMemoryCard(id: string, patch: MemoryCardPatch): Promise<MemoryCard> {
  return apiJson(`/api/memory/cards/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteMemoryCard(id: string, hard = false): Promise<{ ok: boolean }> {
  const qs = hard ? "?hard=1" : "";
  return apiJson(`/api/memory/cards/${encodeURIComponent(id)}${qs}`, { method: "DELETE" });
}

export function dryRunMemoryImport(req: ImportRequest): Promise<ImportDryRunResponse> {
  return apiJson("/api/memory/import/dry-run", { method: "POST", body: JSON.stringify(req) });
}

export function commitMemoryImport(req: ImportRequest): Promise<ImportCommitResponse> {
  return apiJson("/api/memory/import/commit", { method: "POST", body: JSON.stringify(req) });
}

export function runSandboxSearch(req: RetrievalSandboxRequest): Promise<RetrievalSandboxResponse> {
  return apiJson("/api/memory/sandbox/search", { method: "POST", body: JSON.stringify(req) });
}

export function fetchMemorySettings(
  probe = false,
  signal?: AbortSignal,
): Promise<{ settings: MemorySettings; embedder: EmbedderRuntimeStatus }> {
  return apiJson(`/api/memory/settings${probe ? "?probe=1" : ""}`, { signal });
}

export function updateMemorySettings(
  patch: MemorySettingsPatch,
): Promise<{ settings: MemorySettings; embedder: EmbedderRuntimeStatus }> {
  return apiJson("/api/memory/settings", { method: "PATCH", body: JSON.stringify(patch) });
}

export function triggerDownloadLocalModel(): Promise<EmbedderRuntimeStatus> {
  return apiJson("/api/memory/embedder/download", { method: "POST" });
}

export function triggerUnloadEmbedder(): Promise<EmbedderRuntimeStatus> {
  return apiJson("/api/memory/embedder/unload", { method: "POST" });
}

export function triggerRebuildEmbeddings(
  mode: "rebuild" | "backfill" = "rebuild",
  target?: { expectedMode?: EmbedderMode; expectedModelId?: string | null },
): Promise<{ job: MemoryJobSummary }> {
  return apiJson("/api/memory/embedder/rebuild", {
    method: "POST",
    body: JSON.stringify({
      mode,
      ...(target?.expectedMode !== undefined ? { expectedMode: target.expectedMode } : {}),
      ...(target?.expectedModelId !== undefined ? { expectedModelId: target.expectedModelId } : {}),
    }),
  });
}

export function fetchMemoryJobs(signal?: AbortSignal): Promise<{ jobs: MemoryJobSummary[] }> {
  return apiJson("/api/memory/jobs", { signal });
}

export function cancelMemoryJob(id: string): Promise<{ job: MemoryJobSummary }> {
  return apiJson(`/api/memory/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

function sessionUrl(workspaceId: string, agentId: string, action: "trace" | "block") {
  return `/api/memory/sessions/${encodeURIComponent(workspaceId)}/${action}?${new URLSearchParams({ agentId })}`;
}

export function fetchSessionTrace(workspaceId: string, agentId: string, signal: AbortSignal) {
  return apiJson<SessionMemoryTrace>(sessionUrl(workspaceId, agentId, "trace"), { signal });
}

export function setSessionBlock(
  workspaceId: string,
  agentId: string,
  cardId: string,
  blocked: boolean,
) {
  return apiJson<{ ok: true }>(sessionUrl(workspaceId, agentId, "block"), {
    method: "POST",
    body: JSON.stringify({ cardId, blocked }),
  });
}

function memoryPost<T>(path: string, body?: unknown): Promise<T> {
  return apiJson(`/api/memory/${path}`, { method: "POST", body: JSON.stringify(body) });
}
export function fetchSleepStatus(signal?: AbortSignal) {
  return apiJson<SleepStatusResponse>("/api/memory/sleep/status", { signal });
}
export function dryRunSleep(req: SleepRunRequest = {}) {
  return memoryPost<SleepRunSummary>("sleep/dry-run", req);
}
export function startSleepRun(req: SleepRunRequest = {}) {
  return memoryPost<{ job: MemoryJobSummary }>("sleep/run", req);
}
export function undoSleepRun(jobId: string) {
  return memoryPost<{ summary: SleepRunSummary }>(`sleep/runs/${encodeURIComponent(jobId)}/undo`);
}
export function resolveSleepConflict(proposalId: string, action: SleepConflictAction) {
  return memoryPost<{ proposal: SleepConflictProposal }>(
    `sleep/conflicts/${encodeURIComponent(proposalId)}/resolve`,
    { action },
  );
}
export function undoSleepConflictResolution(proposalId: string) {
  return memoryPost<{ proposal: SleepConflictProposal }>(
    `sleep/conflicts/${encodeURIComponent(proposalId)}/undo`,
  );
}
export function fetchChannelBStatus(signal?: AbortSignal) {
  return apiJson<ChannelBStatusResponse>("/api/memory/channel-b/status", { signal });
}
export function dryRunChannelB(req: ChannelBScanRequest) {
  return memoryPost<ChannelBDryRunResponse>("channel-b/dry-run", req);
}
export function startChannelBRun(req: ChannelBScanRequest) {
  return memoryPost<{ job: MemoryJobSummary }>("channel-b/run", req);
}
export function pauseChannelBJob(jobId: string) {
  return memoryPost<{ job: MemoryJobSummary }>(`channel-b/jobs/${encodeURIComponent(jobId)}/pause`);
}
export function resumeChannelBJob(jobId: string) {
  return memoryPost<{ job: MemoryJobSummary }>(
    `channel-b/jobs/${encodeURIComponent(jobId)}/resume`,
  );
}
export function restoreMemoryCard(id: string) {
  return memoryPost<MemoryCard>(`cards/${encodeURIComponent(id)}/restore`);
}
export function buildMemoryExportUrl(query: MemoryExportQuery = {}) {
  const params = new URLSearchParams({ format: "jsonl" });
  if (query.status) params.set("status", query.status);
  if (query.track) params.set("track", query.track);
  return `/api/memory/export?${params}`;
}
export async function exportMemoryJsonl(query?: MemoryExportQuery): Promise<string> {
  const response = await fetch(buildMemoryExportUrl(query));
  if (!response.ok) throw new Error(`Export failed (${response.status})`);
  return response.text();
}
