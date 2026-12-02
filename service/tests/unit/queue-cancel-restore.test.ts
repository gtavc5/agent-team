import { describe, expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import { Server } from "../../src/server/server";
import { HostRegistry, type BoundarySteer } from "../../src/session/host";
import type { SessionConfig } from "../../src/session/types";
import {
  Workspace,
  type WorkspaceCallbacks,
  type WorkspaceState,
} from "../../src/workspace/workspace";
import { toWireMessage } from "../../src/workspace/summary";
import { FakeHost, FakeSession } from "./fakes";
import { createWorkspace } from "./helpers/workspace-fixture";

async function queuedWorkspace(callbacks: Partial<WorkspaceCallbacks> = {}) {
  const host = new FakeHost();
  const registry = new HostRegistry();
  registry.register(host);
  const ws = new Workspace("ws-1", "test", "project", "local", "/tmp", registry, {
    onNewMessage: () => {},
    onStreamEvent: () => {},
    onMessageDone: () => {},
    ...callbacks,
  });
  const agent = ws.addAgent("Alpha", "gpt-5.6-terra", "A", "#888", { backend: "codex" });
  host.lastSession!.isRunning = true;
  const quote = {
    messageId: "original",
    agentId: agent.id,
    content: "The complete original answer",
    workspaceId: "ws-source",
    from: { workspaceId: "ws-lead", name: "Lead", role: "lead" as const },
  };
  await ws.sendMessage(
    "@Alpha follow up",
    undefined,
    [{ name: "diagram.png", url: "uploads/diagram.png", path: "/tmp/diagram.png" }],
    quote,
  );
  return { ws, registry, quote, host };
}

type CancelRpc = {
  workspaces: Map<string, Workspace>;
  dispatchAllowed: boolean;
  isProjectSealed: () => boolean;
  residency: { load: () => boolean; flush: ReturnType<typeof vi.fn> };
  broadcastMessageRemoved: ReturnType<typeof vi.fn>;
  flushPendingLeadTools: ReturnType<typeof vi.fn>;
  sendJson: ReturnType<typeof vi.fn>;
};

function cancelRpc(ws: Workspace) {
  const rpc: CancelRpc = {
    workspaces: new Map([[ws.id, ws]]),
    dispatchAllowed: true,
    isProjectSealed: () => false,
    residency: { load: () => true, flush: vi.fn() },
    broadcastMessageRemoved: vi.fn(),
    flushPendingLeadTools: vi.fn(),
    sendJson: vi.fn(),
  };
  const handle = (
    Server.prototype as unknown as {
      handleMessage(this: CancelRpc, socket: WebSocket, msg: Record<string, unknown>): void;
    }
  ).handleMessage.bind(rpc);
  return {
    rpc,
    cancel(messageId: string, requestId: string) {
      handle({} as WebSocket, {
        type: "cancel_queued",
        workspaceId: ws.id,
        messageId,
        requestId,
      });
      return rpc.sendJson.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    },
  };
}

describe("queued message draft restoration data", () => {
  it("persists and broadcasts the complete quote, images and target without the dispatch envelope", async () => {
    const { ws, registry, quote } = await queuedWorkspace();
    const restored = Workspace.fromState(ws.getState(), registry);
    const queued = restored.messages.find((msg) => msg.status === "queued")!;
    expect(queued).toMatchObject({
      content: "@Alpha follow up",
      queuedFor: ws.agents.keys().next().value,
      images: [{ name: "diagram.png", url: "uploads/diagram.png" }],
      quote,
    });
    const wire = toWireMessage(queued);
    expect(wire.quote).toEqual(quote);
    expect(wire.queuedEnvelope).toBeUndefined();
  });

  it("returns the removed draft only to the requesting client after confirmed removal", async () => {
    const { ws, quote } = await queuedWorkspace();
    const queued = ws.messages.find((msg) => msg.status === "queued")!;
    const server = cancelRpc(ws);
    const result = server.cancel(queued.id, "cancel-1");
    expect(result).toMatchObject({
      type: "cancel_queued_result",
      requestId: "cancel-1",
      workspaceId: ws.id,
      messageId: queued.id,
      cancelled: true,
      message: { content: queued.content, images: queued.images, quote },
    });
    expect((result.message as typeof queued).queuedEnvelope).toBeUndefined();
    expect(server.rpc.broadcastMessageRemoved).toHaveBeenCalledWith(ws.id, queued.id, false);

    const refused = server.cancel(queued.id, "cancel-2");
    expect(refused).toMatchObject({
      requestId: "cancel-2",
      cancelled: false,
    });
    expect(refused).not.toHaveProperty("message");
  });

  it("omits recovery payloads for project deliveries and forwards while still cancelling them", async () => {
    const { ws } = await queuedWorkspace();
    const agentId = ws.agents.keys().next().value!;
    const original = ws.messages.find((msg) => msg.status === "queued")!;
    await ws.forwardMessage(original.id, agentId);
    ws.deliver(
      "Project instruction",
      { workspaceId: "ws-lead", name: "Lead", role: "lead" },
      "Project prompt",
    );
    const server = cancelRpc(ws);
    for (const content of ["", "Project instruction"]) {
      const queued = ws.messages.find((msg) => msg.status === "queued" && msg.content === content)!;
      const result = server.cancel(queued.id, `cancel-${content || "forward"}`);
      expect(result).toMatchObject({ cancelled: true });
      expect(result).not.toHaveProperty("message");
    }
  });

  it("correlates a refusal when the workspace is missing or cannot load", async () => {
    const { ws } = await queuedWorkspace();
    const server = cancelRpc(ws);
    server.rpc.workspaces.clear();
    expect(server.cancel("missing", "missing-workspace")).toMatchObject({
      requestId: "missing-workspace",
      cancelled: false,
    });
    server.rpc.workspaces.set(ws.id, ws);
    server.rpc.residency.load = () => false;
    expect(server.cancel("queued", "unloadable-workspace")).toMatchObject({
      requestId: "unloadable-workspace",
      cancelled: false,
    });
  });

  it("clears the complete quote in the terminal patch after dispatch", async () => {
    const patches: Array<{ quote?: unknown }> = [];
    const { ws, host } = await queuedWorkspace({
      onMessageDone: (_wsId, _id, _status, _content, _events, patch) => patches.push(patch ?? {}),
    });
    host.lastSession!.isRunning = false;
    host.lastSession!.emit("event", { kind: "result", content: "" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ws.messages.find((msg) => msg.content === "@Alpha follow up")?.quote).toBeUndefined();
    expect(patches.some((patch) => patch.quote === null)).toBe(true);
  });

  it("refuses restoration when the message has already started dispatching", async () => {
    const { ws } = await queuedWorkspace();
    const queued = ws.messages.find((msg) => msg.status === "queued")!;
    queued.status = "dispatching";
    const server = cancelRpc(ws);
    expect(server.cancel(queued.id, "cancel-race")).toMatchObject({
      requestId: "cancel-race",
      cancelled: false,
    });
    expect(server.rpc.broadcastMessageRemoved).not.toHaveBeenCalled();
    expect(ws.messages).toContain(queued);
  });
});

class BoundarySession extends FakeSession {
  steerTurnId: string | null = null;
  nextBoundarySteer?: () => BoundarySteer | undefined;
  setBoundarySteerSource(source: () => BoundarySteer | undefined) {
    this.nextBoundarySteer = source;
  }
}

async function boundaryQueue() {
  const host = new (class extends FakeHost {
    createSession(_id: string, config: SessionConfig) {
      return (this.lastSession = new BoundarySession(config));
    }
  })();
  const saved: WorkspaceState[] = [];
  const onSaveNow = vi.fn(() => saved.push(structuredClone(ws.getState())));
  const onMessageDone = vi.fn<WorkspaceCallbacks["onMessageDone"]>();
  const { ws, agent, registry } = createWorkspace(host, { onSaveNow, onMessageDone }, "mock/test", {
    backend: "pi",
  });
  onTestFinished(() => ws.dispose());
  const session = ws.agents.get(agent.id)!.session as BoundarySession;
  session.isRunning = true;
  session.steerTurnId = "turn-1";
  session.emit("steer_turn_changed");
  const receipts: string[] = [];
  for (const text of ["first queued", "second queued"])
    await ws.sendMessage(text, undefined, undefined, undefined, () => receipts.push(text));
  expect(receipts).toEqual(["first queued", "second queued"]);
  expect(
    saved.map((snapshot) =>
      snapshot.messages!.filter((m) => m.status === "queued").map((m) => m.content),
    ),
  ).toEqual([["first queued"], ["first queued", "second queued"]]);
  const [first, row] = ws.messages.filter((m) => m.kind === "user");
  expect(session.nextBoundarySteer?.()).toBeUndefined();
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
