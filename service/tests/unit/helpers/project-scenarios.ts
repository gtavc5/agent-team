import { vi } from "vitest";
import * as path from "node:path";
import type { Workspace } from "../../../src/workspace/workspace";
import type { FakeSession } from "../fakes";
import { setupProjects } from "../projectHarness";

type ProjectHarness = ReturnType<typeof setupProjects>;

export function setupLeadProject(name: string) {
  const harness = setupProjects();
  const { project, lead } = harness.create(name);
  return {
    ...harness,
    project,
    lead,
    projectDir: path.join(harness.base, "projects", project.id),
    leadTool: (tool: string, args?: Record<string, unknown>) => harness.call(lead, tool, args),
  };
}

export function messageWorker(call: ProjectHarness["call"], lead: Workspace, worker: Workspace) {
  return (message: string) => call(lead, "message_session", { session_id: worker.id, message });
}

export function endSessionTurn(session: FakeSession, result: { interrupted?: true } = {}) {
  session.isRunning = false;
  session.emit("event", { kind: "result", content: "", ...result });
}

export function failSessionTurn(session: FakeSession, content: string) {
  session.isRunning = false;
  session.emit("event", { kind: "error", content });
}

export async function withProjectWatchClock(run: () => Promise<void>) {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
}

// Ordered panel contract shared by direct toolset tests and restored server sessions.
export const workerBoardToolNames = [
  "ask_questions",
  "report_progress",
  "finish_task",
  "current_task",
  "list_objectives",
  "write_objective",
  "add_items",
  "update_item",
  "list_issues",
  "read_issue",
  "write_issues",
  "write_issue_group",
  "close_issues",
  "list_notes",
  "read_note",
  "write_note",
  "project_status",
  "read_session",
  "search_history",
  "read_entry",
  "query_history",
];
