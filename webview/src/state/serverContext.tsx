import { setServerLanguage } from "../ui/i18n";
import { logicalModelKey } from "../../../shared/models";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { AsideAdvisorLastReply, CommandInfo, Project, Workspace } from "../domain/client";
import { selectAgentCommands, type ClientState } from "./clientStore";
import { selectUiDialogs } from "./uiDialogs";
import { ServerClient } from "./serverClient";

const ServerClientContext = createContext<ServerClient | null>(null);

export function ServerProvider({
  client: externalClient,
  children,
}: {
  client?: ServerClient;
  children: ReactNode;
}) {
  const ownedClientRef = useRef<ServerClient | null>(null);
  if (!externalClient && !ownedClientRef.current) {
    ownedClientRef.current = new ServerClient();
  }
  const client = externalClient ?? ownedClientRef.current!;

  useEffect(() => {
    if (externalClient) return;
    client.start();
    return () => client.stop();
  }, [client, externalClient]);

  return (
    <ServerClientContext.Provider value={client}>
      <ServerLanguage />
      {children}
    </ServerClientContext.Provider>
  );
}

function ServerLanguage() {
  const language = useServerSelector((s) => s.user.language);
  useLayoutEffect(() => setServerLanguage(language), [language]);
  return null;
}

export function useServerClient(): ServerClient {
  const client = useContext(ServerClientContext);
  if (!client) {
    throw new Error("useServerClient must be used inside a <ServerProvider>");
  }
  return client;
}

export function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  const keysA = Object.keys(a) as (keyof T)[];
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !Object.is(a[key], b[key])) return false;
  }
  return true;
}

function shallowArrayEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

export function useServerSelector<T>(
  selector: (state: ClientState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const client = useServerClient();
  const cache = useRef<{
    state: ClientState;
    selector: (state: ClientState) => T;
    value: T;
  } | null>(null);
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;

  const getSnapshot = useCallback(() => {
    const state = client.getState();
    const currentSelector = selectorRef.current;
    const prev = cache.current;
    if (prev && prev.state === state && prev.selector === currentSelector) {
      return prev.value;
    }
    const next = currentSelector(state);
    if (prev && isEqualRef.current(prev.value, next)) {
      cache.current = { state, selector: currentSelector, value: prev.value };
      return prev.value;
    }
    cache.current = { state, selector: currentSelector, value: next };
    return next;
  }, [client]);

  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export interface ConnectionStatus {
  connected: boolean;
  snapshotReady: boolean;
  connectionEpoch: number;
}

export function useConnectionStatus(): ConnectionStatus {
  return useServerSelector(
    (s) => ({
      connected: s.connected,
      snapshotReady: s.snapshotReady,
      connectionEpoch: s.connectionEpoch,
    }),
    shallowEqual,
  );
}

export function useWorkspace(id: string | null): Workspace | undefined {
  return useServerSelector((s) => (id ? s.workspaces.find((w) => w.id === id) : undefined));
}

export function useWorkspaces(): Workspace[] {
  return useServerSelector((s) => s.workspaces);
}

export function useWorkspaceIds(): ReadonlySet<string> {
  return useServerSelector((s) => s.workspaceIds);
}

export function useProjects(): Project[] {
  return useServerSelector((s) => s.projects);
}

export function useProject(id: string | undefined): Project | undefined {
  return useServerSelector((s) => (id ? s.projects.find((p) => p.id === id) : undefined));
}

export function useLastError(): string | null {
  return useServerSelector((s) => s.lastError);
}

export function useSessionDialogs(activeWsId: string | null) {
  return useServerSelector(
    (s) => selectUiDialogs(s.pendingDialogs, activeWsId, s.asides),
    (a, b) =>
      a.currentDialog === b.currentDialog &&
      a.otherDialogCount === b.otherDialogCount &&
      shallowArrayEqual(a.otherDialogs, b.otherDialogs),
  );
}

export function useExpiredDialogs() {
  return useServerSelector((s) => s.expiredDialogs);
}

export function useAgentCommands(
  workspaceId: string | null | undefined,
  agentId: string | null | undefined,
): CommandInfo[] {
  return useServerSelector(
    (s) => selectAgentCommands(s, workspaceId, agentId),
    (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
  );
}

export function useWorkspaceAsides(parentWorkspaceId: string | null): Workspace[] {
  return useServerSelector(
    (s) =>
      parentWorkspaceId
        ? s.asides.filter((a) => a.aside?.parentWorkspaceId === parentWorkspaceId)
        : [],
    shallowArrayEqual,
  );
}

export function useAside(asideId: string | null): Workspace | undefined {
  return useServerSelector((s) => (asideId ? s.asides.find((a) => a.id === asideId) : undefined));
}

export function usePriorAsideHints(
  parentWorkspaceId: string | null,
  excludeAsideId?: string,
): Record<string, AsideAdvisorLastReply> {
  return useServerSelector((s) => {
    const hints: Record<string, AsideAdvisorLastReply> = {};
    if (!parentWorkspaceId) return hints;
    for (const a of s.asides) {
      if (a.aside?.parentWorkspaceId !== parentWorkspaceId || a.id === excludeAsideId) continue;
      for (const [modelId, reply] of Object.entries(a.aside.lastReplyByModel ?? {})) {
        const key = logicalModelKey((reply.model || modelId).trim());
        if (!key) continue;
        const prev = hints[key];
        if (!prev || reply.timestamp >= prev.timestamp) {
          hints[key] = reply;
        }
      }
    }
    return hints;
  }, shallowEqual);
}
