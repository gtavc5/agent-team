import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import type {
  BrowserBridgeBindError,
  BrowserBridgeBrowser,
  BrowserBridgeTabs,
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

const MAX_PROBE_BODY_BYTES = 16 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 2_500;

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

function formatBindError(error: unknown, port: number): BrowserBridgeBindError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return {
    ...(code && { code }),
    message: `Failed to bind port ${port} on 127.0.0.1`,
  };
}

function resolveBridgeScriptPath(repoDir?: string): string | null {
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

let cachedScript: { path: string; size: number; mtimeMs: number; filename: string } | undefined;

function scriptFilename(scriptPath: string): string {
  const stat = fs.statSync(scriptPath);
  if (
    cachedScript?.path === scriptPath &&
    cachedScript.size === stat.size &&
    cachedScript.mtimeMs === stat.mtimeMs
  ) {
    return cachedScript.filename;
  }
  const hash = createHash("sha256").update(fs.readFileSync(scriptPath)).digest("hex").slice(0, 8);
  const filename = `yaat-browser-bridge-${hash}.mjs`;
  cachedScript = { path: scriptPath, size: stat.size, mtimeMs: stat.mtimeMs, filename };
  return filename;
}

function buildConnectCommand(config: BrowserConfig, filename: string) {
  const host = config.ssh_host ?? safeHostname(os.hostname()) ?? "<yaat-host>";
  const install = `node ~/Downloads/${filename} --install`;
  if (config.socket)
    return `${install} --ssh ${shellArg(host)} --remote-socket ${shellArg(config.socket)}`;
  const endpoint = new URL(config.http_endpoint!);
  return endpoint.protocol === "https:"
    ? install
    : `${install} --ssh ${shellArg(host)} --remote-port ${endpoint.port || 80}`;
}

function upstream(config: BrowserConfig, rpc: boolean, timeout: number) {
  const endpoint = new URL(config.http_endpoint ?? "http://127.0.0.1");
  const transport = endpoint.protocol === "https:" ? https : http;
  return transport.request({
    hostname: endpoint.hostname.replace(/^\[|\]$/g, ""),
    port: endpoint.port || undefined,
    socketPath: config.socket,
    method: rpc ? "POST" : "GET",
    path: rpc ? "/yaat/rpc" : "/yaat/status",
    agent: false,
    signal: AbortSignal.timeout(timeout),
    headers: {
      "content-type": "application/json",
      ...(config.token && { authorization: `Bearer ${config.token}` }),
    },
  });
}

function browserDetails(browser?: BrowserBridgeBrowser) {
  const name =
    browser === "edge" ? "Microsoft Edge" : browser === "chrome" ? "Chrome" : "The browser";
  const inspect = browser
    ? `${browser}://inspect/#remote-debugging`
    : "chrome://inspect/#remote-debugging or edge://inspect/#remote-debugging";
  return {
    connected: `${name} is connected.`,
    waiting_for_chrome: `Enable remote debugging at ${inspect}.`,
    waiting_for_approval: `Approve remote debugging in ${browser ? name : "your browser"}.`,
    approval_denied: `${name} declined the connection. Run targets to retry.`,
  };
}

async function probe(
  config: BrowserConfig,
): Promise<Pick<BrowserBridgeStatus, "state" | "browser" | "detail" | "tabs">> {
  const unavailable = {
    state: "waiting_for_client",
    detail: "Enable remote debugging in Chrome or Edge, then start the bridge on that machine.",
    tabs: { state: "unavailable" },
  } as const;
  try {
    const req = upstream(config, false, DEFAULT_PROBE_TIMEOUT_MS);
    req.end();
    const [reply] = (await once(req, "response")) as [http.IncomingMessage];
    if (reply.statusCode !== 200) {
      reply.destroy();
      return reply.statusCode === 401
        ? { ...unavailable, detail: "Check YAAT_BROWSER_TOKEN against [browser].token." }
        : unavailable;
    }
    let body = "";
    reply.setEncoding("utf8");
    for await (const chunk of reply) {
      body += String(chunk);
      if (body.length > MAX_PROBE_BODY_BYTES) return unavailable;
    }
    const {
      state,
      browser: reportedBrowser,
      tabs,
    } = JSON.parse(body) as {
      state: keyof ReturnType<typeof browserDetails>;
      browser?: unknown;
      tabs?: BrowserBridgeTabs;
    };
    const browser =
      reportedBrowser === "chrome" || reportedBrowser === "edge" ? reportedBrowser : undefined;
    const details = browserDetails(browser);
    if (!Object.hasOwn(details, state)) return unavailable;
    const summary: BrowserBridgeTabs = { state: "unavailable" };
    if (
      tabs &&
      ["connected", "waiting_for_extension", "reload_required", "unavailable"].includes(tabs.state)
    ) {
      summary.state = tabs.state;
      if (typeof tabs.extensionVersion === "string")
        summary.extensionVersion = tabs.extensionVersion;
      if (typeof tabs.expectedVersion === "string") summary.expectedVersion = tabs.expectedVersion;
    }
    return { state, browser, detail: details[state], tabs: summary };
  } catch {
    return unavailable;
  }
}

// Only the fixed upstream receives the bearer. No caller headers are relayed.
async function startBrowserBridge(
  config: BrowserConfig,
  status: () => Promise<BrowserBridgeStatus>,
) {
  const server = http.createServer((req, res) => {
    if (
      req.headers.origin !== undefined ||
      !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "")
    ) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    if (req.method === "GET" && req.url === "/yaat/status") {
      void status().then(
        (data) => res.end(JSON.stringify(data)),
        () => res.writeHead(500).end(),
      );
      return;
    }
    if (req.method !== "POST" || req.url !== "/yaat/rpc") {
      res.writeHead(404).end();
      return;
    }
    // The client bounds individual operations, including five-minute selector waits.
    const out = upstream(config, true, 360_000);
    res.on("close", () => out.destroy());
    out.on("error", () => {
      if (!res.headersSent)
        res.writeHead(502).end(JSON.stringify({ error: "Client bridge unavailable" }));
      else res.destroy();
    });
    out.on("response", (reply) => {
      // RPC replies can carry full-page PNGs. Stream them without the status probe's body limit.
      reply.on("error", () => res.destroy());
      res.writeHead(reply.statusCode ?? 502);
      reply.pipe(res);
    });
    req.pipe(out);
  });
  server.listen(config.port, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

export class BrowserBridgeController {
  private handle?: Awaited<ReturnType<typeof startBrowserBridge>>;
  private bindError?: BrowserBridgeBindError;
  constructor(
    private readonly config: BrowserConfig | undefined,
    private readonly repoDir?: string,
  ) {}

  async start(): Promise<void> {
    if (!this.config || this.handle) return;
    try {
      this.handle = await startBrowserBridge(this.config, () => this.status());
      this.bindError = undefined;
    } catch (error) {
      this.bindError = formatBindError(error, this.config.port);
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

  private scriptFile(): string | null {
    return resolveBridgeScriptPath(this.repoDir);
  }

  scriptDownload(): { file: string; filename: string } | null {
    const file = this.scriptFile();
    return file ? { file, filename: scriptFilename(file) } : null;
  }

  // Env injected into Pi/Codex sessions at spawn time. Never exposes tokens.
  sessionEnv(): Record<string, string> {
    if (this.handle) {
      const scriptFile = this.scriptFile();
      const base = `http://127.0.0.1:${this.handle.port}`;
      return {
        ...(scriptFile && {
          YAAT_BROWSER_CLI: path.join(path.dirname(scriptFile), "yaat-browser.mjs"),
        }),
        YAAT_BROWSER_BRIDGE_URL: base,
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
    const script = this.scriptDownload();
    const download = script
      ? {
          scriptPath: "api/browser-bridge/script",
          scriptFilename: script.filename,
        }
      : {};
    const tabs = { state: "unavailable" } as const;

    if (!this.config) {
      return {
        state: "unconfigured",
        configured: false,
        detail: "No [browser] section configured in config.toml.",
        nextStep:
          'Add [browser] (for example socket = "~/.cache/yaat/cdp.sock") to config.toml and restart YAAT.',
        ...download,
        tabs,
        checkedAt,
      };
    }

    const transport: BrowserBridgeTransport = this.config.socket ? "socket" : "tcp";
    const base = {
      configured: true as const,
      configuredPort: this.config.port,
      transport,
      ...(this.config.socket
        ? { socket: this.config.socket }
        : { endpoint: `${new URL(this.config.http_endpoint!).origin}/` }),
      ...(download.scriptFilename && {
        connectCommand: buildConnectCommand(this.config, download.scriptFilename),
      }),
      ...download,
      tabs,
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
    return { ...base, port, ...(await probe(this.config)) };
  }
}
