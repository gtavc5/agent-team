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
    groupOverrides: {},
    searchResults: { query: "", hits: [] },
    systemStatus: null,
    onSelect: action(),
    onDelete: action(),
    onToggleGroup: action(),
    onSearch: () => true,
    onJump: action(),
    onCreate: action(),
    onCreateIn: action(),
    onReplayDemo: action(),
    onDebugSnapshot: action(),
    onPurgeArchived: action(),
    ...fields,
  };
}
