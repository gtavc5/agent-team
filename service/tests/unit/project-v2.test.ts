import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectManager } from "../../src/project/manager";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import { ReportJournalStore } from "../../src/project/report-journal";
import type {
  DispatchAttempt,
  PromptEnvelope,
  SendHooks,
  SendReceipt,
} from "../../src/session/types";
import { loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { setupProjects, tick } from "./projectHarness";
import { createTaskAndStartWorker } from "./helpers/project-worker";
import { deferred } from "./helpers/async";

const callId = "worker-tool-call-1";

const closeRestoredManagers = new Set<() => void>();
afterEach(() => {
  for (const close of closeRestoredManagers) close();
  closeRestoredManagers.clear();
});

async function reportFixture() {
  const f = setupProjects();
  let manager = f.manager;
  let online = true;
  f.host.isLeadOnline = () => online;
  const save = (w: Workspace) => {
    saveWorkspace(f.base, w.getState(), w.takeChanged());
    saveIndex(f.base, [...f.workspaces.keys()]);
    f.host.history.changed();
  };
  f.host.saveWorkspaceNow = save;
  const { lead, project } = f.create("journal");
  const worker = await createTaskAndStartWorker(f, lead, { title: "worker", task: "implement" });
  const projectDir = path.join(f.base, "projects", project.id);
  const inboxFile = path.join(projectDir, "inbox.json");
  const journal = () => new ReportJournalStore().load(projectDir);
  const firstReport = () => journal()[0];
  const restart = () => {
    for (const w of f.workspaces.values()) void w.dispose();
    f.workspaces.clear();
    manager.close();
    manager = new ProjectManager(f.base, f.host);
    const callbacks = (id: string): WorkspaceCallbacks => ({
      ...workspaceCallbacks,
      onSaveNow: () => save(f.workspaces.get(id)!),
      canDispatch: (w) => manager.get(w.projectLink!.projectId)?.status === "active",
      onReportDeliveryState: (reportId, state, meta) =>
        manager.mirrorReportDelivery(f.workspaces.get(id)!, reportId, state, meta),
    });
    for (const state of loadAll(f.base)) {
      const w = Workspace.fromState(state, f.registry, callbacks(state.id));
      f.workspaces.set(w.id, w);
      for (const entry of w.agents.values()) entry.session.setPanelTools?.(manager.toolsFor(w));
    }
    const leadAfter = f.workspaces.get(lead.id)!;
    const restoredManager = manager;
    return {
      manager: restoredManager,
      lead: leadAfter,
      drain: (dispatch?: boolean) => restoredManager.drainInbox(project.id, dispatch),
      get session() {
        return f.session(leadAfter);
      },
    };
  };
  const call = (w: Workspace, name: string, args: Record<string, unknown> = {}, id?: string) =>
    f
      .session(w)
      .panelTools!.tools.find((tool) => tool.name === name)!
      .handler(args, undefined, id);
  const finish = (w = worker) =>
    call(w, "finish_task", { summary: "done", progress: "frozen context" }, callId);
  const finishOffline = () => {
    online = false;
    return finish();
  };
  const restartOnline = () => {
    const next = restart();
    online = true;
    return next;
  };
  const stageQueuedReport = async () => {
    await finishOffline();
    const next = restartOnline();
    await next.drain(false);
    return next;
  };
  closeRestoredManagers.add(() => manager.close());
  save(lead);
  save(worker);
  return {
    ...f,
    lead,
    worker,
    project,
    stageQueuedReport,
    inboxFile,
    firstReport,
    restart,
    save,
  };
}

function attempt(envelope: PromptEnvelope): DispatchAttempt {
  return {
    inputId: envelope.inputId,
    reportId: envelope.reportId,
    generation: 1,
    beforeLeafId: null,
    beforeEntryCount: 0,
    startedAt: 100,
  };
}

describe("Report outbox crash boundaries", () => {
  it("does not drain a stale queue row when the durable journal already records an uncertain outcome", async () => {
    const f = await reportFixture();
    await f.stageQueuedReport();
    const report = f.firstReport();
    const journal = new ReportJournalStore();
    journal.load(path.dirname(f.inboxFile));
    journal.updateLeadDelivery(report.reportId, { state: "outcome_unknown" });
    const after = f.restart();
    await after.drain();
    expect(after.session.sent).toHaveLength(0);
    expect(after.lead.findMessage(report.leadMessageId)?.status).toBe("outcome_unknown");
  });

  it("does not let recovery of a removed Lead settle the successor's in-flight dispatch", async () => {
    const f = await reportFixture();
    const { lead, manager, session } = await f.stageQueuedReport();
    const report = f.firstReport();
    const original = lead.resolveAgent()!.info.id;
    let receipt!: ReturnType<typeof deferred<SendReceipt>>;
    let stopped!: ReturnType<typeof deferred<void>>;
    vi.spyOn(f.registry.get("local")!, "destroySession").mockImplementationOnce(() => {
      stopped = deferred();
      return stopped.promise;
    });
    Object.assign(session, {
      send(envelope: PromptEnvelope, hooks: SendHooks) {
        hooks.onBeforeWrite?.(attempt(envelope));
        receipt = deferred<SendReceipt>();
        return receipt.promise;
      },
    });
    const successor = lead.addAgent("successor", "test", "", "", { backend: "codex" });
    const started = deferred<void>();
    Object.assign(lead.agents.get(successor.id)!.session, {
      send(envelope: PromptEnvelope, hooks: SendHooks) {
        hooks.onBeforeWrite?.(attempt(envelope));
        started.resolve();
        return new Promise<SendReceipt>(() => {});
      },
    });
    lead.dequeueNext(original);
    lead.removeAgent(original);
    f.save(lead);
    const recovering = manager.drainInbox(f.project.id);
    await tick();
    receipt.resolve({ disposition: "rejected" });
    await started.promise;
    stopped.resolve();
    await recovering;
    expect(lead.findMessage(report.leadMessageId)).toMatchObject({
      status: "dispatching",
      queuedFor: successor.id,
    });
    expect(f.firstReport().leadDelivery.state).toBe("dispatching");
  });
});
