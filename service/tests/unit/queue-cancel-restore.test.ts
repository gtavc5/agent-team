import { describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { Server } from "../../src/server/server";
import { HostRegistry } from "../../src/session/host";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { toWireMessage } from "../../src/workspace/summary";
import { FakeHost } from "./fakes";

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
  ensureLoaded: () => boolean;
  persistWorkspaceNow: ReturnType<typeof vi.fn>;
  broadcastMessageRemoved: ReturnType<typeof vi.fn>;
  flushPendingLeadTools: ReturnType<typeof vi.fn>;
  sendJson: ReturnType<typeof vi.fn>;
};

function cancelRpc(ws: Workspace) {
  const rpc: CancelRpc = {
    workspaces: new Map([[ws.id, ws]]),
    dispatchAllowed: true,
    isProjectSealed: () => false,
    ensureLoaded: () => true,
    persistWorkspaceNow: vi.fn(),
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
    server.rpc.ensureLoaded = () => false;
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
