import { vi } from "vitest";
import type { SidebarProps } from "../../src/sidebar/Sidebar";

const noop = () => {};

export function healthResponse(issues: object[] = []) {
  return { ok: true, json: () => Promise.resolve({ issues }) };
}

export function stubHealth(issues: object[] = []) {
  const fetch = vi
    .fn<(url: string, init?: RequestInit) => Promise<ReturnType<typeof healthResponse>>>()
    .mockResolvedValue(healthResponse(issues));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

export function sidebarProps(
  fields: Partial<SidebarProps> = {},
  action = () => noop,
): SidebarProps {
  return {
    workspaces: [],
    activeWsId: null,
    connected: true,
    committedProjectId: null,
    peekWsId: null,
    systemStatus: null,
    onSelect: action(),
    onDelete: action(),
    onPeek: action(),
    onCreateChat: action(),
    onOpenPalette: action(),
    onViewChanges: action(),
    onSearchSession: action(),
    onCopySessionLink: async () => {},
    onSetReporting: action(),
    onPromote: action(),
    onAttach: action(),
    onOrderProjects: action(),
    onOrderSessions: action(),
    onRestore: action(),
    onCreateProject: action(),
    onCreateIn: action(),
    onReplayDemo: action(),
    onDebugSnapshot: action(),
    onPurgeArchived: action(),
    ...fields,
  };
}
