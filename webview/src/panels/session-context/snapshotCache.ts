import type { SessionContextResponse } from "../../../../shared/session-context";

// Clear Context invalidates snapshots synchronously even when the inspector is
// closed. Keep its fetch and validation code out of the initial chat bundle.
const SESSION_CONTEXT_CACHE_LIMIT = 24;
const snapshotCache = new Map<string, SessionContextResponse>();

export function contextCacheKey(
  workspaceId: string,
  agentId: string | null,
  epochId: string,
): string {
  return JSON.stringify([workspaceId, agentId ?? "", epochId]);
}

export function getCachedSessionContext(key: string): SessionContextResponse | null {
  const cached = snapshotCache.get(key) ?? null;
  if (cached) {
    snapshotCache.delete(key);
    snapshotCache.set(key, cached);
  }
  return cached;
}

export function putCachedSessionContext(key: string, body: SessionContextResponse): void {
  snapshotCache.delete(key);
  snapshotCache.set(key, body);
  if (snapshotCache.size > SESSION_CONTEXT_CACHE_LIMIT) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest !== undefined) snapshotCache.delete(oldest);
  }
}

export function clearSessionContextCache(key?: string): void {
  if (key === undefined) snapshotCache.clear();
  else snapshotCache.delete(key);
}

export function clearSessionContextForWorkspace(workspaceId: string, agentId?: string): void {
  for (const key of snapshotCache.keys()) {
    try {
      const [cachedWs, cachedAgent] = JSON.parse(key) as [string, string, string];
      if (cachedWs !== workspaceId) continue;
      if (agentId !== undefined && cachedAgent !== "" && cachedAgent !== agentId) continue;
      snapshotCache.delete(key);
    } catch {
      snapshotCache.delete(key);
    }
  }
}
