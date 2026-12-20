import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "@testing-library/react";
import { PROBE_TIMEOUT_MS, HEARTBEAT_MS, ServerClient } from "../src/state/serverClient";
import { AUTO_RELOAD, AUTO_RELOAD_TARGET } from "../src/domain/client";
import { FakeSocket, initFrame } from "./fakeSocket";
import { workspace } from "./helpers/fixtures";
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
        if (event === "disconnect") ws.drop();
        else {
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
describe("buildId auto-reload", () => {
  const originalLocation = window.location;
  let reloadMock: ReturnType<typeof vi.fn>;

  function setBuildMeta(buildId: string | null) {
    document.querySelector('meta[name="yaat-build"]')?.remove();
    if (buildId !== null) {
      const meta = document.createElement("meta");
      meta.setAttribute("name", "yaat-build");
      meta.setAttribute("content", buildId);
      document.head.appendChild(meta);
    }
  }

  beforeEach(() => {
    sessionStorage.clear();
    setBuildMeta(null);
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, reload: reloadMock },
    });
  });

  afterEach(() => {
    setBuildMeta(null);
    sessionStorage.clear();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  });

  it("reloads immediately on cold start when HTML buildId differs from first init buildId", () => {
    setBuildMeta("build-old");
    const client = new ServerClient({ mode: "live" });
    client.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });

    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-new");
  });

  it("prevents an infinite reload loop when stale HTML persists after reloading for the same target, and resets once matched", () => {
    setBuildMeta("build-old");
    sessionStorage.setItem(AUTO_RELOAD_TARGET, "build-new");

    const staleClient = new ServerClient({ mode: "live" });
    staleClient.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });

    expect(reloadMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBeNull();
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-new");

    // A later deploy to a newer build still triggers a single reload attempt.
    staleClient.handleServerMessage({ ...initFrame([W]), buildId: "build-newer" });
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-newer");

    // Rolling back to the already-loaded HTML buildId does not reload and clears the loop guard.
    reloadMock.mockClear();
    sessionStorage.removeItem(AUTO_RELOAD);
    sessionStorage.setItem(AUTO_RELOAD_TARGET, "build-new");
    const rollbackClient = new ServerClient({ mode: "live" });
    rollbackClient.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });
    rollbackClient.handleServerMessage({ ...initFrame([W]), buildId: "build-old" });
    expect(reloadMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBeNull();

    // Once the served HTML matches the server buildId, the loop guard clears.
    reloadMock.mockClear();
    sessionStorage.removeItem(AUTO_RELOAD);
    sessionStorage.setItem(AUTO_RELOAD_TARGET, "build-newer");
    setBuildMeta("build-newer");
    const freshClient = new ServerClient({ mode: "live" });
    freshClient.handleServerMessage({ ...initFrame([W]), buildId: "build-newer" });

    expect(reloadMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBeNull();
  });

  it("avoids an unguarded reload loop when sessionStorage throws on stale HTML", () => {
    setBuildMeta("build-old");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });
    try {
      const client = new ServerClient({ mode: "live" });
      client.handleServerMessage({ ...initFrame([W]), buildId: "build-new" });

      expect(reloadMock).not.toHaveBeenCalled();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("does not reload on first connect when HTML buildId matches or is absent, and still reloads on subsequent mismatch", () => {
    for (const initialMeta of ["build-1", null, ""]) {
      reloadMock.mockClear();
      sessionStorage.clear();
      setBuildMeta(initialMeta);

      const client = new ServerClient({ mode: "live" });
      client.handleServerMessage({ ...initFrame([W]), buildId: "build-1" });
      expect(reloadMock).not.toHaveBeenCalled();

      client.handleServerMessage({ ...initFrame([W]), buildId: "build-2" });
      expect(reloadMock).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
      expect(sessionStorage.getItem(AUTO_RELOAD_TARGET)).toBe("build-2");
    }
  });
});
