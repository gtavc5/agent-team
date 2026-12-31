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
    leadTool: (tool: string, args?: Record<string, unknown>) => harness.call(lead, tool, args),
  };
}

export function messageWorker(call: ProjectHarness["call"], lead: Workspace, worker: Workspace) {
  return (message: string) =>
    call(lead, "manage_session", { action: "message", session_id: worker.id, message });
}

export function endSessionTurn(session: FakeSession, result: { interrupted?: true } = {}) {
  session.isRunning = false;
  session.emit("event", { kind: "result", content: "", ...result });
}

export function failSessionTurn(session: FakeSession, content: string) {
  session.isRunning = false;
  session.emit("event", { kind: "error", content });
}
