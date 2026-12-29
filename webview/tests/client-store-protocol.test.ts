import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isContextClearedMessage,
  isForkableAnchorReply,
  isInterruptedMessage,
} from "../src/domain/client";
import { ClientStore } from "../src/state/clientStore";
import { WsTransport } from "../src/state/wsTransport";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { agent, message, workspace } from "./helpers/fixtures";

describe("typed WS protocol and structured state live-vs-reconnect parity", () => {
  afterEach(() => {
    FakeSocket.instances = [];
    vi.unstubAllGlobals();
  });

  it("applies recipient changes even after queuedFor clears", () => {
    const store = new ClientStore({ retainInactive: false });
    const ws = workspace("w", { agents: [agent("a"), agent("b")] });
    const row = message("u", {
      kind: "user",
      agentId: null,
      content: "report",
      to: "a",
      queuedFor: "a",
      status: "queued",
    });
    try {
      store.applyFrame(initFrame([ws]), 1);
      store.applyFrame(messagePage(ws.id, [row]));
      store.applyFrame({
        type: "message_done",
        workspaceId: ws.id,
        messageId: row.id,
        content: row.content,
        status: "done",
        queuedFor: null,
        to: "b",
      });
      const live = store.getState().workspaces[0].messages[0];
      expect(live.to).toBe("b");
      expect(live.queuedFor).toBeUndefined();
    } finally {
      store.dispose();
    }
  });

  it("produces identical interrupted and context-cleared state across live delivery and fresh reconnect snapshot", () => {
    const ws = workspace("ws-1", { agents: [agent("a-1")] });
    const interruptedWireMsg = message("m-reply", {
      agentId: "a-1",
      content: "partial reply\n\n*\\[interrupted\\]*",
      status: "done",
      interrupted: true,
      timestamp: 20,
    });
    const clearedWireMsg = message("m-clear", {
      kind: "system",
      agentId: "a-1",
      content: "A **Laffey** context cleared",
      status: "done",
      systemKind: "context_cleared",
      timestamp: 30,
    });

    const live = new ClientStore({ retainInactive: false });
    const fresh = new ClientStore({ retainInactive: false });
    try {
      live.applyFrame(initFrame([ws]), 1);
      live.applyFrame(messagePage("ws-1", [], { hasMore: false }));
      live.applyFrame({
        type: "new_message",
        workspaceId: "ws-1",
        message: message("m-reply", {
          agentId: "a-1",
          content: "partial reply",
          status: "streaming",
          timestamp: 20,
        }),
      });
      live.applyFrame({
        type: "message_done",
        workspaceId: "ws-1",
        messageId: "m-reply",
        status: "done",
        content: interruptedWireMsg.content,
        interrupted: true,
      });
      live.applyFrame({
        type: "new_message",
        workspaceId: "ws-1",
        message: clearedWireMsg,
      });

      fresh.applyFrame(initFrame([ws]), 2);
      fresh.applyFrame(
        messagePage("ws-1", [interruptedWireMsg, clearedWireMsg], { hasMore: false }),
      );

      const liveMsgs = live.getState().workspaces[0].messages;
      const freshMsgs = fresh.getState().workspaces[0].messages;
      expect(liveMsgs).toEqual(freshMsgs);
      expect(isInterruptedMessage(liveMsgs[0])).toBe(true);
      expect(isForkableAnchorReply(liveMsgs[0])).toBe(false);
      expect(isContextClearedMessage(liveMsgs[1])).toBe(true);
    } finally {
      live.dispose();
      fresh.dispose();
    }
  });

  it("ignores malformed, unknown, and incomplete known-type server frames in WsTransport without throwing", () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const received: unknown[] = [];
    const store = new ClientStore({ retainInactive: false });
    const transport = new WsTransport({
      onOpen: () => {},
      onClose: () => {},
      onFrame: (msg) => {
        received.push(msg);
        store.applyFrame(msg);
      },
    });
    transport.start();
    const sock = FakeSocket.instances[0];
    sock.open();

    expect(() => sock.onmessage?.({ data: "{bad json" })).not.toThrow();
    expect(() => sock.receive(null)).not.toThrow();
    expect(() => sock.receive(["array"])).not.toThrow();
    expect(() => sock.receive({ type: "future_unknown_event", foo: 1 })).not.toThrow();
    // Known server frame types missing required fields must be rejected at the transport boundary.
    for (const malformed of [
      { type: "init" },
      { type: "workspace_updated" },
      { type: "workspace_created", workspace: null },
      { type: "workspace_messages", workspaceId: "ws-1" },
      { type: "new_message", workspaceId: "ws-1" },
      { type: "message_done", workspaceId: "ws-1", messageId: "m-1" },
      { type: "agent_updated", workspaceId: "ws-1" },
      { type: "project_updated", project: {} },
    ]) {
      expect(() => sock.receive(malformed)).not.toThrow();
    }
    expect(received).toEqual([]);

    sock.receive({ type: "pong" });
    expect(received).toEqual([{ type: "pong" }]);
    transport.stop();
    store.dispose();
  });
});

it("keeps the cached root history epoch until the replacement page arrives", () => {
  const store = new ClientStore({ retainInactive: false });
  const root = workspace("root");
  store.setConnected(true, 1);
  store.applyFrame(initFrame([root]), 1);
  store.applyFrame(messagePage(root.id, [message("cached")]));
  store.setConnected(true, 2);
  store.applyFrame(initFrame([root]), 2);
  expect(store.getState().workspaces[0]).toMatchObject({
    messagesEpoch: 1,
    messages: [{ id: "cached" }],
  });
  store.applyFrame(messagePage(root.id, [message("fresh")]));
  expect(store.getState().workspaces[0]).toMatchObject({
    messagesEpoch: 2,
    messages: [{ id: "fresh" }],
  });
});

it("keeps detached around windows isolated from live tail arrivals and dedupes timestamp ties", () => {
  const store = new ClientStore({ retainInactive: false });
  const root = workspace("root");
  store.setConnected(true, 1);
  store.applyFrame({ ...initFrame([root]), historyWindow: true }, 1);
  store.markLoadingAround(root.id, "m10");
  store.applyFrame({
    type: "workspace_messages",
    workspaceId: root.id,
    around: "m10",
    hasMore: true,
    hasNewer: true,
    messages: [message("m9", { timestamp: 9 }), message("m10", { timestamp: 10 })],
  });

  // Live tail arrivals must not splice onto the detached historical slice.
  store.applyFrame({
    type: "new_message",
    workspaceId: root.id,
    message: message("m101", { timestamp: 101 }),
  });
  expect(store.getState().workspaces[0].messages.map((m) => m.id)).toEqual(["m9", "m10"]);
  expect(store.getState().workspaces[0].lastMessageAt).toBe(101);

  // Forward paging dedupes timestamp ties cleanly.
  store.markLoadingNewer(root.id, 10);
  store.applyFrame({
    type: "workspace_messages",
    workspaceId: root.id,
    after: 10,
    hasNewer: false,
    messages: [message("m10", { timestamp: 10 }), message("m11", { timestamp: 11 })],
  });
  expect(store.getState().workspaces[0].messages.map((m) => m.id)).toEqual(["m9", "m10", "m11"]);
  store.dispose();
});
