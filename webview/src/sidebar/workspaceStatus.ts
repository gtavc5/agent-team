import type { Workspace } from "../domain/client";
import { sessionState } from "../panels/scope";

export type GroupStatus = "working" | "waiting" | "sleeping" | "idle";

// Effective sidebar status: preserve the independent `busy` flag when
// `agent_busy` arrives before `agent_state` flips an explicit "idle" state.
export function workspaceStatus(ws: Workspace): GroupStatus {
  if (ws.archivedAt != null) return "idle";
  if (ws.agents.some((a) => a.busy)) return "working";
  const s = sessionState(ws);
  return s === "archived" ? "idle" : s;
}
