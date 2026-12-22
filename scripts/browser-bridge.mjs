#!/usr/bin/env node
// Standalone zero-dependency CDP bridge for forwarding a local Chrome instance
// (Chrome 144+ chrome://inspect/#remote-debugging) over SSH reverse forwarding
// to a remote Linux machine running YAAT.
//
// Set YAAT_BROWSER_TOKEN for TCP forwarding. See --help for examples.

import { spawn, spawnSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SAFE_REMOTE_PATH = /^(?:~\/|\/)[A-Za-z0-9._/@+-]+$/;

export function defaultChromeUserDataDir(
  channel = "stable",
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
) {
  if (platform === "darwin") {
    const names = {
      stable: "Chrome",
      beta: "Chrome Beta",
      dev: "Chrome Dev",
      canary: "Chrome Canary",
    };
    const folder = names[channel];
    if (!folder) throw new Error(`Unsupported Chrome channel: ${channel}`);
    return path.join(homeDir, "Library", "Application Support", "Google", folder);
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const names = {
      stable: "Chrome",
      beta: "Chrome Beta",
      dev: "Chrome Dev",
      canary: "Chrome SxS",
    };
    const folder = names[channel];
    if (!folder) throw new Error(`Unsupported Chrome channel: ${channel}`);
    return path.join(localAppData, "Google", folder, "User Data");
  }
  const names = {
    stable: "google-chrome",
    beta: "google-chrome-beta",
    dev: "google-chrome-unstable",
    canary: "google-chrome-canary",
  };
  const folder = names[channel];
  if (!folder) throw new Error(`Unsupported Chrome channel: ${channel}`);
  return path.join(homeDir, ".config", folder);
}

export function readDevToolsActivePort(userDataDir) {
  const filePath = path.join(userDataDir, "DevToolsActivePort");
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new Error(
      `Could not read ${filePath}. Open Chrome and enable remote debugging at chrome://inspect/#remote-debugging.`,
      { cause: err },
    );
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error(`Invalid DevToolsActivePort in ${filePath}`);
  }
  const port = Number(lines[0]);
  const wsPath = lines[1];
  if (
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    !/^\/[a-zA-Z0-9/._-]+$/.test(wsPath)
  ) {
    throw new Error(`Invalid DevToolsActivePort entry in ${filePath}: ${lines[0]} ${wsPath}`);
  }
  return { port, wsPath };
}

function bearerMatches(header, expected) {
  if (!expected) return true;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

function allowed(req) {
  return (
    req.method === "GET" &&
    req.headers.origin === undefined &&
    /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "")
  );
}

function probeChromeTcp(port, timeoutMs = 1_000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export function createBridgeServer(options = {}) {
  const userDataDir = options.userDataDir ?? defaultChromeUserDataDir(options.channel ?? "stable");
  const token = options.token || "";
  const sockets = new Set();
  let boundPort = 0;

  const track = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };

  const server = http.createServer((req, res) => {
    const pathname = req.url ?? "/";
    if (pathname === "/healthz") {
      res.writeHead(200, {
        "content-type": "text/plain",
        "x-yaat-bridge": "1",
        connection: "close",
      });
      res.end("ok\n");
      return;
    }
    if (!allowed(req) || !bearerMatches(req.headers.authorization, token)) {
      res.writeHead(401, {
        "content-type": "text/plain",
        "x-yaat-bridge": "1",
        connection: "close",
      });
      res.end("Unauthorized\n");
      return;
    }
    if (pathname === "/json/version" || pathname === "/json/version/") {
      let target;
      try {
        target = readDevToolsActivePort(userDataDir);
      } catch (err) {
        res.writeHead(503, {
          "content-type": "application/json",
          "x-yaat-bridge": "1",
          connection: "close",
        });
        res.end(
          JSON.stringify({
            status: "waiting_for_chrome",
            reason: "devtools_active_port_missing",
            message: err instanceof Error ? err.message : "Chrome debugging unavailable",
          }),
        );
        return;
      }
      // Verify the port in DevToolsActivePort is accepting connections so a stale
      // file after Chrome exits reports waiting_for_chrome instead of connected.
      void probeChromeTcp(target.port).then((reachable) => {
        if (res.writableEnded || res.destroyed) return;
        if (!reachable) {
          res.writeHead(503, {
            "content-type": "application/json",
            "x-yaat-bridge": "1",
            connection: "close",
          });
          res.end(
            JSON.stringify({
              status: "waiting_for_chrome",
              reason: "chrome_port_unreachable",
              message: `Chrome debugging port 127.0.0.1:${target.port} is not reachable.`,
            }),
          );
          return;
        }
        const host = `127.0.0.1:${boundPort}`;
        const body = JSON.stringify({
          Browser: "Chrome (YAAT bridge)",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `ws://${host}/cdp`,
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "x-yaat-bridge": "1",
          connection: "close",
        });
        res.end(body);
      });
      return;
    }
    res.writeHead(404, {
      "content-type": "text/plain",
      "x-yaat-bridge": "1",
      connection: "close",
    });
    res.end("Not found\n");
  });

  server.on("connection", track);
  server.on("upgrade", (req, client, head) => {
    client.on("error", () => client.destroy());
    const pathname = req.url ?? "/";
    if (
      pathname !== "/cdp" ||
      req.headers.upgrade?.toLowerCase() !== "websocket" ||
      !req.headers["sec-websocket-key"]
    ) {
      client.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!allowed(req) || !bearerMatches(req.headers.authorization, token)) {
      client.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    let target;
    try {
      target = readDevToolsActivePort(userDataDir);
    } catch {
      client.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstream = net.connect({ host: "127.0.0.1", port: target.port });
    track(upstream);
    let connected = false;

    upstream.once("connect", () => {
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      connected = true;
      // Keep the permission-proxy handshake independent of the forwarded Host.
      const lines = [
        `GET ${target.wsPath} HTTP/1.1`,
        `Host: 127.0.0.1:${target.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${req.headers["sec-websocket-key"]}`,
      ];
      lines.push("", "");
      upstream.write(lines.join("\r\n"));
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });

    upstream.on("error", () => {
      if (!connected && !client.destroyed) {
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      } else {
        client.destroy();
      }
    });
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });

  return {
    server,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            reject(new Error("Bridge failed to bind TCP port"));
            return;
          }
          boundPort = addr.port;
          resolve(boundPort);
        });
      });
    },
    close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function shellQuoteRemotePath(remotePath) {
  if (!SAFE_REMOTE_PATH.test(remotePath) || remotePath.includes("..")) {
    throw new Error(`Unsafe remote socket path: ${remotePath}`);
  }
  if (remotePath.startsWith("~/")) {
    return `"$HOME/${remotePath.slice(2)}"`;
  }
  return `'${remotePath}'`;
}

// Run on the YAAT machine via SSH stdin. A refused connection to the same
// owned inode is the only evidence that permits unlinking a stale forward.
export const socketProbe = `
import { lstatSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
const file = process.argv[2];
const old = lstatSync(file, { bigint: true });
if (!old.isSocket() || old.uid !== BigInt(process.getuid())) process.exit(1);
const probe = createConnection(file);
probe.setTimeout(1500, () => process.exit(1));
probe.once("connect", () => process.exit(1));
probe.once("error", (error) => {
  if (error.code !== "ECONNREFUSED") process.exit(1);
  const current = lstatSync(file, { bigint: true });
  if (current.dev !== old.dev || current.ino !== old.ino) process.exit(1);
  unlinkSync(file);
});
`;

function remoteCleanSocket(sshHost, sshArgs, remoteSocket) {
  const quoted = shellQuoteRemotePath(remoteSocket);
  const cmd = `umask 077 && mkdir -p "$(dirname ${quoted})" && if test -S ${quoted}; then node --input-type=module - ${quoted}; else test ! -e ${quoted}; fi`;
  const result = spawnSync("ssh", [...sshArgs, sshHost, cmd], {
    input: socketProbe,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 15_000,
  });
  if (result.status !== 0)
    throw new Error("Remote socket busy or could not be checked (requires Node on remote PATH)");
}

function resolveRemoteSocketPath(sshHost, sshArgs, remoteSocket) {
  if (!remoteSocket.startsWith("~/")) return remoteSocket;
  const res = spawnSync("ssh", [...sshArgs, sshHost, 'printf "%s" "$HOME"'], {
    encoding: "utf-8",
    timeout: 15_000,
  });
  const home = res.status === 0 ? res.stdout.trim() : "";
  if (!home || !home.startsWith("/")) {
    throw new Error(
      `Could not resolve remote $HOME on ${sshHost}; pass an absolute --remote-socket path instead.`,
    );
  }
  return path.posix.join(home, remoteSocket.slice(2));
}

function parsePort(raw, flag, min = 1) {
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid port for ${flag}: ${raw}`);
  const port = Number.parseInt(raw, 10);
  if (port < min || port > 65535) throw new Error(`Port out of range for ${flag}: ${raw}`);
  return port;
}

export function parseArgs(argv) {
  const opts = {
    port: undefined,
    channel: "stable",
    userDataDir: undefined,
    token: process.env.YAAT_BROWSER_TOKEN || "",
    sshHost: undefined,
    remoteSocket: undefined,
    remotePort: undefined,
    sshArgs: [],
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--port":
        opts.port = parsePort(next(), "--port", 0);
        break;
      case "--channel":
        opts.channel = next();
        break;
      case "--user-data-dir":
        opts.userDataDir = next();
        break;
      case "--ssh":
        opts.sshHost = next();
        break;
      case "--remote-socket":
        opts.remoteSocket = next();
        break;
      case "--remote-port":
        opts.remotePort = parsePort(next(), "--remote-port", 1);
        break;
      case "--ssh-arg":
        opts.sshArgs.push(next());
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node browser-bridge.mjs [options]

Expose local Chrome (chrome://inspect/#remote-debugging) to a remote YAAT host.

Options:
  --ssh <host>             Maintain an auto-reconnecting ssh -R tunnel to <host>
  --remote-socket <path>   Remote Unix socket path for ssh -R (recommended on multi-user Linux)
  --remote-port <port>     Remote loopback TCP port for ssh -R (set YAAT_BROWSER_TOKEN)
  --port <port>            Local bridge port on 127.0.0.1 (default: 0 with --ssh, 19222 standalone)
  --channel <name>         Chrome channel: stable | beta | dev | canary (default: stable)
  --user-data-dir <dir>    Override Chrome User Data directory
  --ssh-arg <arg>          Extra argument passed to ssh (repeatable, e.g. --ssh-arg -p --ssh-arg 2222)
  -h, --help               Show this help

Examples:
  node browser-bridge.mjs --ssh devbox --remote-socket '~/.cache/yaat/cdp.sock'
  node browser-bridge.mjs --ssh devbox --remote-port 19222
  node browser-bridge.mjs --port 19222
`);
}

async function runCli() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.remoteSocket && opts.remotePort) {
    throw new Error("--remote-socket and --remote-port are mutually exclusive");
  }
  if ((opts.remoteSocket || opts.remotePort) && !opts.sshHost) {
    throw new Error("--remote-socket / --remote-port require --ssh <host>");
  }
  if (opts.sshHost && !opts.remoteSocket && !opts.remotePort) {
    throw new Error("--ssh requires either --remote-socket <path> or --remote-port <port>");
  }
  if (opts.remoteSocket) shellQuoteRemotePath(opts.remoteSocket);
  delete process.env.YAAT_BROWSER_TOKEN;
  const token = opts.remoteSocket ? "" : opts.token;
  if (!opts.remoteSocket && !/^[!-~]+$/.test(token)) {
    throw new Error("Set YAAT_BROWSER_TOKEN for TCP forwarding");
  }

  const userDataDir = opts.userDataDir ?? defaultChromeUserDataDir(opts.channel);
  const localPort = opts.port ?? (opts.sshHost ? 0 : 19222);
  const bridge = createBridgeServer({ userDataDir, token });
  const boundPort = await bridge.listen(localPort);

  console.log(`[browser-bridge] Listening on 127.0.0.1:${boundPort}`);
  console.log(`[browser-bridge] Chrome User Data: ${userDataDir}`);
  console.log("[browser-bridge] Running in foreground. Press Ctrl-C to stop.");
  try {
    const active = readDevToolsActivePort(userDataDir);
    console.log(`[browser-bridge] Found active Chrome DevTools on 127.0.0.1:${active.port}`);
  } catch (err) {
    console.warn(`[browser-bridge] Warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  let sshChild = null;
  let stopping = false;
  let reconnectTimer = null;

  const stopChild = (child) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once("close", done);
      child.once("error", done);
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        done();
      }, 1_500);
      killTimer.unref?.();
    });
  };

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    await Promise.allSettled([stopChild(sshChild), bridge.close()]);
    console.log("[browser-bridge] Stopped.");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (!opts.sshHost) return;

  let delayMs = 1_000;
  let resolvedRemoteSocket = opts.remoteSocket;

  const connect = () => {
    if (stopping) return;
    let forwardSpec;
    if (opts.remoteSocket) {
      try {
        if (!resolvedRemoteSocket || resolvedRemoteSocket.startsWith("~/")) {
          resolvedRemoteSocket = resolveRemoteSocketPath(
            opts.sshHost,
            opts.sshArgs,
            opts.remoteSocket,
          );
        }
        remoteCleanSocket(opts.sshHost, opts.sshArgs, resolvedRemoteSocket);
      } catch (err) {
        console.error(
          `[browser-bridge] Pre-connect failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        reconnectTimer = setTimeout(connect, delayMs);
        delayMs = Math.min(delayMs * 2, 30_000);
        return;
      }
      forwardSpec = `${resolvedRemoteSocket}:127.0.0.1:${boundPort}`;
    } else {
      forwardSpec = `127.0.0.1:${opts.remotePort}:127.0.0.1:${boundPort}`;
    }

    const startedAt = Date.now();
    console.log(`[browser-bridge] Opening SSH tunnel -R ${forwardSpec} -> ${opts.sshHost}`);
    const child = spawn(
      "ssh",
      [
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-R",
        forwardSpec,
        ...opts.sshArgs,
        opts.sshHost,
      ],
      { stdio: [process.stdin.isTTY ? "inherit" : "ignore", "inherit", "inherit"] },
    );
    sshChild = child;
    child.on("error", () => console.error("[browser-bridge] Failed to start ssh"));
    child.on("close", (code, signal) => {
      if (sshChild === child) sshChild = null;
      if (stopping) return;
      if (Date.now() - startedAt >= 15_000) delayMs = 1_000;
      console.warn(
        `[browser-bridge] SSH tunnel closed (${code ?? signal}); reconnecting in ${Math.round(delayMs / 1000)}s...`,
      );
      reconnectTimer = setTimeout(connect, delayMs);
      delayMs = Math.min(delayMs * 2, 30_000);
    });
  };

  connect();
}

// Support both direct execution (`node scripts/browser-bridge.mjs`) and
// foreground stdin piping (`ssh host 'cat ...' | node --input-type=module - ...`).
const isMain =
  process.argv[1] === "-" ||
  (Boolean(process.argv[1]) &&
    path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)));

if (isMain) {
  runCli().catch((err) => {
    console.error(`[browser-bridge] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
