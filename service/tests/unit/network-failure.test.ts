import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyNetworkFailure,
  isTransientTransportFailure,
  classifyProbeDelivery,
  type ProbeDelivery,
  type ProbeDeliveryEvidence,
} from "../../src/session/network-failure";
import type { TurnError } from "../../src/session/codex-rpc";
import { piFrames } from "../snap/pi-wire";

describe("classifyNetworkFailure", () => {
  it("does not classify Pi's recorded HTTP 503 terminal error as confirmed transport", () => {
    const end = piFrames("messages/retry-failed").find(
      (frame) => frame.type === "auto_retry_end" && frame.success === false,
    );
    expect(end?.finalError).toBe("503 final failure");
    expect(classifyNetworkFailure({ backend: "pi", errorMessage: String(end?.finalError) })).toBe(
      "not-transient",
    );
  });

  it.each([
    "read ECONNRESET",
    "read ECONNABORTED",
    "Connection aborted.",
    "ConnectionAbortedError(10053, 'connection stopped')",
    "Antigravity ACP error -32603: Internal error: ('Connection aborted.', ConnectionAbortedError(10053, '你的主机中的软件中止了一个已建立的连接。'))",
    "OAuth token refresh failed: request to https://auth.example.test/token failed, reason: getaddrinfo ENOTFOUND auth.example.test",
    "OAuth authentication failed: Post /token: net/http: TLS handshake timeout",
    "Request failed: cause: socket hang up",
    "Request failed: Client network socket disconnected before secure TLS connection was established",
    "upstream error: response stream disconnected before completion",
    'TypeError: fetch failed {"cause":{"code":"UND_ERR_SOCKET"}}',
    "[Codex error] failed to send /token (EAI_AGAIN)",
    'Post "https://oauth2.googleapis.com/token": context deadline exceeded',
  ])("accepts explicit wrapped transport evidence: %s", (errorMessage) => {
    expect(isTransientTransportFailure(errorMessage)).toBe(true);
    expect(classifyNetworkFailure({ backend: "pi", errorMessage })).toBe("transient");
    expect(classifyNetworkFailure({ backend: "codex", errorMessage })).toBe("transient");
  });

  it.each([
    "dial tcp 127.0.0.1:54667: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.",
    "dial tcp 127.0.0.1:8080: connectex: No connection could be made because the target machine actively refused it.",
    "read tcp 127.0.0.1:54667->127.0.0.1:49152: wsarecv: An existing connection was forcibly closed by the remote host.",
    "write tcp 127.0.0.1:54667->127.0.0.1:49152: wsasend: An established connection was aborted.",
    "dial tcp 10.0.0.1:443: i/o timeout",
    "dial tcp 10.0.0.1:443: connect: connection refused",
    "dial tcp 10.0.0.1:443: connect: connection reset by peer",
    "dial tcp 10.0.0.1:443: connect: connection timed out",
  ])("accepts Go/Windows Winsock transport evidence: %s", (errorMessage) => {
    expect(isTransientTransportFailure(errorMessage)).toBe(true);
    expect(classifyNetworkFailure({ backend: "pi", errorMessage })).toBe("transient");
  });

  it.each([
    "dial tcp 127.0.0.1:54667: connectex: A connection attempt failed because the connected party did not properly respond after a period of time: 429 Too Many Requests",
    "wsarecv: An existing connection was forcibly closed by the remote host: insufficient_quota",
    "dial tcp 10.0.0.1:443: i/o timeout: 401 Unauthorized",
    "connectex: No connection could be made because the target machine actively refused it: billing account disabled",
  ])("fails closed for Winsock evidence combined with auth or quota: %s", (errorMessage) => {
    expect(isTransientTransportFailure(errorMessage)).toBe(false);
    expect(classifyNetworkFailure({ backend: "pi", errorMessage })).toBe("not-transient");
  });

  it.each([
    undefined,
    "fetch failed",
    "HTTP/2 502 Bad Gateway",
    "503 Service Unavailable",
    "HTTP 504 Gateway Timeout",
    "OAuth /token failed",
    "TLS handshake failed: certificate verification failed",
    "OAuth /token: 403: stream disconnected",
    "OAuth /token: invalid_credentials: socket hang up",
    "OAuth /token: invalid_grant: socket hang up",
    "5040 is not a status code",
    "The user's example included ECONNRESET",
    "The user mentioned ECONNABORTED and ConnectionAbortedError",
    "The user mentioned that the connection aborted",
    "HTTP 403 Forbidden: connection aborted",
    "read ECONNABORTED: certificate verification failed",
    "429 Too Many Requests",
    "HTTP 401 Unauthorized",
    "503 provider error: invalid API key",
    "502 insufficient_quota",
    "read ECONNRESET: 402 Payment Required",
  ])("fails closed for unconfirmed Pi transport evidence: %s", (errorMessage) => {
    expect(classifyNetworkFailure({ backend: "pi", errorMessage })).toBe("not-transient");
  });

  it("requires a confirmed proxy class and matching status", () => {
    const operation = "streamGenerateContent";
    const classify = (errorClass: string, status: 502 | 503, errorMessage?: string) => {
      const failure = {
        kind: "proxy_error",
        operation,
        model: "m",
        attempts: 2,
        errorClass,
      } as const;
      const proxyFailure =
        status === 503 ? { ...failure, status, retryAfterMs: 1 } : { ...failure, status };
      return classifyNetworkFailure({ backend: "pi", errorMessage, proxyFailure });
    };
    for (const kind of [
      "pre_header_eof",
      "ping_timeout",
      "connect_error",
      "h2_goaway",
      "h2_error",
      "tls_eof",
    ]) {
      expect(classify(kind, 502), kind).toBe("transient");
      expect(classify(kind, 503), kind).toBe("not-transient");
    }
    for (const kind of ["upstream_error", "proxy_error"])
      expect(classify(kind, 502)).toBe("not-transient");
    expect(classify("circuit_breaker", 503)).toBe("transient");
    expect(classify("circuit_breaker", 502)).toBe("not-transient");
    expect(classify("circuit_breaker", 503, "Retry cancelled")).toBe("not-transient");
  });

  it.each(["usage-limit", "interrupt", "bad-model"])(
    "does not retry Codex's recorded terminal error from %s",
    (fixture) => {
      type Frame = { method?: string; params?: { turn?: { status: string; error?: TurnError } } };
      const failed = readFileSync(join(__dirname, "../snap/codex", `${fixture}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { frame?: Frame }).frame)
        .find(
          (frame) => frame?.method === "turn/completed" && frame.params?.turn?.status === "failed",
        );
      const info = failed?.params?.turn?.error?.codexErrorInfo;
      expect(info).toBeTruthy();
      expect(classifyNetworkFailure({ backend: "codex", codexErrorInfo: info })).toBe(
        "not-transient",
      );
    },
  );

  it.each([
    { httpConnectionFailed: { httpStatusCode: null } },
    { responseStreamConnectionFailed: { httpStatusCode: 502 } },
    { responseStreamDisconnected: { httpStatusCode: null } },
    { responseStreamDisconnected: { httpStatusCode: 200 } },
  ])("accepts structured Codex transport evidence: %j", (codexErrorInfo) => {
    expect(classifyNetworkFailure({ backend: "codex", codexErrorInfo })).toBe("transient");
  });

  it.each([
    undefined,
    "unauthorized",
    "serverOverloaded",
    "gatewaySpendLimitExceeded",
    "sessionBudgetExceeded",
    "apiKeySpendLimitExceeded",
    "projectSpendLimitExceeded",
    "organizationSpendLimitExceeded",
    "httpConnectionFailed",
    { httpConnectionFailed: { httpStatusCode: 401 } },
    { responseStreamDisconnected: { httpStatusCode: 429 } },
    { responseStreamDisconnected: {} },
    { responseStreamDisconnected: { httpStatusCode: "503" } },
    { responseTooManyFailedAttempts: { httpStatusCode: null } },
    { responseTooManyFailedAttempts: { httpStatusCode: 504 } },
    { futureError: { httpStatusCode: 503 } },
    { httpConnectionFailed: { httpStatusCode: null }, unauthorized: {} },
  ])("fails closed for unconfirmed Codex transport evidence: %j", (codexErrorInfo) => {
    expect(classifyNetworkFailure({ backend: "codex", codexErrorInfo })).toBe("not-transient");
  });

  it("does not fall back to text when Codex supplied unknown or denial evidence", () => {
    for (const codexErrorInfo of [
      "other",
      "unauthorized",
      "rateLimitExceeded",
      "gatewaySpendLimitExceeded",
    ]) {
      expect(
        classifyNetworkFailure({
          backend: "codex",
          codexErrorInfo,
          errorMessage: "socket hang up",
        }),
      ).toBe("not-transient");
    }
    expect(
      classifyNetworkFailure({
        backend: "codex",
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
        errorMessage: "403 Forbidden: stream disconnected",
      }),
    ).toBe("not-transient");
  });
});

it.each<[ProbeDelivery, ProbeDeliveryEvidence]>([
  ["delivered", { result: { found: true, anchorMissing: false }, writeClaimed: true }],
  ["definitively-undelivered", { writeClaimed: false }],
  ["definitively-undelivered", { writeClaimed: true, receipt: { disposition: "rejected" } }],
  ["ambiguous", {}],
  ["ambiguous", { writeClaimed: true }],
  ["ambiguous", { result: { found: false, anchorMissing: false } }],
  ["ambiguous", { result: { found: false, anchorMissing: true } }],
  ["ambiguous", { result: { found: true, anchorMissing: true } }],
  ["ambiguous", { receipt: { disposition: "started" } }],
  ["ambiguous", { receipt: { disposition: "handled" }, writeClaimed: false }],
])("classifyProbeDelivery requires positive proof (%s): %j", (expected, evidence) => {
  expect(classifyProbeDelivery(evidence)).toBe(expected);
});
