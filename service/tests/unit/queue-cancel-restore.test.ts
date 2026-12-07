import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CODEX_CAPABILITIES,
  type BoundarySteer,
  type HostSessionHandle,
  type SessionCapabilities,
} from "../../src/session/handle";
import { DeliveryQueue } from "../../src/workspace/delivery-queue";
import { makeUserMessage } from "../../src/workspace/dispatcher";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { isRetryPending, type Message, type WorkspaceState } from "../../src/workspace/types";
import { summarizeMessages, toWireMessage, wireMessage } from "../../src/workspace/summary";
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
  const onSaveNow = vi.fn(() => saved.push(structuredClone(ws.getState())));
  const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
  const { ws, agent, registry } = createWorkspace(host, { onSaveNow, onMessageDone }, "mock/test", {
    backend: "pi",
  });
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
    await ws.sendMessage(text, undefined, undefined, undefined, () => receipts.push(text));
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
  return { ws, agent, registry, session, host, promote, first, row, saved, onMessageDone };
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
    expect(toWireMessage(row)).toMatchObject({ status: "queued", canPromote: true });
    expect(ws.cancelQueued(first.id)).toBe(true);
    endBoundaryTurn(ws, agent.id, session);
    steer.finish("rejected");
    await vi.waitFor(() => expect(row.status).toBe("done"));
    expect(session.sent).toEqual([row.content]);
  });

  it("reads only the explicitly promoted row and leaves the earlier row queued", async () => {
    const { ws, session, agent, first, row, promote } = await boundaryQueue();
    const steer = promote();
    expect(steer.claim()).toBe(true);
    expect(ws.cancelQueued(row.id)).toBe(false);
    steer.finish("read");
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
    const { ws, registry, agent, host, promote, first, row, saved, onMessageDone } =
      await boundaryQueue();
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
    await ws.dispose();

    const restored = Workspace.fromState(atBroadcast!, registry);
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
        queuedFor: null,
        steering: false,
      },
    );
    endBoundaryTurn(ws, agent.id, session);
    expect(session.sent).toEqual(["first queued"]);

    const restored = Workspace.fromState(claimed, registry);
    onTestFinished(() => restored.dispose());
    restored.settlePlainDispatchingOnRestore();
    expect(restored.findMessage(row.id)?.status).toBe("outcome_unknown");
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
    expect(toWireMessage(leadMsg)).toMatchObject({ status: "queued", canPromote: true });
    expect(summarizeMessages([leadMsg])[0]).toMatchObject({ status: "queued", canPromote: true });
    expect(wireMessage(leadMsg, { unreported: true }).canPromote).toBeUndefined();
    expect(session.nextBoundarySteer?.()).toBeUndefined();

    // Unreported blocks both promotion and boundary steering.
    ws.projectLink = { projectId: "p1", role: "worker", unreported: true };
    expect(ws.promoteQueuedToCurrentTurn(leadMsg.id, "turn-1")).toBe(false);
    ws.projectLink = { projectId: "p1", role: "worker" };
    expect(ws.promoteQueuedToCurrentTurn(leadMsg.id, "turn-1")).toBe(true);
    expect(toWireMessage(leadMsg).canPromote).toBeUndefined();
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
      expect(toWireMessage(msg).canPromote).toBeUndefined();
      expect(ws.promoteQueuedToCurrentTurn(msg.id, "turn-1")).toBe(false);
    }
    expect(session.nextBoundarySteer?.()).toBeUndefined();
  });
});

describe("DeliveryQueue explicit state invariants", () => {
  it("projects phase transitions onto Message and preserves revealed pendingSurface across write claim", () => {
    const messages: Message[] = [];
    const queue = new DeliveryQueue(() => messages);
    const msg = makeUserMessage("hello", "queued");
    const envelope = { inputId: msg.id, text: "hello" };

    queue.admit(msg, "agent-1", envelope, "queued");
    messages.push(msg);
    expect(msg).toMatchObject({ status: "queued", queuedFor: "agent-1", queuedEnvelope: envelope });
    expect(msg.steering).toBeUndefined();

    expect(queue.markStarting(msg)).toBe(true);
    expect(msg.status).toBe("starting");
    expect(queue.revealPending(msg)).toBe(true);
    expect(msg.pendingDelivery).toBe("starting");

    const attempt = {
      inputId: msg.id,
      generation: 1,
      beforeLeafId: null,
      beforeEntryCount: 0,
      startedAt: 100,
    };
    const rollbackClaim = queue.claimWrite(msg, attempt);
    expect(typeof rollbackClaim).toBe("function");
    expect(msg).toMatchObject({
      status: "dispatching",
      dispatchAttempt: attempt,
      pendingDelivery: "starting",
    });

    // Requeue atomically clears transient delivery markers.
    queue.requeue(msg);
    expect(msg.status).toBe("queued");
    expect(msg.steering).toBeUndefined();
    expect(msg.pendingDelivery).toBeUndefined();
    expect(msg.dispatchAttempt).toBeUndefined();

    // Terminal settlement removes queue bookkeeping while preserving dispatchAttempt when present.
    queue.claimWrite(msg, attempt);
    queue.settle(msg, "done");
    expect(queue.hasActiveForAgent("agent-1")).toBe(false);
    expect(queue.hasAnyQueued()).toBe(false);
    expect(msg.status).toBe("done");
    expect(msg.queuedFor).toBeUndefined();
    expect(msg.queuedEnvelope).toBeUndefined();
    expect(msg.pendingDelivery).toBeUndefined();
    expect(msg.dispatchAttempt).toEqual(attempt);
  });

  it("prunes orphaned queued user rows and unassigns orphaned reports on restore", () => {
    let messages: Message[] = [];
    const queue = new DeliveryQueue(() => messages);
    const kept = makeUserMessage("kept", "queued", {
      queuedFor: "a1",
      queuedEnvelope: { inputId: "k", text: "kept" },
    });
    const dropped = makeUserMessage("dropped", "queued", {
      queuedFor: "gone",
      queuedEnvelope: { inputId: "d", text: "dropped" },
    });
    const orphanReport = makeUserMessage("report", "queued", {
      queuedFor: "gone",
      queuedEnvelope: { inputId: "r", reportId: "rep-1", text: "report" },
    });
    const touched: string[] = [];

    messages = queue.pruneOrphanedQueue([kept, dropped, orphanReport], new Set(["a1"]), (ids) =>
      touched.push(...ids),
    );
    expect(messages.map((m) => m.id)).toEqual([kept.id, orphanReport.id]);
    expect(orphanReport.queuedFor).toBeUndefined();
    expect(touched).toEqual([orphanReport.id]);
    expect(queue.hasQueued("a1")).toBe(true);
    expect(queue.findByReportId("rep-1")).toBe(orphanReport);
  });

  it("preserves exact [first, second, third] FIFO order on requeue and clears transient markers", async () => {
    const messages: Message[] = [];
    const queue = new DeliveryQueue(() => messages);
    const first = makeUserMessage("first", "queued");
    const second = makeUserMessage("second", "queued");
    const third = makeUserMessage("third", "queued");
    for (const m of [first, second, third]) {
      queue.admit(m, "agent-1", { inputId: m.id, text: m.content }, "queued");
      messages.push(m);
    }

    expect(queue.promote(second, "turn-1", false)).toEqual(expect.any(Function));
    expect(queue.isPromotedForTurn(second, "turn-1")).toBe(true);
    expect(queue.matchesActiveSteer(second, "turn-1")).toBe(true);
    queue.claimWrite(second, {
      inputId: second.id,
      generation: 1,
      beforeLeafId: null,
      beforeEntryCount: 0,
      startedAt: 100,
    });
    expect(queue.revealPending(second)).toBe(true);
    expect(second.pendingDelivery).toBe("sending");

    queue.requeue(second);
    expect(messages.map((m) => m.id)).toEqual([first.id, second.id, third.id]);
    expect(queue.listQueuedForAgent("agent-1").map((m) => m.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
    expect(second.status).toBe("queued");
    expect(second).not.toHaveProperty("steering");
    expect(second).not.toHaveProperty("pendingDelivery");
    expect(second).not.toHaveProperty("dispatchAttempt");
    expect(queue.isPromotedForTurn(second, "turn-1")).toBe(false);
    expect(queue.matchesActiveSteer(second, "turn-1")).toBe(false);
    expect(queue.nextForDequeue("agent-1")).toBe(first);

    // End-to-end Workspace check with 3 queued items across boundary claim rejection.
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
    expect(ws1.hasChanges()).toBe(false);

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
    const { ws: ws3, row: boundaryRow, promote, saved } = await boundaryQueue();
    const steer = promote();
    const saveIdx = saved.length;
    // Inject throwing onSaveNow through the workspace dispatcher's callback via spy on saved array push
    const pushSpy = vi.spyOn(saved, "push").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    expect(() => steer.claim()).toThrow("disk full");
    pushSpy.mockRestore();
    expect(saved.length).toBe(saveIdx);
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
      { queuedFor: null, steering: false },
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

describe("AgentHoldState and HostSessionHandle boundary invariants", () => {
  it("keeps spacing, rate-limit retry, and isolation resume mutually exclusive and properly persisted", async () => {
    const host = new FakeHost();
    const { ws, agent } = createWorkspace(host);
    onTestFinished(() => ws.dispose());
    const entry = ws.agents.get(agent.id)!;
    const now = Date.now();

    // Spacing pause lifts with endPause and is never persisted.
    ws.pauseAgent(agent.id, now + 5_000, false);
    expect(entry.dispatch.hold).toEqual({ kind: "spacing", until: now + 5_000 });
    expect(ws.isRetryPending(agent.id)).toBe(false);
    expect(ws.getState().agents[0].pausedUntil).toBeUndefined();
    ws.endPause(agent.id);
    expect(entry.dispatch.hold).toEqual({ kind: "none" });

    // Rate-limit retry persists pausedUntil + envelope and is not lifted by endPause.
    await ws.sendMessage("work");
    const scheduled = ws.scheduleRateLimitPause(agent.id, now + 60_000, now);
    expect(scheduled).toEqual({ hasEnvelope: true });
    expect(entry.dispatch.hold.kind).toBe("rate_limit_retry");
    expect(ws.isRetryPending(agent.id)).toBe(true);
    expect(ws.getState().agents[0]).toMatchObject({
      pausedUntil: now + 60_000,
      lastEnvelope: { text: "work" },
    });
    ws.endPause(agent.id);
    expect(isRetryPending(entry.dispatch.hold)).toBe(true);
    // A second pause request while a future retry is already active is ignored.
    expect(ws.scheduleRateLimitPause(agent.id, now + 120_000, now)).toBeNull();
    ws.clearRetry(agent.id);
    expect(entry.dispatch.hold).toEqual({ kind: "none" });
    expect(ws.getState().agents[0].pausedUntil).toBeUndefined();
  });

  it("drives Workspace behavior from HostSessionHandle capabilities and typed SessionEventMeta", async () => {
    const customCaps: SessionCapabilities = {
      ...CODEX_CAPABILITIES,
      preWriteWarningIsSystemNotice: true,
      standaloneCompactPreservesFailure: true,
      subagentEventsAdvanceStreamClock: false,
      explicitSettlement: true,
    };
    const host = new FakeHost();
    vi.spyOn(host, "createSession").mockImplementation(
      (_id, config) =>
        (host.lastSession = Object.assign(new FakeSession(config), {
          capabilities: customCaps,
        })),
    );
    const reports: string[] = [];
    const { ws, agent } = createWorkspace(
      host,
      { onReportDeliveryState: (id, state) => reports.push(`${id}:${state}`) },
      "custom/model",
      { backend: "codex" },
    );
    onTestFinished(() => ws.dispose());
    const session = host.lastSession!;
    const handle: HostSessionHandle = session;

    // 1. Pre-write warning routes to a system message via capabilities, regardless of backend name.
    vi.spyOn(handle, "send").mockImplementationOnce((_input, hooks) => {
      session.emit("event", { kind: "notice", level: "warning", content: "pre-write warning" });
      hooks?.onBeforeWrite?.({
        inputId: "i1",
        generation: 1,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      return Promise.resolve({ disposition: "handled" as const });
    });
    await ws.sendMessage("hello");
    expect(ws.messages.some((m) => m.kind === "system" && m.content === "pre-write warning")).toBe(
      true,
    );

    // 2. Backend-agnostic ProcessIsolation via SessionEventMeta isolates and retries once.
    let resolveIsolated!: () => void;
    const isolated = new Promise<void>((r) => {
      resolveIsolated = r;
    });
    vi.spyOn(handle, "send").mockImplementationOnce(() => {
      session.isRunning = true;
      return Promise.resolve({ disposition: "started" as const });
    });
    await ws.sendMessage("run task");
    const input = ws.messages.filter((m) => m.kind === "user").at(-1)!;
    const envelope = { inputId: input.id, text: "run task" };
    session.emit("user_message_accepted", { inputId: input.id });
    session.isRunning = false;
    session.emit(
      "event",
      { kind: "error", content: "backend interrupted" },
      {
        isolation: {
          isolated,
          retry: envelope,
          refusalText: "",
          source: "CustomTransport",
        },
      },
    );
    const entry = ws.agents.get(agent.id)!;
    expect(entry.dispatch.hold).toMatchObject({
      kind: "isolation_resume",
      source: "CustomTransport",
      mode: "replay",
    });
    // Isolation resume is transient and never persisted to AgentState.
    expect(ws.getState().agents[0].pausedUntil).toBeUndefined();

    const retrySpy = vi.spyOn(handle, "send");
    retrySpy.mockClear();
    retrySpy.mockResolvedValueOnce({ disposition: "handled" });
    resolveIsolated();
    await vi.waitFor(() => expect(retrySpy).toHaveBeenCalledOnce());
    expect(
      ws.messages.some(
        (m) => m.kind === "system" && m.content.includes("CustomTransport interrupted the turn"),
      ),
    ).toBe(true);

    // 3. Removing agent cancels owned timers cleanly without firing later.
    vi.useFakeTimers();
    try {
      session.emit("stream_progress");
      ws.removeAgent(agent.id);
      expect(entry.live.progressTimer).toBeUndefined();
      expect(entry.dispatch.dequeueTimer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    expect(reports).toEqual([]);
  });
});
