import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { BoundarySteer, HostSessionHandle } from "../../src/session/handle";
import { makeUserMessage } from "../../src/workspace/dispatcher";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import { testDirectory } from "./helpers/temp-directory";
import { yaatLayout } from "../../src/storage/layout";
import { saveWorkspace, saveIndex, loadAll, closeHistory } from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { summarizeMessages, wireMessage } from "../../src/workspace/summary";
import { FakeHost, FakeSession } from "./fakes";
import { createWorkspace, workspaceCallbacks } from "./helpers/workspace-fixture";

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
  const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
  const submissions: string[] = [];
  const onUserSubmission: NonNullable<WorkspaceCallbacks["onUserSubmission"]> = ({ text }) =>
    submissions.push(text);
  const { ws, agent, registry } = createWorkspace(
    host,
    { onSaveNow, onMessageDone, onUserSubmission },
    "mock/test",
    {
      backend: "pi",
    },
  );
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
  return {
    ws,
    agent,
    registry,
    session,
    host,
    promote,
    first,
    row,
    saved,
    onMessageDone,
    dir,
    submissions,
    onUserSubmission,
  };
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

  it("releases an unwritten promotion and ignores its late denial after normal dispatch starts", async () => {
    const { ws, session, agent, first, row, promote } = await boundaryQueue();
    const steer = promote();
    expect(ws.cancelQueued(row.id)).toBe(false);
    steer.finish("rejected");
    expect(wireMessage(row)).toMatchObject({ status: "queued", canPromote: true });
    expect(ws.cancelQueued(first.id)).toBe(true);
    endBoundaryTurn(ws, agent.id, session);
    steer.finish("rejected");
    await vi.waitFor(() => expect(row.status).toBe("done"));
    expect(session.sent).toEqual([row.content]);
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

  it("restores a rejected boundary claim in FIFO order exactly once after an immediate crash", async () => {
    const {
      ws,
      registry,
      agent,
      host,
      promote,
      first,
      row,
      saved,
      onMessageDone,
      submissions,
      onUserSubmission,
    } = await boundaryQueue();
    const steer = promote();
    expect(steer.claim()).toBe(true);
    expect(saved.at(-1)?.messages?.find((m) => m.id === row.id)).toMatchObject({
      status: "dispatching",
    });
    expect(row).not.toHaveProperty("dispatchAttempt");

    let atBroadcast: WorkspaceState | undefined;
    onMessageDone.mockImplementationOnce(() => {
      atBroadcast = saved.at(-1);
    });
    steer.finish("rejected");
    expect(atBroadcast?.messages?.filter((m) => m.kind === "user").map((m) => m.id)).toEqual([
      first.id,
      row.id,
    ]);
    expect(atBroadcast?.messages?.find((m) => m.id === row.id)).toMatchObject({
      status: "queued",
      queuedFor: agent.id,
    });
    expect(row.steering).toBeFalsy();
    expect.soft(submissions).toEqual([]);
    await ws.dispose();

    const restored = Workspace.fromState(atBroadcast!, registry, {
      ...workspaceCallbacks,
      onUserSubmission,
    });
    onTestFinished(() => restored.dispose());
    const session = host.lastSession!;
    restored.settleStartingOnRestore();
    restored.settlePlainDispatchingOnRestore();
    restored.dequeueNext(agent.id);
    expect(session.sent).toEqual(["first queued"]);
    await vi.waitFor(() => expect(restored.findMessage(first.id)?.status).toBe("done"));
    endBoundaryTurn(restored, agent.id, session);
    await vi.waitFor(() =>
      expect(restored.messages.filter((m) => m.kind === "user").map((m) => m.status)).toEqual([
        "done",
        "done",
      ]),
    );
    endBoundaryTurn(restored, agent.id, session);
    expect(session.sent).toEqual(["first queued", "second queued"]);
    expect(submissions).toEqual(session.sent);
  });

  it("never replays a written steer without a receipt, live or after restore", async () => {
    const { ws, registry, session, agent, host, promote, row, saved, onMessageDone } =
      await boundaryQueue();
    const steer = promote();
    expect(steer.claim()).toBe(true);
    const claimed = saved.at(-1)!;
    expect(claimed.messages?.find((m) => m.id === row.id)?.status).toBe("dispatching");
    // After a write, an unconfirmed outcome is terminal, not a rejection.
    steer.finish("outcome_unknown");
    expect(row.status).toBe("outcome_unknown");
    expect(onMessageDone).toHaveBeenCalledWith(
      ws.id,
      row.id,
      "outcome_unknown",
      row.content,
      undefined,
      {
        to: agent.id,
        queuedFor: null,
        steering: false,
      },
    );
    endBoundaryTurn(ws, agent.id, session);
    expect(session.sent).toEqual(["first queued"]);

    const restored = Workspace.fromState(claimed, registry);
    onTestFinished(() => restored.dispose());
    restored.settlePlainDispatchingOnRestore();
    expect(restored.findMessage(row.id)).toMatchObject({ status: "outcome_unknown", to: agent.id });
    restored.dequeueNext(agent.id);
    expect(host.lastSession!.sent).toEqual(["first queued"]);
  });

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

  it("rolls back delivery state completely when onSaveNow throws on enqueue, promote, claim, or persistWriteClaim", async () => {
    // 1. enqueue (manual send)
    const host1 = new FakeHost();
    let failSave = false;
    const { ws: ws1 } = createWorkspace(host1, {
      onSaveNow: () => {
        if (failSave) throw new Error("disk full");
      },
    });
    onTestFinished(() => ws1.dispose());
    failSave = true;
    await expect(ws1.sendMessage("should rollback")).rejects.toThrow("disk full");
    expect(ws1.messages.filter((m) => m.kind === "user")).toEqual([]);
    expect(ws1.hasQueuedInput).toBe(false);

    // 2. promoteQueuedToCurrentTurn (direct steer)
    const host2 = new FakeHost();
    const steerMock = vi.fn().mockResolvedValue(true);
    vi.spyOn(host2, "createSession").mockImplementation(
      (_id, config) =>
        (host2.lastSession = Object.assign(new FakeSession(config), {
          steer: steerMock,
          steerTurnId: "turn-1",
          isRunning: true,
        })),
    );
    let failDirectSave = false;
    const { ws: ws2 } = createWorkspace(
      host2,
      {
        onSaveNow: () => {
          if (failDirectSave) throw new Error("disk full");
        },
      },
      "mock/codex",
      { backend: "codex" },
    );
    onTestFinished(() => ws2.dispose());
    await ws2.sendMessage("queued for direct steer");
    const directRow = ws2.messages.find((m) => m.kind === "user")!;
    failDirectSave = true;
    expect(() => ws2.promoteQueuedToCurrentTurn(directRow.id, "turn-1")).toThrow("disk full");
    expect(directRow.status).toBe("queued");
    expect(directRow).not.toHaveProperty("steering");
    expect(steerMock).not.toHaveBeenCalled();
    failDirectSave = false;
    expect(ws2.cancelQueued(directRow.id)).toBe(true);

    // 3. boundary steer claim()
    const { ws: ws3, row: boundaryRow, promote, dir } = await boundaryQueue();
    const steer = promote();
    const metadata = yaatLayout(dir).workspaceMetadataFile(ws3.id);
    renameSync(metadata, metadata + ".saved");
    mkdirSync(metadata);
    expect(() => steer.claim()).toThrow();
    rmdirSync(metadata);
    renameSync(metadata + ".saved", metadata);
    expect(loadAll(dir)[0].messages?.find((m) => m.id === boundaryRow.id)?.status).toBe("queued");
    expect(boundaryRow).toMatchObject({ status: "queued", steering: true });
    expect(boundaryRow).not.toHaveProperty("dispatchAttempt");
    expect(ws3.cancelQueued(boundaryRow.id)).toBe(false);
    // expectedTurnId is preserved so a retry claim succeeds cleanly once disk recovers.
    expect(steer.claim()).toBe(true);

    // 4. idle persistWriteClaim (onBeforeWrite) -> settles as "error", not "outcome_unknown"
    const host4 = new FakeHost();
    const onMessageDone4 = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
    let failBeforeWriteSave = false;
    const { ws: ws4 } = createWorkspace(host4, {
      onMessageDone: onMessageDone4,
      onSaveNow: () => {
        if (failBeforeWriteSave) throw new Error("disk full");
      },
    });
    onTestFinished(() => ws4.dispose());
    const session4: HostSessionHandle = host4.lastSession!;
    vi.spyOn(session4, "send").mockImplementationOnce((_input, hooks) => {
      failBeforeWriteSave = true;
      try {
        hooks?.onBeforeWrite?.({
          inputId: "i-idle",
          generation: 1,
          beforeLeafId: null,
          beforeEntryCount: 0,
          startedAt: Date.now(),
        });
      } finally {
        failBeforeWriteSave = false;
      }
      return Promise.resolve();
    });
    await ws4.sendMessage("idle write fail");
    const idleMsg = ws4.messages.find((m) => m.kind === "user")!;
    expect(idleMsg.status).toBe("error");
    expect(idleMsg).not.toHaveProperty("dispatchAttempt");
    expect(onMessageDone4).toHaveBeenCalledWith(
      ws4.id,
      idleMsg.id,
      "error",
      "idle write fail",
      undefined,
      { to: ws4.getInfo().agents[0].id, queuedFor: null, steering: false },
    );
  });

  it("separates pre-write reservations from post-write-fence inputs across crash recovery", async () => {
    // Pre-write reservation (queued + steering on Pi) restores as queued, cancellable, and dispatchable.
    const { ws, registry, agent, host, row, promote } = await boundaryQueue();
    promote();
    expect(row).toMatchObject({ status: "queued", steering: true });
    const preWriteState = ws.getState();

    const restoredCancellable = Workspace.fromState(structuredClone(preWriteState), registry);
    onTestFinished(() => restoredCancellable.dispose());
    restoredCancellable.settleStartingOnRestore();
    restoredCancellable.settlePlainDispatchingOnRestore();
    expect(restoredCancellable.findMessage(row.id)).toMatchObject({ status: "queued" });
    expect(restoredCancellable.findMessage(row.id)?.steering).toBeUndefined();
    expect(restoredCancellable.cancelQueued(row.id)).toBe(true);

    const restoredDispatchable = Workspace.fromState(structuredClone(preWriteState), registry);
    onTestFinished(() => restoredDispatchable.dispose());
    restoredDispatchable.settleStartingOnRestore();
    restoredDispatchable.settlePlainDispatchingOnRestore();
    restoredDispatchable.dequeueNext(agent.id);
    expect(host.lastSession!.sent).toEqual(["first queued"]);
    await vi.waitFor(() =>
      expect(restoredDispatchable.messages.find((m) => m.content === "first queued")?.status).toBe(
        "done",
      ),
    );
    endBoundaryTurn(restoredDispatchable, agent.id, host.lastSession!);
    await vi.waitFor(() => expect(restoredDispatchable.findMessage(row.id)?.status).toBe("done"));
    expect(host.lastSession!.sent).toEqual(["first queued", "second queued"]);

    // Post-write-fence inputs (dispatching): plain row -> outcome_unknown; report row -> native probe only, never replayed.
    const reportState = structuredClone(preWriteState);
    const plainMsg = reportState.messages!.find((m) => m.id === row.id)!;
    plainMsg.status = "dispatching";
    delete plainMsg.steering;
    const reportRow = makeUserMessage("report input", "dispatching", {
      id: "rep-msg-1",
      queuedFor: agent.id,
      queuedEnvelope: { inputId: "rep-msg-1", reportId: "rep-1", text: "report input" },
      dispatchAttempt: {
        inputId: "rep-msg-1",
        reportId: "rep-1",
        generation: 1,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: 100,
      },
    });
    reportState.messages!.push(reportRow);

    const restoredPostWrite = Workspace.fromState(reportState, registry);
    onTestFinished(() => restoredPostWrite.dispose());
    restoredPostWrite.settleStartingOnRestore();
    restoredPostWrite.settlePlainDispatchingOnRestore();
    expect(restoredPostWrite.findMessage(plainMsg.id)?.status).toBe("outcome_unknown");
    const restoredReport = restoredPostWrite.findMessage("rep-msg-1")!;
    expect(restoredReport.status).toBe("dispatching");
    await restoredPostWrite.recoverDispatchingReport(restoredReport, (settle) => {
      settle();
      return Promise.resolve();
    });
    expect(restoredReport.status).toBe("outcome_unknown");
    restoredPostWrite.dequeueNext(agent.id);
    expect(host.lastSession!.sent).toEqual(["first queued"]);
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
