import * as http from "node:http";
import * as https from "node:https";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { BrowserConfig } from "../config/config";

// The local side has no credential. Never accept browser origins or arbitrary
// Host headers, and only send the configured bearer to the fixed upstream.
export async function startBrowserBridge(config: BrowserConfig) {
  const endpoint = new URL(config.ws_endpoint ?? "ws://127.0.0.1/cdp");
  const transport = endpoint.protocol === "wss:" ? https : http;
  const sockets = new Set<Duplex>();
  const server = http.createServer();
  const allowed = (req: http.IncomingMessage) =>
    req.method === "GET" &&
    req.headers.origin === undefined &&
    /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "");

  function request(path: string, headers: http.OutgoingHttpHeaders = {}) {
    if (config.token) headers.authorization = `Bearer ${config.token}`;
    const outgoing = transport.request({
      hostname: endpoint.hostname.replace(/^\[|\]$/g, ""),
      port: endpoint.port || undefined,
      socketPath: config.socket,
      path,
      headers,
      agent: false,
    });
    outgoing.setTimeout(30_000, () => outgoing.destroy());
    return outgoing;
  }

  server.on("request", (req, res) => {
    if (!allowed(req) || !/^\/json\/version\/?$/.test(req.url ?? "")) {
      res.writeHead(403).end();
      return;
    }
    const upstream = request("/json/version");
    res.on("close", () => upstream.destroy());
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
    });
    upstream.on("response", (reply) => {
      reply.resume();
      if (reply.statusCode !== 200) {
        res.writeHead(reply.statusCode ?? 502).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          Browser: "Chrome (YAAT bridge)",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `ws://127.0.0.1:${req.socket.localPort}/cdp`,
        }),
      );
    });
    upstream.end();
  });

  server.on("upgrade", (req, client, head) => {
    client.on("error", () => client.destroy());
    const key = req.headers["sec-websocket-key"];
    if (
      !allowed(req) ||
      req.url !== "/cdp" ||
      !key ||
      req.headers.upgrade?.toLowerCase() !== "websocket"
    ) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = request("/cdp", {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-key": key,
      "sec-websocket-version": "13",
    });
    const fail = () => client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    upstream.on("error", fail);
    upstream.on("response", (reply) => {
      reply.resume();
      fail();
    });
    client.on("close", () => upstream.destroy());
    upstream.on("upgrade", (reply, remote, data) => {
      const accept = reply.headers["sec-websocket-accept"];
      if (!accept || client.destroyed) {
        remote.destroy();
        client.destroy();
        return;
      }
      remote.setTimeout(0);
      remote.on("error", () => client.destroy());
      remote.on("close", () => client.destroy());
      client.on("close", () => remote.destroy());
      client.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (data.length) client.write(data);
      if (head.length) remote.write(head);
      client.pipe(remote).pipe(client);
    });
    upstream.end();
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(config.port, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
