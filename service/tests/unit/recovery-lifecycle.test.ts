import { afterEach, expect, it, vi } from "vitest";
import { START_SPACING_MS, ProjectManager } from "../../src/project/manager";
import { Server } from "../../src/server/server";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalHost } from "../../src/session/host";
import * as codex from "../../src/session/codex";
import { readWorkspaceMetadata, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { FakeHost } from "./fakes";
import { deferred } from "./helpers/async";
import { failNetwork, setupProjects, useRecoveryClock } from "./projectHarness";

async function waitingLead() {
  useRecoveryClock();
  const h = setupProjects();
  const { lead, project } = h.create("recovery lifecycle");
  const session = h.session(lead);
  await lead.sendMessage("start work");
  failNetwork(session);
  const outage = lead.leadOutage!;
  expect(outage.phase).toBe("waiting");
  return { ...h, project, lead, outage, session };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("defers a due recovery behind the deploy seal without shortening the window", async () => {
  const { host, outage, session } = await waitingLead();
  const { deadline, next } = outage;
  host.dispatchAllowed = () => false;
  await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
  expect(outage).toMatchObject({ phase: "waiting", attempts: 0, deadline });
  expect(session.sent).toEqual(["start work"]);
  host.dispatchAllowed = () => true;
  await vi.advanceTimersByTimeAsync(START_SPACING_MS + 1000);
  expect(outage).toMatchObject({ phase: "sending", attempts: 1, deadline });
});

it("still reaches the original cutoff when dispatch never reopens", async () => {
  const { host, outage, session } = await waitingLead();
  host.dispatchAllowed = () => false;
  vi.advanceTimersByTime(outage.deadline - Date.now());
  expect(outage).toMatchObject({ phase: "held", attempts: 0 });
  expect(session.sent).toEqual(["start work"]);
});

it("deleting the project cancels recovery and never saves the removed lead", async () => {
  const { lead, manager, outage, project, saved, session, workspaces } = await waitingLead();
  manager.delete(project.id);
  expect(workspaces.has(lead.id)).toBe(false);
  const count = saved.length;
  await vi.advanceTimersByTimeAsync(outage.deadline - Date.now());
  expect(outage).toMatchObject({ phase: "waiting", attempts: 0 });
  expect(saved).toHaveLength(count);
  expect(session.sent).toEqual(["start work"]);
});

it("sealing the project holds recovery before sealing its workspace, not at the next wake", async () => {
  const { lead, manager, outage, project, saved, session } = await waitingLead();
  const seal = lead.seal.bind(lead);
  lead.seal = async () => {
    expect(outage).toMatchObject({ phase: "held", attempts: 0 });
    expect(lead.isNetworkWaiting(outage.agentId)).toBe(false);
    await seal();
  };
  await manager.sealProject(project.id);
  const count = saved.length;
  await vi.advanceTimersByTimeAsync(outage.deadline - Date.now());
  expect(saved).toHaveLength(count);
  expect(session.sent).toEqual(["start work"]);
});

it.each(["resume", "close"])(
  "withholds recovery while the restored inbox is pending, then handles %s",
  async (action) => {
    const { base, lead, manager, outage } = await waitingLead();
    manager.close();
    saveWorkspace(base, lead.getState());
    saveIndex(base, [lead.id]);
    vi.setSystemTime(outage.next + 1);
    writeFileSync(
      join(base, "config.toml"),
      "[pi]\nenabled=false\n[pi.acp.proxy]\nenabled=false\n",
    );
    const host = new FakeHost();
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation(
      host.restoreSession.bind(host),
    );
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: false,
      authenticated: false,
      status: "unavailable",
      checkedAt: 1,
    });
    const entered = deferred();
    const release = deferred();
    vi.spyOn(ProjectManager.prototype, "drainInbox").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const server = new Server(0, base, base);
    const retirement = deferred();
    try {
      await entered.promise;
      const backend = host.lastSession!;
      await vi.advanceTimersByTimeAsync(1000);
      expect(backend.sent).toEqual([]);
      release.resolve();
      await server.listening;
      if (action === "close") {
        // Hold deployment retirement open while the recovery timer would expire.
        Object.defineProperty(server, "deploy", { value: { close: () => retirement.promise } });
        const closing = server.close();
        await vi.advanceTimersByTimeAsync(outage.deadline - Date.now());
        expect(backend.sent).toEqual([]);
        expect([...readWorkspaceMetadata(base)][0].leadOutage).toMatchObject({
          phase: "waiting",
          attempts: 0,
        });
        retirement.resolve();
        await closing;
      } else {
        await vi.advanceTimersByTimeAsync(START_SPACING_MS + 1000);
        expect(backend.sent).toHaveLength(1);
      }
    } finally {
      retirement.resolve();
      release.resolve();
      await server.close();
    }
  },
);
