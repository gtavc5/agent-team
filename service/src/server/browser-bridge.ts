import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type {
  BrowserBridgeBindError,
  BrowserBridgeChromeInfo,
  BrowserBridgeStatus,
  BrowserBridgeTransport,
} from "../../../shared/browser-bridge";
import type { BrowserConfig } from "../config/config";

export interface BrowserBridgeDiagnosticsSummary {
  configured: boolean;
  configuredPort?: number;
  port?: number;
  transport?: BrowserBridgeTransport;
  bindError?: BrowserBridgeBindError;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_PROBE_BODY_BYTES = 16 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;

function sanitizeEndpoint(raw: string): string {
  const url = new URL(raw);
  return `${url.protocol}//${url.host}${url.pathname}`;
}

function shellArg(value: string): string {
  if (/^[A-Za-z0-9._/@:+-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function safeHostname(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(trimmed)) return undefined;
  if (trimmed === "localhost" || trimmed === "127.0.0.1") return undefined;
  return trimmed;
}

function sanitizeBindError(error: unknown, port: number): BrowserBridgeBindError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case "EADDRINUSE":
      return { code, message: `Port ${port} is already in use on 127.0.0.1` };
    case "EACCES":
      return { code, message: `Permission denied binding port ${port} on 127.0.0.1` };
    case "EADDRNOTAVAIL":
      return { code, message: `Loopback address 127.0.0.1:${port} is unavailable` };
    default: {
      const raw = error instanceof Error ? error.message.split(/\r?\n/, 1)[0].trim() : "";
      return {
        ...(code && { code }),
        message: raw ? raw.slice(0, 160) : `Failed to bind port ${port} on 127.0.0.1`,
      };
    }
  }
}

export function resolveBridgeScriptPath(repoDir?: string): string | null {
  const candidates = [
    path.join(__dirname, "browser-bridge.mjs"),
    ...(repoDir ? [path.join(repoDir, "scripts", "browser-bridge.mjs")] : []),
    path.resolve(__dirname, "../../../scripts/browser-bridge.mjs"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return fs.realpathSync.native(candidate);
    } catch {
      // Try next location.
    }
  }
  return null;
}

// Build a foreground Ctrl-C one-liner with host and socket/port prefilled and
// zero raw secrets. SSH transport fetches the script over the same SSH channel
// required for `-R`, so it works even behind YAAT login or Cloudflare Access.
export function buildConnectCommand(
  config: BrowserConfig,
  options: { scriptPath?: string | null; hostname?: string } = {},
): string {
  const sshHost =
    config.ssh_host ?? safeHostname(options.hostname ?? os.hostname()) ?? "<yaat-host>";
  const scriptPath = options.scriptPath ?? null;
  const fetchPrefix = scriptPath
    ? `ssh ${shellArg(sshHost)} ${shellArg(`cat ${shellArg(scriptPath)}`)} | `
    : "";
  const nodeCommand = scriptPath ? "node --input-type=module -" : "node browser-bridge.mjs";

  if (config.socket) {
    return `${fetchPrefix}${nodeCommand} --ssh ${shellArg(sshHost)} --remote-socket ${shellArg(config.socket)}`;
  }

  const endpoint = new URL(config.ws_endpoint!);
  if (endpoint.protocol === "ws:" && LOOPBACK_HOSTS.has(endpoint.hostname)) {
    const remotePort = Number(endpoint.port || 80);
    return `${fetchPrefix}YAAT_BROWSER_TOKEN='<your-browser-token>' ${nodeCommand} --ssh ${shellArg(sshHost)} --remote-port ${remotePort}`;
  }

  // Non-loopback wss:// is fronted by an external TLS proxy rather than ssh -R.
  return "YAAT_BROWSER_TOKEN='<your-browser-token>' node browser-bridge.mjs --port 19222";
}

type UpstreamProbe =
  | { state: "connected"; chrome: BrowserBridgeChromeInfo }
  | { state: "waiting_for_chrome"; reason?: string }
  | { state: "waiting_for_client"; detail: string; nextStep?: string };

function readBounded(stream: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const remaining = limit - total;
      if (remaining > 0) {
        chunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
        total += Math.min(buf.length, remaining);
      }
    });
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

function makeUpstreamRequest(
  config: BrowserConfig,
  endpoint: URL,
  requestPath: string,
  headers: http.OutgoingHttpHeaders = {},
  timeoutMs = 30_000,
) {
  const transport = endpoint.protocol === "wss:" ? https : http;
  const outgoingHeaders: http.OutgoingHttpHeaders = { ...headers };
  if (config.token) outgoingHeaders.authorization = `Bearer ${config.token}`;
  const outgoing = transport.request({
    hostname: endpoint.hostname.replace(/^\[|\]$/g, ""),
    port: endpoint.port || undefined,
    socketPath: config.socket,
    path: requestPath,
    headers: outgoingHeaders,
    agent: false,
  });
  outgoing.setTimeout(timeoutMs, () => outgoing.destroy(new Error("Upstream probe timed out")));
  return outgoing;
}

async function probeUpstream(config: BrowserConfig, timeoutMs: number): Promise<UpstreamProbe> {
  const endpoint = new URL(config.ws_endpoint ?? "ws://127.0.0.1/cdp");
  const targetLabel = config.socket
    ? `socket ${config.socket}`
    : `upstream ${sanitizeEndpoint(config.ws_endpoint!)}`;

  return await new Promise<UpstreamProbe>((resolve) => {
    let settled = false;
    const finish = (result: UpstreamProbe) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = makeUpstreamRequest(config, endpoint, "/json/version", {}, timeoutMs);
    req.on("error", () => {
      finish({
        state: "waiting_for_client",
        detail: `Waiting for client bridge (${targetLabel} is not reachable).`,
      });
    });
    req.on("response", (reply) => {
      const status = reply.statusCode ?? 502;
      void readBounded(reply, MAX_PROBE_BODY_BYTES)
        .then((body) => {
          if (status === 200) {
            try {
              const parsed = JSON.parse(body) as Record<string, unknown>;
              if (
                parsed &&
                typeof parsed === "object" &&
                (typeof parsed.webSocketDebuggerUrl === "string" ||
                  typeof parsed.Browser === "string")
              ) {
                finish({
                  state: "connected",
                  chrome: {
                    ...(typeof parsed.Browser === "string" && { browser: parsed.Browser }),
                    ...(typeof parsed["Protocol-Version"] === "string" && {
                      protocolVersion: parsed["Protocol-Version"],
                    }),
                  },
                });
                return;
              }
            } catch {
              // Fall through to waiting_for_client below.
            }
            finish({
              state: "waiting_for_client",
              detail:
                "Upstream responded with HTTP 200, but not a valid CDP /json/version payload.",
            });
            return;
          }

          if (status === 503) {
            let reason: string | undefined;
            try {
              const parsed = JSON.parse(body) as Record<string, unknown>;
              if (typeof parsed?.reason === "string") reason = parsed.reason;
            } catch {
              // Plain-text 503 from an older bridge still means waiting_for_chrome.
            }
            finish({ state: "waiting_for_chrome", reason });
            return;
          }

          if (status === 401 || status === 403) {
            finish({
              state: "waiting_for_client",
              detail: `Upstream rejected authentication (HTTP ${status}).`,
              nextStep:
                "Ensure YAAT_BROWSER_TOKEN on the Chrome machine matches [browser].token in config.toml.",
            });
            return;
          }

          finish({
            state: "waiting_for_client",
            detail: `Client bridge is not ready (HTTP ${status} from ${targetLabel}).`,
          });
        })
        .catch(() => {
          finish({
            state: "waiting_for_client",
            detail: `Waiting for client bridge (${targetLabel} closed before responding).`,
          });
        });
    });
    req.end();
  });
}

// The local side has no credential. Never accept browser origins or arbitrary
// Host headers, and only send the configured bearer to the fixed upstream.
export async function startBrowserBridge(
  config: BrowserConfig,
  options?: { status?: () => Promise<BrowserBridgeStatus> },
) {
  const endpoint = new URL(config.ws_endpoint ?? "ws://127.0.0.1/cdp");
  const sockets = new Set<Duplex>();
  const server = http.createServer();
  const allowed = (req: http.IncomingMessage) =>
    req.method === "GET" &&
    req.headers.origin === undefined &&
    /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "");

  server.on("request", (req, res) => {
    if (!allowed(req)) {
      res.writeHead(403).end();
      return;
    }
    if (options?.status && /^\/yaat\/status\/?$/.test(req.url ?? "")) {
      void options.status().then(
        (payload) => {
          if (res.writableEnded || res.destroyed) return;
          res
            .writeHead(200, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            })
            .end(JSON.stringify(payload));
        },
        () => {
          if (res.writableEnded || res.destroyed) return;
          res
            .writeHead(500, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            })
            .end(JSON.stringify({ error: "Browser bridge status unavailable" }));
        },
      );
      return;
    }
    if (!/^\/json\/version\/?$/.test(req.url ?? "")) {
      res.writeHead(403).end();
      return;
    }
    const upstream = makeUpstreamRequest(config, endpoint, "/json/version");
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
    const upstream = makeUpstreamRequest(config, endpoint, "/cdp", {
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

export class BrowserBridgeController {
  private handle?: Awaited<ReturnType<typeof startBrowserBridge>>;
  private bindError?: BrowserBridgeBindError;
  private readonly repoDir?: string;
  private readonly hostname?: string;
  private readonly probeTimeoutMs: number;

  constructor(
    private readonly config: BrowserConfig | undefined,
    options: { repoDir?: string; hostname?: string; probeTimeoutMs?: number } = {},
  ) {
    this.repoDir = options.repoDir;
    this.hostname = options.hostname;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  }

  async start(): Promise<void> {
    if (!this.config || this.handle) return;
    try {
      this.handle = await startBrowserBridge(this.config, { status: () => this.status() });
      this.bindError = undefined;
    } catch (error) {
      this.bindError = sanitizeBindError(error, this.config.port);
      console.warn(
        `[browser] bridge unavailable on port ${this.config.port}: ${this.bindError.code ?? "startup failed"}`,
      );
    }
  }

  async close(): Promise<void> {
    const active = this.handle;
    this.handle = undefined;
    if (active) await active.close();
  }

  scriptFile(): string | null {
    return resolveBridgeScriptPath(this.repoDir);
  }

  // Env injected into Pi/Codex sessions at spawn time. Never exposes tokens.
  sessionEnv(): Record<string, string> {
    if (this.handle) {
      const base = `http://127.0.0.1:${this.handle.port}`;
      return {
        YAAT_BROWSER_CDP_PORT: String(this.handle.port),
        YAAT_BROWSER_CDP_URL: base,
        YAAT_BROWSER_BRIDGE_STATUS_URL: `${base}/yaat/status`,
      };
    }
    if (this.config && this.bindError) {
      return {
        YAAT_BROWSER_BRIDGE_ERROR: `bind_failed:${this.config.port}:${this.bindError.code ?? "startup_failed"}`,
      };
    }
    return {};
  }

  diagnosticsSummary(): BrowserBridgeDiagnosticsSummary {
    if (!this.config) return { configured: false };
    return {
      configured: true,
      configuredPort: this.config.port,
      ...(this.handle && { port: this.handle.port }),
      transport: this.config.socket ? "socket" : "tcp",
      ...(this.bindError && { bindError: this.bindError }),
    };
  }

  async status(): Promise<BrowserBridgeStatus> {
    const checkedAt = new Date().toISOString();
    const scriptFile = this.scriptFile();
    const scriptPath = scriptFile ? "api/browser-bridge/script" : undefined;

    if (!this.config) {
      return {
        state: "unconfigured",
        configured: false,
        detail: "No [browser] section configured in config.toml.",
        nextStep:
          'Add [browser] (for example socket = "~/.cache/yaat/cdp.sock") to config.toml and restart YAAT.',
        ...(scriptPath && { scriptPath }),
        checkedAt,
      };
    }

    const transport: BrowserBridgeTransport = this.config.socket ? "socket" : "tcp";
    const connectCommand = buildConnectCommand(this.config, {
      scriptPath: scriptFile,
      hostname: this.hostname,
    });
    const base = {
      configured: true as const,
      configuredPort: this.config.port,
      transport,
      ...(this.config.socket
        ? { socket: this.config.socket }
        : { wsEndpoint: sanitizeEndpoint(this.config.ws_endpoint!) }),
      connectCommand,
      ...(scriptPath && { scriptPath }),
      checkedAt,
    };

    if (this.bindError || !this.handle) {
      const bindError = this.bindError ?? {
        message: `Browser bridge listener on port ${this.config.port} is not running`,
      };
      return {
        ...base,
        state: "bind_failed",
        bindError,
        detail: `Failed to bind loopback port ${this.config.port}${bindError.code ? ` (${bindError.code})` : ""}.`,
        nextStep: `Free port ${this.config.port} or set a different [browser].port in config.toml and restart YAAT.`,
      };
    }

    const port = this.handle.port;
    const cdpUrl = `http://127.0.0.1:${port}`;
    const probe = await probeUpstream(this.config, this.probeTimeoutMs);

    if (probe.state === "connected") {
      return {
        ...base,
        state: "connected",
        port,
        cdpUrl,
        chrome: probe.chrome,
        detail: `Chrome reachable on 127.0.0.1:${port}.`,
      };
    }

    if (probe.state === "waiting_for_chrome") {
      const detail =
        probe.reason === "chrome_port_unreachable"
          ? "Client bridge connected, but Chrome remote debugging port is not reachable."
          : "Client bridge connected, waiting for Chrome remote debugging.";
      return {
        ...base,
        state: "waiting_for_chrome",
        port,
        cdpUrl,
        detail,
        nextStep:
          "Open Chrome, enable chrome://inspect/#remote-debugging, and approve the connection prompt.",
      };
    }

    const isTlsRemote =
      !this.config.socket &&
      Boolean(this.config.ws_endpoint && new URL(this.config.ws_endpoint).protocol === "wss:");
    return {
      ...base,
      state: "waiting_for_client",
      port,
      cdpUrl,
      detail: probe.detail,
      nextStep:
        probe.nextStep ??
        (isTlsRemote
          ? "Download browser-bridge.mjs and run the foreground connect command behind your TLS proxy (press Ctrl-C to stop)."
          : "Run the foreground connect command on the Chrome machine (press Ctrl-C to stop)."),
    };
  }
}
