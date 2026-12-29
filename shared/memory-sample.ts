export const MEMORY_LOG_MAX_SAMPLES = 168;
export const MEMORY_LOG_MAX_BYTES = 1024 * 1024;

export type MemorySampleReason = "startup" | "hourly";
export type MemoryWorkerMode = "worker" | "inline" | "idle";

export interface MemorySampleWorkspace {
  id: string;
  name: string;
  archived: boolean;
  messages: number;
  bytes: number;
}

export interface MemorySample {
  reason: MemorySampleReason;
  capturedAt: string;
  pid: number;
  uptimeSec: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  v8Malloc: number;
  detachedContexts: number;
  workerMode: MemoryWorkerMode;
  workerHeapUsed: number | null;
  workerHeapTotal: number | null;
  wsClients: number;
  workspacesLoaded: number;
  workspacesLoadedArchived: number;
  workspacesUnloadedArchived: number;
  agentsRunning: number;
  historyDbCacheEntries: number;
  residentMessages: number;
  residentBytesTotal: number;
  residentBytesEvents: number;
  topWorkspaces: MemorySampleWorkspace[];
}

const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNullableFiniteNum = (v: unknown): v is number | null => v === null || isFiniteNum(v);

function isMemorySampleWorkspace(value: unknown): value is MemorySampleWorkspace {
  if (!value || typeof value !== "object") return false;
  const w = value as Record<string, unknown>;
  return (
    typeof w.id === "string" &&
    typeof w.name === "string" &&
    typeof w.archived === "boolean" &&
    isFiniteNum(w.messages) &&
    isFiniteNum(w.bytes)
  );
}

export function isMemorySample(value: unknown): value is MemorySample {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    (r.reason === "startup" || r.reason === "hourly") &&
    typeof r.capturedAt === "string" &&
    Number.isFinite(Date.parse(r.capturedAt)) &&
    isFiniteNum(r.pid) &&
    isFiniteNum(r.uptimeSec) &&
    isFiniteNum(r.rss) &&
    isFiniteNum(r.heapUsed) &&
    isFiniteNum(r.heapTotal) &&
    isFiniteNum(r.external) &&
    isFiniteNum(r.arrayBuffers) &&
    isFiniteNum(r.v8Malloc) &&
    isFiniteNum(r.detachedContexts) &&
    (r.workerMode === "worker" || r.workerMode === "inline" || r.workerMode === "idle") &&
    isNullableFiniteNum(r.workerHeapUsed) &&
    isNullableFiniteNum(r.workerHeapTotal) &&
    isFiniteNum(r.wsClients) &&
    isFiniteNum(r.workspacesLoaded) &&
    isFiniteNum(r.workspacesLoadedArchived) &&
    isFiniteNum(r.workspacesUnloadedArchived) &&
    isFiniteNum(r.agentsRunning) &&
    isFiniteNum(r.historyDbCacheEntries) &&
    isFiniteNum(r.residentMessages) &&
    isFiniteNum(r.residentBytesTotal) &&
    isFiniteNum(r.residentBytesEvents) &&
    Array.isArray(r.topWorkspaces) &&
    r.topWorkspaces.every(isMemorySampleWorkspace)
  );
}

export function parseMemorySamplesText(raw: string, limit: number): MemorySample[] {
  const samples: MemorySample[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isMemorySample(parsed)) samples.push(parsed);
    } catch {
      // Ignore malformed lines so a partial write never breaks diagnostics.
    }
  }
  return limit > 0 ? samples.slice(-limit) : [];
}
