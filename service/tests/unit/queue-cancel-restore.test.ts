import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { BoundarySteer } from "../../src/session/handle";
import { makeUserMessage } from "../../src/workspace/dispatcher";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import { testDirectory } from "./helpers/temp-directory";
import { yaatLayout } from "../../src/storage/layout";
import { saveWorkspace, saveIndex, loadAll, closeHistory } from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { summarizeMessages, wireMessage } from "../../src/workspace/summary";
import { FakeHost, FakeSession } from "./fakes";
import { createWorkspace } from "./helpers/workspace-fixture";

async function boundaryQueue(explicitOnly = false, projectFirst = false) {
  const host = new FakeHost();
  let nextBoundarySteer: (explicitOnly: boolean) => BoundarySteer | undefined;
  vi.spyOn(host, "createSession").mockImplementation(
    (_id, config) =>
      (host.lastSession = Object.assign(new FakeSession(config), {
        setBoundarySteerSource(source: typeof nextBoundarySteer) {
          nextBoundarySteer = source;
        },
      })),
  );
  const saved: WorkspaceState[] = [];
  const dir = testDirectory("boundary-steer-");
  onTestFinished(() => closeHistory(dir));
  const onSaveNow = () => {
    saveWorkspace(dir, ws.getState());
    saved.push(loadAll(dir)[0]);
  };
  const submissions: string[] = [];
  const onUserSubmission: NonNullable<WorkspaceCallbacks["onUserSubmission"]> = ({ text }) =>
    submissions.push(text);
  const { ws, agent } = createWorkspace(host, { onSaveNow, onUserSubmission }, "mock/test", {
    backend: "pi",
  });
  saveIndex(dir, [ws.id]);
  onTestFinished(() => ws.dispose());
  const session = Object.assign(host.lastSession!, {
    steerTurnId: "turn-1",
    nextBoundarySteer: () => nextBoundarySteer(explicitOnly),
  });
  session.isRunning = true;
  session.emit("steer_turn_changed");
  if (projectFirst)
    expect(
      ws.deliver(
        "project delivery",
        { workspaceId: "worker", name: "Worker", role: "worker" },
        "project prompt",
      ),
    ).toBe("queued");
  const receipts: string[] = [];
  for (const text of ["first queued", "second queued"])
    await ws.sendMessage(
      text,
      undefined,
      undefined,
      undefined,
      () => receipts.push(text),
      undefined,
      undefined,
      undefined,
      undefined,
      { text, timeZone: "UTC" },
    );
  expect(receipts).toEqual(["first queued", "second queued"]);
  expect(
    saved.map((snapshot) =>
      snapshot.messages!.filter((m) => m.status === "queued" && !m.from).map((m) => m.content),
    ),
  ).toEqual([...(projectFirst ? [[]] : []), ["first queued"], ["first queued", "second queued"]]);
  const [first, row] = ws.messages.filter((m) => m.kind === "user" && !m.from);
  if (explicitOnly || !projectFirst) expect(session.nextBoundarySteer?.()).toBeUndefined();
  expect([first.steering, row.steering]).toEqual([undefined, undefined]);
  const promote = () => {
    expect(ws.promoteQueuedToCurrentTurn(row.id, "turn-1")).toBe(true);
    expect(row).toMatchObject({ status: "queued", steering: true });
    const steer = session.nextBoundarySteer?.();
    expect(steer?.envelope).toMatchObject({ inputId: row.id, text: row.content, trigger: "user" });
    return steer!;
  };
  return { ws, agent, session, promote, first, row, dir, submissions };
}

function endBoundaryTurn(ws: Workspace, agentId: string, session: FakeSession) {
  session.isRunning = false;
  ws.dequeueNext(agentId);
}

describe("WorkspaceDispatcher boundary steers", () => {
  it("rejects a stale promotion on the next turn and a cancelled row on the current turn", async () => {
    const { ws, session, agent, row, first } = await boundaryQueue();
    session.steerTurnId = "turn-2";
    session.emit("steer_turn_changed");
    expect(ws.getInfo().agents[0].steerTurnId).toBe("turn-2");
    expect(ws.getState().agents[0]).not.toHaveProperty("steerTurnId");
    expect(ws.promoteQueuedToCurrentTurn(row.id, "turn-1")).toBe(false);
    expect(ws.cancelQueued(first.id)).toBe(true);
    expect(ws.promoteQueuedToCurrentTurn(first.id, "turn-2")).toBe(false);
    expect(session.nextBoundarySteer?.()).toBeUndefined();
    endBoundaryTurn(ws, agent.id, session);
    expect(session.sent).toEqual(["second queued"]);
  });

  it("reads only the explicitly promoted row and leaves the earlier row queued", async () => {
    const { ws, session, agent, first, row, promote, submissions } = await boundaryQueue();
    const steer = promote();
    expect(steer.claim()).toBe(true);
    expect(ws.cancelQueued(row.id)).toBe(false);
    expect.soft(submissions).toEqual([]);
    steer.finish("read");
    steer.finish("read");
    expect(submissions).toEqual([row.content]);
    expect(row.status).toBe("done");
    expect(first.status).toBe("queued");
    expect(session.nextBoundarySteer?.()).toBeUndefined();
    endBoundaryTurn(ws, agent.id, session);
    expect(session.sent).toEqual(["first queued"]);
  });

  it.each([true, false])(
    "handles a project FIFO head with explicitOnly=%s",
    async (explicitOnly) => {
      const { ws, session, agent, first, row, promote } = await boundaryQueue(explicitOnly, true);
      const project = ws.messages.find((msg) => msg.from)!;
      expect(session.nextBoundarySteer()?.envelope.inputId).toBe(
        explicitOnly ? undefined : project.id,
      );
      const steer = promote();
      expect(steer.claim()).toBe(true);
      steer.finish("read");
      expect(row.status).toBe("done");
      expect([project.status, first.status]).toEqual(["queued", "queued"]);
      endBoundaryTurn(ws, agent.id, session);
      expect(session.sent).toEqual(["project prompt"]);
    },
  );

  it("promotes queued Lead messages across ACP explicitOnly while blocking non-lead, special, and unreported rows", async () => {
    const { ws, session, agent } = await boundaryQueue(true, false);
    const lead = { workspaceId: "lead-ws", name: "Lead", role: "lead" as const };
    ws.projectLink = { projectId: "p1", role: "worker" };

    // Reporting Lead message: no ACP auto-steer, but manually promotable with trigger "lead".
    expect(ws.deliver("lead follow-up", lead, "[From the project lead]\n\nlead follow-up")).toBe(
      "queued",
    );
    const leadMsg = ws.messages.find((m) => m.content === "lead follow-up")!;
    expect(wireMessage(leadMsg)).toMatchObject({ status: "queued", canPromote: true });
    expect(summarizeMessages([leadMsg])[0]).toMatchObject({ status: "queued", canPromote: true });
    expect(wireMessage(leadMsg, { unreported: true }).canPromote).toBeUndefined();
    expect(session.nextBoundarySteer?.()).toBeUndefined();

    // Unreported blocks both promotion and boundary steering.
    ws.projectLink = { projectId: "p1", role: "worker", unreported: true };
    expect(ws.promoteQueuedToCurrentTurn(leadMsg.id, "turn-1")).toBe(false);
    ws.projectLink = { projectId: "p1", role: "worker" };
    expect(ws.promoteQueuedToCurrentTurn(leadMsg.id, "turn-1")).toBe(true);
    expect(wireMessage(leadMsg).canPromote).toBeUndefined();
    ws.projectLink = { projectId: "p1", role: "worker", unreported: true };
    expect(session.nextBoundarySteer?.()).toBeUndefined();

    // Reporting restored: promoted Lead message crosses the ACP explicitOnly boundary cleanly.
    ws.projectLink = { projectId: "p1", role: "worker" };
    const steer = session.nextBoundarySteer?.();
    expect(steer?.envelope).toMatchObject({
      inputId: leadMsg.id,
      text: "[From the project lead]\n\nlead follow-up",
      trigger: "lead",
    });
    expect(steer?.claim()).toBe(true);
    steer?.finish("read");
    expect(leadMsg.status).toBe("done");

    // Non-promotable origins, slash commands, and internal envelopes stay blocked.
    ws.deliver("panel", { workspaceId: "w1", name: "Panel", role: "panel" }, "[From the panel] p");
    ws.deliver("worker", { workspaceId: "w2", name: "W2", role: "worker" }, "report");
    ws.deliver("peer", { workspaceId: "p2", name: "Peer", role: "peer" }, "peer");
    ws.deliver("/compact", lead, "[From the project lead]\n\n/compact");
    ws.messages.push(
      makeUserMessage("rep", "queued", {
        from: lead,
        queuedFor: agent.id,
        queuedEnvelope: { inputId: "rep-msg", reportId: "rep-1", text: "rep" },
      }),
      makeUserMessage("ctx", "queued", {
        from: lead,
        queuedFor: agent.id,
        queuedEnvelope: { inputId: "ctx-msg", panelContext: "outage", text: "ctx" },
      }),
    );
    for (const msg of ws.messages.filter((m) => m.from && m.status === "queued")) {
      expect(wireMessage(msg).canPromote).toBeUndefined();
      expect(ws.promoteQueuedToCurrentTurn(msg.id, "turn-1")).toBe(false);
    }
    expect(session.nextBoundarySteer?.()).toBeUndefined();
  });
});

describe("Queue durability", () => {
  it("retains an orphaned report for reassignment after restore", () => {
    const { ws, registry } = createWorkspace(new FakeHost());
    onTestFinished(() => ws.dispose());
    const report = makeUserMessage("report", "queued", {
      queuedFor: "gone",
      queuedEnvelope: { inputId: "r", text: "report", reportId: "rep-1" },
    });
    const restored = Workspace.fromState({ ...ws.getState(), messages: [report] }, registry);
    onTestFinished(() => restored.dispose());
    const [saved] = restored.getState().messages!;
    expect(saved).toMatchObject({
      id: report.id,
      status: "queued",
      queuedEnvelope: { reportId: "rep-1" },
    });
    expect(saved.queuedFor).toBeUndefined();
  });

  it("delivers three queued inputs in FIFO order after a rejected steer", async () => {
    const { ws, session, agent, first: f, row: s, promote } = await boundaryQueue();
    await ws.sendMessage("third queued");
    const t = ws.messages.filter((m) => m.kind === "user")[2];
    const steer = promote();
    expect(steer.claim()).toBe(true);
    steer.finish("rejected");
    expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.id)).toEqual([
      f.id,
      s.id,
      t.id,
    ]);
    endBoundaryTurn(ws, agent.id, session);
    await vi.waitFor(() => expect(f.status).toBe("done"));
    endBoundaryTurn(ws, agent.id, session);
    await vi.waitFor(() => expect(s.status).toBe("done"));
    endBoundaryTurn(ws, agent.id, session);
    await vi.waitFor(() => expect(t.status).toBe("done"));
    expect(session.sent).toEqual(["first queued", "second queued", "third queued"]);
  });

  it("keeps a promoted row queued when the metadata rename fails and permits a retry", async () => {
    const { ws, row, promote, dir } = await boundaryQueue();
    const steer = promote();
    const metadata = yaatLayout(dir).workspaceMetadataFile(ws.id);
    renameSync(metadata, metadata + ".saved");
    mkdirSync(metadata);
    expect(() => steer.claim()).toThrow();
    rmdirSync(metadata);
    renameSync(metadata + ".saved", metadata);
    expect(loadAll(dir)[0].messages?.find((m) => m.id === row.id)?.status).toBe("queued");
    expect(row).toMatchObject({ status: "queued", steering: true });
    expect(row).not.toHaveProperty("dispatchAttempt");
    expect(ws.cancelQueued(row.id)).toBe(false);
    // expectedTurnId is preserved so a retry claim succeeds cleanly once disk recovers.
    expect(steer.claim()).toBe(true);
  });
});

describe("Agent holds", () => {
  it("keeps spacing, rate-limit retry, and isolation resume mutually exclusive and properly persisted", async () => {
    const host = new FakeHost();
    const { ws, agent } = createWorkspace(host);
    onTestFinished(() => ws.dispose());
    const now = Date.now();

    // Spacing pause lifts with endPause and is never persisted.
    ws.pauseAgent(agent.id, now + 5_000, false);
    expect(ws.isRetryPending(agent.id)).toBe(false);
    expect(ws.getState().agents[0].pausedUntil).toBeUndefined();
    ws.endPause(agent.id);

    // Rate-limit retry persists pausedUntil + envelope and is not lifted by endPause.
    await ws.sendMessage("work");
    const scheduled = ws.scheduleRateLimitPause(agent.id, now + 60_000, now);
    expect(scheduled).toEqual({ hasEnvelope: true });
    expect(ws.isRetryPending(agent.id)).toBe(true);
    expect(ws.getState().agents[0]).toMatchObject({
      pausedUntil: now + 60_000,
      lastEnvelope: { text: "work" },
    });
    ws.endPause(agent.id);
    // A second pause request while a future retry is already active is ignored.
    expect(ws.scheduleRateLimitPause(agent.id, now + 120_000, now)).toBeNull();
    ws.scheduleRetry(agent.id, 60_000);
    expect(ws.pendingRetryCount).toBe(1);
    ws.clearRetry(agent.id);
    expect(ws.pendingRetryCount).toBe(0);
    expect(ws.getState().agents[0].pausedUntil).toBeUndefined();
  });
});
