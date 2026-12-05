import { afterEach, describe, expect, it, vi } from "vitest";
import { probeCodexAuth } from "../../src/session/codex";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import { appServerConnection } from "../snap/app-server-connection";
import { codexFields } from "./fixtures/codex-wire";

function fakeTransport(
  onWrite: (
    msg: RpcMessage,
    emit: (reply: RpcMessage) => void,
    close: (reason: string) => void,
  ) => void,
) {
  const sent: RpcMessage[] = [];
  let closed = 0;
  const transport = (): Transport => {
    const peer = appServerConnection((msg) => {
      sent.push(msg);
      onWrite(msg, peer.deliver, peer.exit);
    });
    return {
      ...peer.transport,
      close: () => {
        closed++;
        peer.transport.close();
      },
    };
  };
  return { sent, closed: () => closed, transport };
}

function probeWithTransport(transport: () => Transport, options: { timeoutMs?: number } = {}) {
  return probeCodexAuth({}, { codexBinary: () => "/usr/local/bin/codex", transport, ...options });
}

function accountRead(result: { account: unknown; requiresOpenaiAuth: boolean }) {
  return fakeTransport((msg, emit) => {
    if (msg.method === "initialize") emit({ id: msg.id, result: codexFields("initialize") });
    if (msg.method === "account/read") emit({ id: msg.id, result });
  });
}

describe("probeCodexAuth", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [
      "ChatGPT",
      {
        account: { type: "chatgpt", email: "user@example.com", planType: "plus" },
        requiresOpenaiAuth: true,
      },
      { authenticated: true, status: "authenticated", accountType: "chatgpt" },
    ],
    [
      "API key",
      { account: { type: "apiKey" }, requiresOpenaiAuth: true },
      { authenticated: true, status: "authenticated", accountType: "apiKey" },
    ],
    [
      "no auth required",
      { account: null, requiresOpenaiAuth: false },
      { authenticated: true, status: "authenticated", accountType: null },
    ],
    [
      "unauthenticated",
      { account: null, requiresOpenaiAuth: true },
      { authenticated: false, status: "unauthenticated", accountType: null },
    ],
  ])(
    "reports %s accounts via account/read without consuming quota",
    async (_label, payload, expected) => {
      const fake = accountRead(payload);
      expect(await probeWithTransport(fake.transport)).toMatchObject({
        cliAvailable: true,
        ...expected,
      });
      expect(fake.sent.map((m) => m.method)).toEqual(["initialize", "initialized", "account/read"]);
      expect(fake.sent.find((m) => m.method === "account/read")?.params).toEqual({
        refreshToken: false,
      });
      expect(fake.closed()).toBe(1);
    },
  );

  it("reports unavailable when the codex binary is missing without spawning", async () => {
    const transport = vi.fn();
    const result = await probeCodexAuth(
      {},
      {
        codexBinary: () => {
          throw new Error("Codex CLI not found");
        },
        transport,
      },
    );

    expect(result).toMatchObject({
      cliAvailable: false,
      authenticated: false,
      status: "unavailable",
      accountType: null,
      error: "Codex CLI not found",
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("handles RPC errors and premature closes cleanly as error status", async () => {
    const rpcErr = fakeTransport((msg, emit) => {
      if (msg.method === "initialize") emit({ id: msg.id, result: codexFields("initialize") });
      if (msg.method === "account/read") {
        emit({ id: msg.id, error: { code: -32000, message: "account store unreadable" } });
      }
    });

    const resErr = await probeWithTransport(rpcErr.transport);
    expect(resErr).toMatchObject({
      cliAvailable: true,
      authenticated: false,
      status: "error",
    });
    expect(resErr.error).toContain("account store unreadable");
    expect(rpcErr.closed()).toBe(1);

    const crashed = fakeTransport((msg, _emit, triggerClose) => {
      if (msg.method === "initialize") queueMicrotask(() => triggerClose("EOF"));
    });
    const resCrash = await probeWithTransport(crashed.transport);
    expect(resCrash).toMatchObject({
      cliAvailable: true,
      authenticated: false,
      status: "error",
    });
    expect(crashed.closed()).toBe(1);
  });

  it("times out cleanly without hanging startup or leaking transports", async () => {
    vi.useFakeTimers();
    const hanging = fakeTransport(() => {
      // Never replies to initialize / account/read.
    });

    const promise = probeWithTransport(hanging.transport, { timeoutMs: 250 });
    await vi.advanceTimersByTimeAsync(250);
    const result = await promise;

    expect(result).toMatchObject({
      cliAvailable: true,
      authenticated: false,
      status: "error",
      error: "Codex account probe timed out",
    });
    expect(hanging.closed()).toBe(1);
  });
});
