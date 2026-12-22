import { once } from "node:events";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { TLSSocket } from "node:tls";
import { afterEach, expect, it } from "vitest";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { UpstreamPool } from "../../src/acp-proxy/pool";

import { credentials, frame, rawH2Server } from "./helpers/raw-h2";
const empty = Buffer.alloc(0);
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.reverse().splice(0)) await close();
});

async function listen(server: net.Server, protocol = "https") {
  const port = await listenOnLoopback(server);
  cleanup.push(() => closeLoopback(server));
  return `${protocol}://127.0.0.1:${port}`;
}

function makePool(upstreamUrl: string, pingIntervalMs = 1000, pingTimeoutMs = 1000) {
  const pool = new UpstreamPool({
    upstreamUrl,
    ca: credentials.cert,
    pingIntervalMs,
    pingTimeoutMs,
  });
  cleanup.push(() => pool.close());
  return pool;
}

function get(pool: UpstreamPool, path = "/", signal = new AbortController().signal) {
  return pool.request("GET", path, {}, empty, signal);
}

async function expectAbortedBody(stream: NodeJS.ReadableStream, controller: AbortController) {
  const consuming = text(stream);
  controller.abort();
  await expect(consuming).rejects.toMatchObject({ code: "ABORT_ERR" });
}

it("pools concurrent HTTP/2 streams and waits for response headers, not the response body", async () => {
  const server = http2.createSecureServer({
    ...credentials,
    settings: { maxConcurrentStreams: 2 },
  });
  let sessions = 0;
  const streams: http2.ServerHttp2Stream[] = [];
  server.on("session", () => sessions++);
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    stream.on("error", () => {});
    streams.push(stream);
    stream.respond({ ":status": 201, "x-origin": "loopback" });
  });
  const pool = makePool(await listen(server));
  const results = await Promise.all([get(pool, "/first"), get(pool, "/second")]);
  expect(sessions).toBe(1);
  expect(results.map(({ connReused }) => connReused)).toEqual([false, true]);
  expect(results[0]).toMatchObject({
    status: 201,
    headers: { "x-origin": "loopback" },
    httpProto: "h2",
  });
  const third = await get(pool, "/third");
  expect(sessions).toBe(2);
  for (const stream of streams) stream.end("done");
  expect(await Promise.all([...results, third].map(({ stream }) => text(stream)))).toEqual([
    "done",
    "done",
    "done",
  ]);
});

it("evicts an active HTTP/2 session on PING timeout and negotiates a healthy replacement", async () => {
  let silent: TLSSocket | undefined;
  const front = rawH2Server((socket, type, id) => {
    silent ??= socket;
    if (socket === silent || type !== 1) return;
    socket.write(frame(1, 4, id, Buffer.from([0x88])));
    socket.write(frame(0, 1, id, Buffer.from("healthy")));
  });
  const pool = makePool(await listen(front), 30, 200);
  await expect(get(pool)).rejects.toMatchObject({ code: "ping_timeout" });
  expect(pool.activeH2Sessions).toBe(0);
  const result = await get(pool);
  expect(await text(result.stream)).toBe("healthy");
});

it("falls back to a keep-alive HTTPS connection after TLS ALPN selects HTTP/1.1", async () => {
  const server = https.createServer({ ...credentials, ALPNProtocols: ["http/1.1"] }, (req, res) => {
    res.setHeader("connection", "keep-alive, x-local-response");
    res.setHeader("x-local-response", "hidden");
    res.setHeader("x-origin", "loopback");
    void text(req).then(
      (body) => res.end(JSON.stringify({ headers: req.headers, body })),
      () => res.destroy(),
    );
  });
  const url = await listen(server);
  const pool = makePool(url);
  const result = await pool.request(
    "POST",
    "/echo",
    {
      Host: "not-the-upstream.invalid",
      Connection: "keep-alive, X-Local-Request",
      "x-local-request": "hidden",
      "x-forwarded": "retained",
      "transfer-encoding": "chunked",
      ":path": "/wrong",
    },
    Readable.from(["stream", "ed"]),
    new AbortController().signal,
  );
  expect(result).toMatchObject({ status: 200, httpProto: "http/1.1", connReused: false });
  expect(result.headers).toMatchObject({ "x-origin": "loopback" });
  expect(result.headers).not.toHaveProperty("connection");
  expect(result.headers).not.toHaveProperty("x-local-response");
  const received = JSON.parse(await text(result.stream)) as {
    body: string;
    headers: import("node:http").IncomingHttpHeaders;
  };
  expect(received.body).toBe("streamed");
  expect(received.headers).toMatchObject({ host: new URL(url).host, "x-forwarded": "retained" });
  expect(received.headers).not.toHaveProperty("x-local-request");
  const next = await get(pool);
  expect(next.connReused).toBe(true);
  await text(next.stream);
});

it("uses the configured HTTP/2 authority and streams a GET upload", async () => {
  const server = http2.createSecureServer(credentials, (request, response) => {
    void text(request).then(
      (body) => response.end(`${request.headers[":authority"] ?? ""}:${request.url}:${body}`),
      () => response.destroy(),
    );
  });
  const url = await listen(server);
  const result = await makePool(url).request(
    "GET",
    "/stream?q=1",
    {
      host: "discarded.invalid",
      ":authority": "discarded.invalid",
    },
    Readable.from(["one", "two"]),
    new AbortController().signal,
  );
  expect(await text(result.stream)).toBe(`${new URL(url).host}:/stream?q=1:onetwo`);
});

it("cancels a plaintext response after returning its headers", async () => {
  const server = http.createServer((_req, res) => res.writeHead(200).flushHeaders());
  const pool = makePool(await listen(server, "http"));
  const controller = new AbortController();
  const response = await get(pool, "/", controller.signal);
  expect(response).toMatchObject({ httpProto: "http/1.1", tlsHandshakeMs: null });
  await expectAbortedBody(response.stream, controller);
});

it("closes an outstanding TLS handshake and rejects new work after pool shutdown", async () => {
  const server = net.createServer((socket) => socket.resume());
  const pool = makePool(await listen(server));
  const connected = once(server, "connection");
  const closedError = { code: "ERR_UPSTREAM_POOL_CLOSED" };
  const rejected = expect(get(pool)).rejects.toMatchObject(closedError);
  const [socket] = (await connected) as [net.Socket];
  const closed = once(socket, "close");
  pool.close();
  await rejected;
  await closed;
  await expect(get(pool)).rejects.toMatchObject(closedError);
});

it("sends an HTTP/2 CANCEL on abort after headers", async () => {
  let lastStream: http2.ServerHttp2Stream;
  const server = http2.createSecureServer(credentials);
  server.on("stream", (stream: http2.ServerHttp2Stream) => {
    lastStream = stream;
    stream.on("error", () => {});
    stream.respond({ ":status": 200 });
  });
  const pool = makePool(await listen(server));
  const controller = new AbortController();
  const aborted = await get(pool, "/", controller.signal);
  const serverClose = once(lastStream!, "close");
  await expectAbortedBody(aborted.stream, controller);
  await serverClose;
  expect(lastStream!.rstCode).toBe(http2.constants.NGHTTP2_CANCEL);
});

it("reports a peer HTTP/2 CANCEL reset after headers instead of a successful EOF", async () => {
  let reset!: () => void;
  const server = rawH2Server((socket, type, streamId) => {
    if (type !== 1) return;
    // HEADERS + END_HEADERS; static HPACK index 8 is :status 200.
    socket.write(frame(1, 4, streamId, Buffer.from([0x88])));
    reset = () => socket.write(frame(3, 0, streamId, Buffer.from([0, 0, 0, 8])));
  });
  const pool = makePool(await listen(server));
  const response = await get(pool);
  reset();
  await expect(text(response.stream)).rejects.toMatchObject({ code: "ERR_HTTP2_STREAM_ERROR" });
});

it("classifies HTTP/2 GOAWAY for a request the upstream did not accept", async () => {
  const server = rawH2Server((socket, type) => {
    if (type === 1) socket.write(frame(7, 0, 0, Buffer.alloc(8))); // Last stream ID 0, NO_ERROR.
  });
  const pool = makePool(await listen(server));
  await expect(get(pool)).rejects.toMatchObject({ code: "h2_refused" });
});
