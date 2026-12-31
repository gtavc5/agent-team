import http from "node:http";
import type { Server as TlsServer } from "node:tls";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { startCcpaProxy, type CcpaProxyOptions } from "../../../src/acp-proxy/proxy";
import { testDirectory } from "./temp-directory";
import { closeLoopback, listenOnLoopback } from "./http-test-scenarios";

export async function proxyFixture(
  handler:
    TlsServer | ((req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>),
  opts: Partial<Omit<CcpaProxyOptions, "baseDir">> = {},
) {
  const baseDir = testDirectory("ccpa-proxy-");
  const origin =
    typeof handler === "function"
      ? http.createServer((req, res) => {
          void Promise.resolve(handler(req, res)).catch(() => res.destroy());
        })
      : handler;
  const port = await listenOnLoopback(origin);
  onTestFinished(() => closeLoopback(origin));
  const upstreamUrl = `${typeof handler === "function" ? "http" : "https"}://127.0.0.1:${port}`;
  const proxy = await startCcpaProxy({
    baseDir,
    upstreamUrl,
    retryBackoffMs: [1, 5],
    ...opts,
  });
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= proxy.close());
  onTestFinished(close);
  const post = (body = JSON.stringify({ model: "carbon-high", prompt: "secret-prompt" })) =>
    fetch(proxy.url + "/v1internal:generateContent?token=secret-query", {
      method: "POST",
      headers: { authorization: "Bearer secret-auth", cookie: "secret-cookie" },
      body,
    });
  return { baseDir, proxy, post, close, log: join(baseDir, "logs/ccpa-proxy-metrics.jsonl") };
}

export function postOp(
  url: string,
  op: string,
  data: object = { model: "sample" },
  signal?: AbortSignal,
) {
  const body = JSON.stringify(data);
  return fetch(`${url}/v1internal:${op}`, { method: "POST", body, signal });
}

export async function expectPaused(res: Response, retryAfterMs: number, attempts: number) {
  expect(res.status).toBe(503);
  expect(res.headers.get("retry-after")).toBe(String(Math.ceil(retryAfterMs / 1000)));
  expect(await res.json()).toMatchObject({ error: "circuit_breaker", retryAfterMs, attempts });
}
