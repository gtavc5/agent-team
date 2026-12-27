import { randomBytes } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIPv6, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import { json, readJson } from "./http/response";

interface PreviewOptions {
  host: string;
  port: number;
  previewOrigin?: string;
  internalPort: (port: number) => boolean;
}

interface Target {
  url: URL;
  hostname: string;
  addresses: LookupAddress[];
  port: number;
  preview: URL;
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8);
loopback.addAddress("::1", "ipv6");
const privateNetworks = new BlockList();
privateNetworks.addSubnet("10.0.0.0", 8);
privateNetworks.addSubnet("172.16.0.0", 12);
privateNetworks.addSubnet("192.168.0.0", 16);
privateNetworks.addSubnet("100.64.0.0", 10);
privateNetworks.addSubnet("fc00::", 7, "ipv6");

function contains(list: BlockList, address: string): boolean {
  return list.check(address, isIPv6(address) ? "ipv6" : "ipv4");
}

function onHost(address: string): boolean {
  if (contains(loopback, address)) return true;
  const local = new BlockList();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? [])
      local.addAddress(entry.address, entry.family === "IPv6" ? "ipv6" : "ipv4");
  }
  return contains(local, address);
}

const reserved = /^(?:agent_team_session|__yaat_preview)\s*=/i;
const hopHeaders = new Set([
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "origin",
  "referer",
  "authorization",
  "www-authenticate",
  "authentication-info",
  "forwarded",
  "x-real-ip",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-authorization",
  "x-original-url",
  "x-rewrite-url",
  "cookie",
  "cookie2",
  "set-cookie",
  "set-cookie2",
  "clear-site-data",
  "strict-transport-security",
  "alt-svc",
  "service-worker-allowed",
  "location",
  "refresh",
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
]);

function safeHeaders(input: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers = Object.create(null) as http.OutgoingHttpHeaders;
  const connection = input.connection?.toLowerCase().split(/\s*,\s*/);
  for (const [name, value] of Object.entries(input)) {
    if (
      hopHeaders.has(name) ||
      connection?.includes(name) ||
      /^(proxy-|x-forwarded-|access-control-|x-auth-request-)/.test(name)
    )
      continue;
    headers[name] = value;
  }
  return headers;
}

function appCookies(response: http.IncomingMessage): string[] {
  return (response.headers["set-cookie"] ?? []).filter(
    (cookie) =>
      /^[!#$%&'*+.^_`|~0-9A-Za-z-]+=/.test(cookie) &&
      !reserved.test(cookie) &&
      !/;\s*domain\s*=/i.test(cookie),
  );
}

function pathOf(url: URL): string {
  return url.pathname + url.search + url.hash;
}

function token(): string {
  return randomBytes(32).toString("base64url");
}

export class PreviewServer {
  private readonly server = http.createServer((req, res) => this.handle(req, res));
  private readonly grants = new Map<string, Target>();
  private readonly sessions = new Map<
    string,
    Target & { clients: Set<Duplex | http.ServerResponse>; timer: NodeJS.Timeout }
  >();
  private readonly connections = new Set<Duplex>();
  private starting?: Promise<number>;
  private closed = false;

  constructor(private readonly options: PreviewOptions) {
    this.server.on("connection", (socket) => {
      this.connections.add(socket);
      socket.once("close", () => this.connections.delete(socket));
    });
    this.server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      this.handle(req, socket, head);
    });
  }

  private listen(): Promise<number> {
    return (this.starting ??= new Promise<number>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port, this.options.host, () => {
        this.server.off("error", reject);
        resolve((this.server.address() as AddressInfo).port);
      });
    }).catch((error) => {
      this.starting = undefined;
      throw error;
    }));
  }

  private revoke(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;
    clearTimeout(session.timer);
    this.sessions.delete(key);
    for (const client of session.clients) client.destroy();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const key of this.sessions.keys()) this.revoke(key);
    this.grants.clear();
    await this.starting?.catch(() => undefined);
    for (const socket of this.connections) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private blocked(port: number, addresses: LookupAddress[]): boolean {
    const listener = this.server.address() as AddressInfo | null;
    return (
      (port === listener?.port || this.options.internalPort(port)) &&
      addresses.some(({ address }) => onHost(address))
    );
  }

  async open(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJson(req, res, 8192);
    if (!body) return;
    const raw = (body.value as { url?: unknown } | null)?.url;
    const url = typeof raw === "string" ? URL.parse(raw) : null;
    if (
      !url ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port === "0" ||
      url.pathname.startsWith("//")
    ) {
      return json(res, 400, { error: "Expected a local HTTP or HTTPS URL without credentials" });
    }
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await lookup(hostname, { all: true }).catch(() => []);
    if (
      !addresses.length ||
      addresses.some(
        ({ address }) => !contains(loopback, address) && !contains(privateNetworks, address),
      )
    ) {
      return json(res, 403, { error: "Preview requires a loopback, LAN or Tailscale address" });
    }
    if (this.closed) return json(res, 503, { error: "Preview unavailable" });
    const listenerPort = await this.listen().catch(() => null);
    if (this.closed || !listenerPort)
      return json(res, 503, { error: "Cannot start preview listener" });
    if (this.blocked(port, addresses))
      return json(res, 403, { error: "Cannot preview an internal service" });
    const scheme = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const main = URL.parse(req.headers.origin ?? `${scheme}://${req.headers.host}`);
    const preview = URL.parse(
      this.options.previewOrigin ?? `http://${main?.hostname}:${listenerPort}`,
    );
    if (
      !main ||
      !preview ||
      !["http:", "https:"].includes(preview.protocol) ||
      preview.href !== `${preview.origin}/` ||
      preview.origin === main.origin
    ) {
      return json(res, 400, {
        error: "Configure a separate preview_origin",
      });
    }
    if (
      url.origin === main.origin ||
      url.origin === preview.origin ||
      (addresses.some(({ address }) => onHost(address)) &&
        [main, preview].some(
          (origin) => Number(origin.port || (origin.protocol === "https:" ? 443 : 80)) === port,
        ))
    ) {
      return json(res, 403, { error: "Cannot preview an internal service" });
    }
    const grant = token();
    this.grants.set(grant, { url, hostname, addresses, port, preview });
    setTimeout(() => this.grants.delete(grant), 30_000).unref();
    json(res, 200, { url: `${preview.origin}/__yaat_open?grant=${grant}` });
  }

  private handle(
    req: http.IncomingMessage,
    client: http.ServerResponse | Duplex,
    head?: Buffer,
  ): void {
    const res = client instanceof http.ServerResponse ? client : undefined;
    const deny = () => {
      if (res) json(res, 403, { error: "Preview denied or expired" });
      else client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    };
    const path = req.url ?? "/";
    if (!/^\/(?![\\/])/.test(path) || req.headers["service-worker"] !== undefined || this.closed)
      return deny();
    const cookies = req.headers.cookie?.split(";").map((s) => s.trim()) ?? [];
    const key =
      cookies.find((s) => s.startsWith("__yaat_preview="))?.slice("__yaat_preview=".length) ?? "";
    const session = this.sessions.get(key);
    if (path.split("?", 1)[0] === "/__yaat_open") {
      const grant = new URL(path, "http://localhost").searchParams.get("grant") ?? "";
      const target = this.grants.get(grant);
      if (!res || req.method !== "GET" || !target || target.preview.host !== req.headers.host)
        return deny();
      this.grants.delete(grant);
      // A second view of the same service must not drop the first view's HMR socket.
      const same =
        session?.url.origin === target.url.origin &&
        session.preview.origin === target.preview.origin;
      if (!same) this.revoke(key);
      const id = same ? key : token();
      if (same) clearTimeout(session.timer);
      this.sessions.set(id, {
        ...target,
        clients: same ? session.clients : new Set(),
        timer: setTimeout(() => this.revoke(id), 12 * 3600_000).unref(),
      });
      const secure = target.preview.protocol === "https:" ? "; Secure" : "";
      res
        .writeHead(302, {
          "set-cookie": `__yaat_preview=${id}; Path=/; HttpOnly; SameSite=Lax${secure}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          location: pathOf(target.url),
        })
        .end();
      return;
    }
    if (
      !session ||
      session.preview.host !== req.headers.host ||
      this.blocked(session.port, session.addresses) ||
      (req.headers.origin && req.headers.origin !== session.preview.origin)
    )
      return deny();
    if (!res && (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket"))
      return deny();
    const { url, addresses, hostname, port } = session;
    const headers = safeHeaders(req.headers);
    headers.host = url.host;
    if (req.headers.origin || !res) headers.origin = url.origin;
    const cookie = cookies.filter((s) => !reserved.test(s)).join("; ");
    if (cookie) headers.cookie = cookie;
    if (!res) {
      headers.connection = "Upgrade";
      headers.upgrade = "websocket";
    }
    // Never resolve again, reuse another lease's connection, or follow a redirect.
    const transport = url.protocol === "https:" ? https : http;
    const upstream = transport.request({
      hostname,
      port,
      // Vite commonly binds only ::1, other dev servers only 127.0.0.1.
      // Let Node race families, but only within the already validated answer set.
      lookup: (_host, options, done) => {
        if (options.all) done(null, addresses);
        else done(null, addresses[0].address, addresses[0].family);
      },
      agent: false,
      method: req.method,
      path,
      headers,
    });
    session.clients.add(client);
    client.once("close", () => {
      session.clients.delete(client);
      upstream.destroy();
    });
    upstream.on("error", () => {
      if (res && !res.headersSent) json(res, 502, { error: "Preview target unavailable" });
      else client.destroy();
    });
    upstream.on("response", (reply) => {
      if (!res || !reply.statusCode || reply.statusCode < 200) {
        reply.destroy();
        client.destroy();
        return;
      }
      const output = safeHeaders(reply.headers);
      output["cache-control"] = "no-store";
      output["set-cookie"] = appCookies(reply);
      const location =
        reply.headers.location && URL.parse(reply.headers.location, new URL(path, url));
      if (location && location.origin === url.origin && !location.pathname.startsWith("//"))
        output.location = pathOf(location);
      reply.on("error", () => res.destroy());
      res.writeHead(reply.statusCode, output);
      reply.pipe(res);
    });
    if (client instanceof http.ServerResponse) {
      req.pipe(upstream);
      return;
    }
    forwardUpgrade(upstream, client, head);
    upstream.end();
  }
}

function forwardUpgrade(upstream: http.ClientRequest, client: Duplex, head?: Buffer): void {
  upstream.on("upgrade", (reply, remote, extra) => {
    if (
      client.destroyed ||
      reply.statusCode !== 101 ||
      reply.headers.upgrade?.toLowerCase() !== "websocket"
    ) {
      remote.destroy();
      client.destroy();
      return;
    }
    remote.on("error", () => client.destroy());
    remote.once("close", () => client.destroy());
    client.once("close", () => remote.destroy());
    const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
    for (const name of [
      "sec-websocket-accept",
      "sec-websocket-protocol",
      "sec-websocket-extensions",
    ]) {
      const value = reply.headers[name];
      if (typeof value === "string") lines.push(`${name}: ${value}`);
    }
    for (const cookie of appCookies(reply)) lines.push(`Set-Cookie: ${cookie}`);
    client.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
    if (extra.length) client.write(extra);
    if (head?.length) remote.write(head);
    remote.pipe(client);
    client.pipe(remote);
  });
}
