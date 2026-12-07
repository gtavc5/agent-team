import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { PanelBridge, type PanelSessionRegistration } from "../../src/session/panel-bridge";
import { piReadyReport } from "./helpers/pi-wire-harness";

async function setup(options: Partial<PanelSessionRegistration> = {}) {
  const quotaReady = vi.fn(),
    bridge = new PanelBridge(quotaReady);
  onTestFinished(() => bridge.close());
  const { port } = await bridge.listen();
  const register = () =>
    bridge.registerSession({ sessionKey: "job", getToolset: () => null, ...options });
  const token = register();
  const open = () => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const next = async () => {
      const { value } = await lines.next();
      return value === undefined ? undefined : (JSON.parse(value) as Record<string, unknown>);
    };
    return { socket, next, send: (frame: object) => socket.write(JSON.stringify(frame) + "\n") };
  };
  const auth = { kind: "auth", key: "job", token };
  const connect = () => {
    const c = open();
    c.send(auth);
    return c;
  };
  return { bridge, quotaReady, register, open, auth, connect };
}
it("rejects invalid first frames, limits partial frames and expires silent unauthenticated sockets", async () => {
  const h = await setup();
  for (const raw of [
    JSON.stringify({ ...h.auth, key: "unknown" }),
    JSON.stringify({ ...h.auth, token: "e".repeat(64) }),
    '{"kind":"ready"}',
    "{invalid",
    "x".repeat(1024 * 1024 + 1),
  ]) {
    const c = h.open();
    c.socket.write(raw + (raw.startsWith("x") ? "" : "\n"));
    expect(await c.next()).toEqual({ kind: "auth_error", code: "unauthorized" });
    expect(await c.next()).toBeUndefined();
  }
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const accepted = once(h.bridge["server"], "connection"),
      c = h.open();
    await accepted;
    vi.advanceTimersByTime(5001);
    expect(await c.next()).toMatchObject({ kind: "auth_error" });
    expect(await c.next()).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
it("multiplexes concurrent calls, controls and live ACL updates; cancels work on request, replacement or revocation", async () => {
  const handler = vi.fn(async ({ text }: Record<string, unknown>, signal?: AbortSignal) => {
    if (text === "wait") await once(signal!, "abort");
    return String(text);
  });
  const set = {
    instructions: "Worker",
    tools: [
      {
        tier: "core" as const,
        access: "write" as const,
        name: "work",
        description: "Work",
        shape: { text: z.string() },
        handler,
      },
    ],
  };
  let enabled = true;
  const reconnect = vi.fn(() => Promise.resolve());
  const h = await setup({ getToolset: () => (enabled ? set : null), onReconnect: reconnect });
  const c = h.connect();
  expect(await c.next()).toMatchObject({ version: 0, tools: [{ name: "work" }] });
  expect(h.bridge["routes"].get("job")!.peer!.socket.timeout ?? 0).toBe(0);
  const report = piReadyReport("job");
  c.send({ kind: "ready", report });
  expect(await h.bridge.waitForReady("job", 1000)).toEqual(report);
  const call = (id: string, text: unknown) => ({
    kind: "call",
    id,
    name: "work",
    params: { text },
    callId: "pi-" + id,
  });
  c.send(call("slow", "wait"));
  c.send(call("fast", "done"));
  expect(await c.next()).toEqual({
    kind: "call_reply",
    id: "fast",
    result: { text: "done", isError: false },
  });
  const request = h.bridge.request("job", { kind: "subagents", method: "status" });
  const control = await c.next();
  expect(control).toMatchObject({ kind: "subagents", method: "status" });
  c.send({ kind: "reply", id: control!.id, result: "ok" });
  expect(await request).toBe("ok");
  c.send(call("invalid", 7));
  expect(await c.next()).toMatchObject({ id: "invalid", result: { isError: true } });
  enabled = false;
  c.send(call("stale", "denied"));
  expect(await c.next()).toMatchObject({
    id: "stale",
    error: expect.stringContaining("unavailable") as unknown,
  });
  h.bridge.notifyToolsetChanged("job");
  expect(await c.next()).toMatchObject({ version: 1, tools: [] });
  c.send({ kind: "cancel", id: "slow" });
  await vi.waitFor(() => expect(handler.mock.calls[0][1]?.aborted).toBe(true));
  const pending = expect(
    h.bridge.request("job", { kind: "quota", provider: "p", force: false }),
  ).rejects.toThrow();
  await c.next();
  const fresh = h.connect();
  expect(await fresh.next()).toMatchObject({ version: 1, tools: [] });
  await pending;
  expect(await c.next()).toBeUndefined();
  expect(reconnect).toHaveBeenCalledOnce();
  enabled = true;
  fresh.send(call("revoked", "wait"));
  await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(3));
  h.bridge.unregisterSession("job");
  expect(handler.mock.calls[2][1]?.aborted).toBe(true);
  expect(await fresh.next()).toMatchObject({ kind: "auth_error" });
  expect(await fresh.next()).toBeUndefined();
  expect(h.register()).not.toBe(h.auth.token);
  expect(await h.connect().next()).toMatchObject({ kind: "auth_error" });
});
it("routes Pi quota only and acknowledges steer after processing an open boundary", async () => {
  const onOp = vi.fn();
  const h = await setup({ onOp });
  const c = h.connect();
  await c.next();
  c.send({ kind: "ready", report: { ...piReadyReport("job"), quotaProviders: ["p"] } });
  await h.bridge.waitForReady("job", 1000);
  expect(h.quotaReady).toHaveBeenCalledWith(["p"]);
  const read = h.bridge.quotaReader()!.read("p", { force: true });
  const op = await c.next();
  expect(op).toMatchObject({ kind: "quota", provider: "p", force: true });
  const snapshot = {
    provider: "p",
    availability: "unavailable",
    observedAt: Date.now(),
    groups: [],
  };
  c.send({ kind: "reply", id: op!.id, result: snapshot });
  expect(await read).toEqual(snapshot);
  c.send({ kind: "quota", snapshot: { ...snapshot, provider: "native-codex" } });
  c.send({ kind: "steer", id: "expired", until: Date.now() - 1 });
  expect(await c.next()).toMatchObject({ kind: "call_reply", id: "expired" });
  expect(onOp).not.toHaveBeenCalled();
  c.send({ kind: "steer", id: "open", until: Date.now() + 5000 });
  expect(await c.next()).toMatchObject({ kind: "call_reply", id: "open" });
  expect(onOp).toHaveBeenCalledWith({ kind: "steer", open: expect.any(Function) as unknown });
});
