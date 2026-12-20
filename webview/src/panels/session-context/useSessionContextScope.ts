import { useCallback, useRef, useState } from "react";
import type { AgentInfo } from "../../domain/client";

export interface SessionContextScopeOptions {
  workspaceId: string;
  connected: boolean;
  agents: readonly AgentInfo[];
}

export type ContextQuery = readonly (readonly [string, string])[];

export function sessionContextParams(agentId: string | null, epochId: string): ContextQuery {
  const params: [string, string][] = [];
  if (agentId) params.push(["agentId", agentId]);
  if (epochId !== "current") params.push(["epochId", epochId]);
  return params;
}

export function useSessionContextScope({
  workspaceId,
  connected,
  agents,
}: SessionContextScopeOptions) {
  const [selectedAgentChoice, setSelectedAgentChoice] = useState<string | null>(null);
  const [previousConnectionState, setPreviousConnectionState] = useState({
    connected,
    agents,
    reloadTick: 0,
  });

  const isSelectionStale =
    selectedAgentChoice !== null && !agents.some((agent) => agent.id === selectedAgentChoice);
  const defaultAgentId = agents.find((agent) => agent.isDefault)?.id ?? agents[0]?.id ?? null;
  const inspectedAgentId = isSelectionStale
    ? defaultAgentId
    : (selectedAgentChoice ?? defaultAgentId);

  if (
    previousConnectionState.connected !== connected ||
    previousConnectionState.agents !== agents
  ) {
    const previousAgent =
      inspectedAgentId !== null
        ? previousConnectionState.agents.find((agent) => agent.id === inspectedAgentId)
        : undefined;
    const currentAgent =
      inspectedAgentId !== null ? agents.find((agent) => agent.id === inspectedAgentId) : undefined;
    const shouldReload =
      connected &&
      (!previousConnectionState.connected ||
        Boolean(previousAgent?.busy && currentAgent && !currentAgent.busy));
    setPreviousConnectionState({
      connected,
      agents,
      reloadTick: previousConnectionState.reloadTick + (shouldReload ? 1 : 0),
    });
  }
  if (isSelectionStale) setSelectedAgentChoice(null);

  const explicitAgentId = isSelectionStale ? null : selectedAgentChoice;
  const explicitAgentIdRef = useRef<string | null>(null);
  explicitAgentIdRef.current = explicitAgentId;

  const buildContextUrl = useCallback(
    (params: readonly (readonly [string, string])[], isItemEndpoint = false) => {
      const queryString = params
        .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
        .join("&");
      const basePath = `api/workspaces/${encodeURIComponent(workspaceId)}/context${isItemEndpoint ? "/item" : ""}`;
      return queryString ? `${basePath}?${queryString}` : basePath;
    },
    [workspaceId],
  );

  const requestedAgentId = explicitAgentId ?? defaultAgentId;
  const epochScope = `${workspaceId}:${requestedAgentId ?? ""}`;
  const [epochChoice, setEpochChoice] = useState({ scope: "", id: "current" });
  const selectedEpochId = epochChoice.scope === epochScope ? epochChoice.id : "current";
  function changeAgent(nextAgentId: string) {
    setSelectedAgentChoice(nextAgentId);
    setEpochChoice({ scope: `${workspaceId}:${nextAgentId}`, id: "current" });
  }

  const selectEpoch = useCallback(
    (nextEpochId: string) => setEpochChoice({ scope: epochScope, id: nextEpochId }),
    [epochScope],
  );

  function resolveAgentId(snapshotAgentId?: string | null) {
    return (
      explicitAgentId ??
      (snapshotAgentId && agents.some((agent) => agent.id === snapshotAgentId)
        ? snapshotAgentId
        : defaultAgentId)
    );
  }

  return {
    workspaceId,
    requestedAgentId,
    defaultAgentId,
    explicitAgentId,
    explicitAgentIdRef,
    selectedEpochId,
    reloadTick: previousConnectionState.reloadTick,
    buildContextUrl,
    resolveAgentId,
    changeAgent,
    selectEpoch,
  };
}
