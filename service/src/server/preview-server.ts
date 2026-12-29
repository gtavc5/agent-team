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

const reserved = /^(?:agent_team_session\s*=|__yaat_(?:preview|app))/i;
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
  "forwarded",
  "x-real-ip",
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

const sessionSeconds = 12 * 3600;

// Ports isolate Web Storage, not cookies. Scope server cookies to the preview
// session and keep them out of other apps' document.cookie on the same host.
function appCookies(response: http.IncomingMessage, prefix: string): string[] {
  return (response.headers["set-cookie"] ?? [])
    .filter(
      (cookie) =>
        /^[!#$%&'*+.^_`|~0-9A-Za-z-]+=/.test(cookie) &&
        !reserved.test(cookie) &&
        !/;\s*domain\s*=/i.test(cookie),
    )
    .map((cookie) => {
      // Persistent cookies under a random prefix become unreachable after expiry.
      // Preserve shorter lifetimes and deletions, including Max-Age precedence.
      const until = Date.now() + sessionSeconds * 1000;
      const scoped = cookie
        .replace(/;\s*max-age\s*=\s*(\d+)\s*(?=;|$)/gi, (raw, seconds) =>
          Number(seconds) > sessionSeconds ? `; Max-Age=${sessionSeconds}` : raw,
        )
        .replace(/;\s*expires\s*=([^;]*)/gi, (raw, date: string) =>
          Date.parse(date) > until ? `; Expires=${new Date(until).toUTCString()}` : raw,
        );
      return prefix + scoped + (/;\s*httponly(?:;|$)/i.test(cookie) ? "" : "; HttpOnly");
    });
}

function redirect(raw: string, path: string, target: URL): string | undefined {
  if (/^[/\\]{2}/.test(raw.trim())) return;
  const location = URL.parse(raw, new URL(path, target));
  if (!location || !["http:", "https:"].includes(location.protocol)) return;
  if (location.origin === target.origin)
    return location.pathname.startsWith("//") ? undefined : pathOf(location);
  if (/^https?:\/\//i.test(raw)) return location.href;
}

function pathOf(url: URL): string {
  return url.pathname + url.search + url.hash;
}

function token(): string {
  return randomBytes(32).toString("base64url");
}

export class PreviewServer {
  private readonly listeners = new Map<string, PreviewListener>();
  private closed = false;

  constructor(private readonly options: PreviewOptions) {}

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.listeners.values()].map((listener) => listener.close()));
    this.listeners.clear();
  }

  private blocked(port: number, addresses: LookupAddress[]): boolean {
    return (
      (this.options.internalPort(port) ||
        [...this.listeners.values()].some((l) => l.port === port)) &&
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
    const scheme = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const main = URL.parse(req.headers.origin ?? `${scheme}://${req.headers.host}`);
    const shared = !!this.options.previewOrigin;
    const key = this.options.previewOrigin ?? url.origin;
    if (this.blocked(port, addresses))
      return json(res, 403, { error: "Cannot preview an internal service" });
    let listener = this.listeners.get(key);
    if (!listener) {
      listener = new PreviewListener(
        this.options.host,
        this.listeners.size ? 0 : this.options.port,
        (p, addrs) => this.blocked(p, addrs),
        () => this.listeners.delete(key),
      );
      this.listeners.set(key, listener);
    }
    const listenerPort = await listener.ready.catch(() => null);
    if (this.closed || !listenerPort)
      return json(res, 503, { error: "Cannot start preview listener" });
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
      listener.releaseIfIdle();
      return json(res, 400, {
        error: "Configure a separate preview_origin",
      });
    }
    if (
      this.blocked(port, addresses) ||
      url.origin === main.origin ||
      url.origin === preview.origin ||
      (addresses.some(({ address }) => onHost(address)) &&
        [main, preview].some(
          (origin) => Number(origin.port || (origin.protocol === "https:" ? 443 : 80)) === port,
        ))
    ) {
      listener.releaseIfIdle();
      return json(res, 403, { error: "Cannot preview an internal service" });
    }
    const grant = listener.grant({ url, hostname, addresses, port, preview });
    json(res, 200, { shared, url: `${preview.origin}/__yaat_open?grant=${grant}` });
  }
}

class PreviewListener {
  private readonly server = http.createServer((req, res) => this.handle(req, res));
  private readonly grants = new Map<string, Target & { timer: NodeJS.Timeout }>();
  private readonly sessions = new Map<
    string,
    Target & {
      prefix: string;
      clients: Set<Duplex | http.ServerResponse>;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly connections = new Set<Duplex>();
  readonly ready: Promise<number>;
  private closed = false;

  constructor(
    host: string,
    port: number,
    private readonly blocked: (port: number, addresses: LookupAddress[]) => boolean,
    private readonly remove: () => void,
  ) {
    this.server.on("connection", (socket) => {
      this.connections.add(socket);
      socket.once("close", () => this.connections.delete(socket));
    });
    this.server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      this.handle(req, socket, head);
    });
    this.ready = new Promise<number>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve(this.port!);
      });
    }).catch((error) => {
      remove();
      throw error;
    });
  }

  get port() {
    return (this.server.address() as AddressInfo | null)?.port;
  }

  grant(target: Target): string {
    const key = token();
    const timer = setTimeout(() => {
      this.grants.delete(key);
      this.releaseIfIdle();
    }, 30_000).unref();
    this.grants.set(key, { ...target, timer });
    return key;
  }

  releaseIfIdle(): void {
    // Let other open requests awaiting the same listen() publish their grants.
    queueMicrotask(() => {
      if (!this.sessions.size && !this.grants.size && !this.closed) {
        this.remove();
        void this.close();
      }
    });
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
    for (const grant of this.grants.values()) clearTimeout(grant.timer);
    this.grants.clear();
    await this.ready.catch(() => undefined);
    for (const socket of this.connections) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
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
    const route = `__yaat_preview_${this.port}=`;
    const key = cookies.find((s) => s.startsWith(route))?.slice(route.length) ?? "";
    const session = this.sessions.get(key);
    if (path.split("?", 1)[0] === "/__yaat_open") {
      const grant = new URL(path, "http://localhost").searchParams.get("grant") ?? "";
      const target = this.grants.get(grant);
      if (!res || req.method !== "GET" || !target || target.preview.host !== req.headers.host)
        return deny();
      clearTimeout(target.timer);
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
        prefix: same ? session.prefix : `__yaat_app_${token()}_`,
        clients: same ? session.clients : new Set(),
        timer: setTimeout(() => {
          this.revoke(id);
          this.releaseIfIdle();
        }, sessionSeconds * 1000).unref(),
      });
      const secure = target.preview.protocol === "https:" ? "; Secure" : "";
      res
        .writeHead(302, {
          "set-cookie": `${route}${id}; Path=/; HttpOnly; SameSite=Lax${secure}`,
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
    const cookie = cookies
      .filter((s) => s.startsWith(session.prefix))
      .map((s) => s.slice(session.prefix.length))
      .join("; ");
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
      output["set-cookie"] = appCookies(reply, session.prefix);
      const location = reply.headers.location && redirect(reply.headers.location, path, url);
      if (location) output.location = location;
      reply.on("error", () => res.destroy());
      res.writeHead(reply.statusCode, output);
      reply.pipe(res);
    });
    if (client instanceof http.ServerResponse) {
      req.pipe(upstream);
      return;
    }
    forwardUpgrade(upstream, client, session.prefix, head);
    upstream.end();
  }
}

function forwardUpgrade(
  upstream: http.ClientRequest,
  client: Duplex,
  prefix: string,
  head?: Buffer,
): void {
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
    for (const cookie of appCookies(reply, prefix)) lines.push(`Set-Cookie: ${cookie}`);
    client.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
    if (extra.length) client.write(extra);
    if (head?.length) remote.write(head);
    remote.pipe(client);
    client.pipe(remote);
  });
}
