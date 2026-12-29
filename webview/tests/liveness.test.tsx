import { AUTO_RELOAD } from "../src/domain/client";
import { claimReload } from "../src/state/uiBuilds";
import { uiUrl, productionRoot } from "../src/ui/builds";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "@testing-library/react";
import { RECONNECT_RECONCILE_TIMEOUT_MS, SendTracker } from "../src/state/requestTrackers";
import { PROBE_TIMEOUT_MS, HEARTBEAT_MS } from "../src/state/serverClient";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { message, workspace } from "./helpers/fixtures";
import {
  advanceTime,
  latestSocket,
  mountServerHook,
  openSocket,
  receive,
  setVisibility,
} from "./helpers/stateTestKit";

const init = initFrame([]);
const W = workspace("w", { project: "p", hostId: "h", cwd: "/", createdAt: 0 });
const openSnapshot = (ws: FakeSocket) => openSocket(ws, initFrame([W]));
const foreground = () => act(() => setVisibility("visible"));
const pong = { type: "pong" };
function connected() {
  const { sock: ws, result, unmount } = mountServerHook(initFrame([W]));
  return { ws, result, unmount };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  setVisibility("visible");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("connection liveness", () => {
  it.each([true, false])("heartbeats keep a socket only when answered (pong: %s)", (pong) => {
    const { sock } = mountServerHook(init);
    advanceTime(HEARTBEAT_MS);
    expect(sock.frames().filter((f) => f.type === "ping")).toEqual([{ type: "ping" }]);
    if (pong) receive(sock, { type: "pong" });
    advanceTime(PROBE_TIMEOUT_MS);
    expect(sock.readyState).toBe(pong ? FakeSocket.OPEN : FakeSocket.CLOSED);
    if (!pong) act(() => openSocket(latestSocket()));

    expect(FakeSocket.instances).toHaveLength(pong ? 1 : 2);
  });
});

describe("sending", () => {
  const sentMessages = () =>
    FakeSocket.instances.flatMap((s) => s.frames()).filter((f) => f.type === "send_message");

  it.each(["disconnect", "timeout"])(
    "never silently retries an unconfirmed send after %s",
    async (event) => {
      const { result, ws } = connected();
      let sent!: ReturnType<typeof result.current.sendMessage>;
      await act(async () => {
        ws.receive(init);
        sent = result.current.sendMessage("w", "send once");
        if (event === "disconnect") {
          ws.drop();
          vi.advanceTimersByTime(RECONNECT_RECONCILE_TIMEOUT_MS);
        } else {
          for (let i = 0; i < Math.ceil(120_000 / HEARTBEAT_MS); i++) {
            vi.advanceTimersByTime(HEARTBEAT_MS);
            ws.receive(pong);
          }
        }
        await sent;
      });
      expect(await sent).toBe("unknown");
      expect(sentMessages()).toHaveLength(1);
    },
  );

  it.each(["conversation snapshot", "local command snapshot", "history", "live message"])(
    "reconciles a dropped receipt from %s",
    async (proof) => {
      const { result, ws } = connected();
      const onConversation = vi.fn();
      const conversational = proof !== "local command snapshot";
      const text = conversational ? "send once" : "/model";
      let sent!: ReturnType<typeof result.current.sendMessage>;
      act(() => {
        sent = result.current.sendMessage(
          "w",
          text,
          undefined,
          undefined,
          undefined,
          "composer",
          undefined,
          undefined,
          onConversation,
        );
        if (proof !== "live message") ws.drop();
      });
      const requestId = String(sentMessages()[0].requestId);
      expect(requestId).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
      const row = message("admitted", {
        kind: "user",
        content: text,
        clientRequestId: requestId,
        clientRequestConversational: true,
      });
      if (proof === "live message") {
        receive(ws, { type: "new_message", workspaceId: "w", message: row });
      } else {
        advanceTime(2_000);
        const next = latestSocket();
        act(() =>
          openSocket(next, {
            ...initFrame([W]),
            admittedRequestIds: proof === "history" ? {} : { w: { [requestId]: conversational } },
          }),
        );
        if (proof === "history") {
          receive(next, messagePage("other", [row]));
          expect(onConversation).not.toHaveBeenCalled();
          receive(next, messagePage("w", [row]));
        }
      }
      expect(await sent).toBe("accepted");
      expect(onConversation).toHaveBeenCalledTimes(conversational ? 1 : 0);
      expect(sentMessages()).toHaveLength(1);
    },
  );

  it("creates a distinct send UUID even when randomUUID is unavailable", () => {
    const id = new SendTracker().nextId();
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal("crypto", { getRandomValues });
    const otherId = new SendTracker().nextId();
    expect(otherId).not.toBe(id);
    expect(otherId).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  });

  it.each(["pong", "timeout"])(
    "holds a send until the foreground probe gets %s",
    async (outcome) => {
      const { result, ws } = connected();
      foreground();
      expect(ws.frames().at(-1)).toEqual({ type: "ping" });
      let sent!: ReturnType<typeof result.current.sendMessage>;
      act(() => void (sent = result.current.sendMessage("w", "hi")));
      expect(sentMessages()).toEqual([]);
      await act(async () => {
        if (outcome === "pong") {
          ws.receive(pong);
          await Promise.resolve();
          ws.receive({ type: "send_receipt", requestId: sentMessages()[0].requestId });
        } else vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
        await sent;
      });
      if (outcome === "pong") {
        expect(await sent).toBe("accepted");
        expect(sentMessages()).toMatchObject([{ content: "hi" }]);
      } else {
        expect(await sent).toBe("not_sent");
        expect(ws.readyState).toBe(FakeSocket.CLOSED);
        expect(sentMessages()).toEqual([]);
      }
    },
  );
});

describe("connection attempts", () => {
  it.each([true, false])(
    "replaces an unresponsive socket, then a hanging replacement (opens: %s)",
    (opens) => {
      const { ws } = connected();
      foreground();
      expect(ws.frames().at(-1)).toEqual({ type: "ping" });
      advanceTime(PROBE_TIMEOUT_MS);
      expect(ws.readyState).toBe(FakeSocket.CLOSED);
      const attempt = latestSocket();
      expect(attempt).not.toBe(ws);
      expect(attempt.readyState).toBe(FakeSocket.CONNECTING);
      // Late events from the detached socket cannot settle the replacement probe or reconnect.
      act(() => {
        ws.receive(pong);
        ws.onclose?.();
      });
      if (opens) act(() => openSnapshot(attempt));
      advanceTime(PROBE_TIMEOUT_MS);
      expect(attempt.readyState).toBe(opens ? FakeSocket.OPEN : FakeSocket.CLOSED);
      expect(latestSocket() === attempt).toBe(opens);
      expect(FakeSocket.instances).toHaveLength(opens ? 2 : 3);
    },
  );

  it("does not reconnect after unmounting", () => {
    const { ws, unmount } = connected();
    unmount();
    // The browser reports the close asynchronously.
    act(() => ws.onclose?.());
    advanceTime(10_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe("UI release liveness", () => {
  afterEach(() => sessionStorage.clear());

  it("keeps the workspace and deployment prefix when switching between targets", () => {
    const root = "https://example.org/team/";
    const preview = uiUrl(root + "index.html?ws=old", "deadbeef", "a+b");
    expect(preview).toBe(root + "preview/deadbeef/?ws=a%2Bb");
    expect(productionRoot(preview).href).toBe(root);
    expect(uiUrl(preview, "production", "a+b")).toBe(root + "?ws=a%2Bb");
    expect(uiUrl(root + "preview/deadbeef/index.html", "cafeface", null)).toBe(
      root + "preview/cafeface/",
    );
  });

  it("retries stale HTML only once per target, rearming after rollback or a newer release", () => {
    expect(claimReload("production", "old", "new")).toBe(true);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
    sessionStorage.removeItem(AUTO_RELOAD);
    expect(claimReload("production", "old", "new")).toBe(false);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBeNull();
    expect(claimReload("deadbeef", "old", "new")).toBe(true);
    expect(claimReload("production", "old", "newer")).toBe(true);
    expect(claimReload("production", "old", "old")).toBe(false);
    expect(claimReload("production", "old", "newer")).toBe(true);
  });
});
