import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { BoundarySteer } from "../../src/session/handle";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { type WorkspaceState } from "../../src/workspace/types";
import { toWireMessage } from "../../src/workspace/summary";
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
});
