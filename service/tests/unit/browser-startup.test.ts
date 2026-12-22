import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { EventEmitter, once } from "node:events";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { BrowserBridgeStatus } from "../../../shared/browser-bridge";
import { createBridgeServer } from "../../../scripts/browser-bridge.mjs";
import {
  BrowserBridgeController,
  buildConnectCommand,
  resolveBridgeScriptPath,
} from "../../src/server/browser-bridge";
import { Server } from "../../src/server/server";
import { browserSkill } from "../../src/session/browser-skill";
import { CodexSession } from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import { PiSession } from "../../src/session/pi";
import type { PiRpcClient, PiRpcSpawnOptions } from "../../src/session/pi-rpc";
import { listenOnLoopback } from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

afterEach(() => {
  CodexSession.hooks = null;
  vi.unstubAllEnvs();
});

it("serves the UI socket when another process owns the browser bridge port and exposes bind_failed diagnostics", async () => {
  await using occupied = createServer();
  const port = await listenOnLoopback(occupied);
  const base = testDirectory("browser-start-");
  writeFileSync(
    join(base, "config.toml"),
    `[pi]
enabled = false
[browser]
socket = "~/cdp.sock"
ssh_host = "devbox"
port = ${port}
`,
  );
  await using client = await startSeededServer(base);
  expect(client.init.type).toBe("init");

  const statusRes = await fetch(`http://127.0.0.1:${client.port}/api/browser-bridge/status`);
  expect(statusRes.status).toBe(200);
  const status = (await statusRes.json()) as BrowserBridgeStatus;
  expect(status).toMatchObject({
    state: "bind_failed",
    configured: true,
    configuredPort: port,
    transport: "socket",
    bindError: { code: "EADDRINUSE" },
    scriptPath: "api/browser-bridge/script",
  });
  expect(status.connectCommand).toContain("--ssh devbox");
  expect(status.connectCommand).toContain("--remote-socket");
  expect(status.connectCommand).toContain("cdp.sock");

  const diagRes = await fetch(`http://127.0.0.1:${client.port}/api/diagnostics`);
  expect(diagRes.status).toBe(200);
  const diag = (await diagRes.json()) as {
    facts: Record<string, { value: string }>;
    issues: Array<{ code: string; severity?: string }>;
  };
  expect(diag.facts.browserBridge?.value).toContain(`bind failed on port ${port}`);
  expect(diag.issues).toContainEqual(
    expect.objectContaining({ code: "browser_bridge_bind_failed", severity: "warning" }),
  );
});

it("reports unconfigured status and requires authentication for browser-bridge HTTP routes when [auth] is enabled", async () => {
  const base = testDirectory("browser-unconf-");
  writeFileSync(
    join(base, "config.toml"),
    `[pi]
enabled = false
[auth]
username = "agent"
password = "secret-password"
session_secret = "0123456789abcdef0123456789abcdef"
`,
  );
  const server = new Server(0, base, base);
  onTestFinished(() => server.close());
  const port = await server.listening;

  expect((await fetch(`http://127.0.0.1:${port}/api/browser-bridge/status`)).status).toBe(401);
  expect((await fetch(`http://127.0.0.1:${port}/api/browser-bridge/script`)).status).toBe(401);

  const login = await fetch(`http://127.0.0.1:${port}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=agent&password=secret-password",
    redirect: "manual",
  });
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  expect(cookie).toContain("agent_team_session=");

  const statusRes = await fetch(`http://127.0.0.1:${port}/api/browser-bridge/status`, {
    headers: { Cookie: cookie },
  });
  expect(statusRes.status).toBe(200);
  const status = (await statusRes.json()) as BrowserBridgeStatus;
  expect(status).toMatchObject({
    state: "unconfigured",
    configured: false,
    scriptPath: "api/browser-bridge/script",
  });
  expect(status.connectCommand).toBeUndefined();

  const scriptRes = await fetch(`http://127.0.0.1:${port}/api/browser-bridge/script`, {
    headers: { Cookie: cookie },
  });
  expect(scriptRes.status).toBe(200);
  expect(scriptRes.headers.get("content-disposition")).toContain("browser-bridge.mjs");
  expect(scriptRes.headers.get("content-security-policy")).toBe("sandbox");
  expect(await scriptRes.text()).toContain("createBridgeServer");
});

it("distinguishes waiting_for_client, waiting_for_chrome (missing or stale port), and connected without leaking tokens", async () => {
  const userDataDir = testDirectory("browser-states-");
  const token = `tok-${randomUUID()}`;

  // Reserve a free port for the upstream client bridge, then close it so it starts unreachable.
  const reserved = createServer();
  const upstreamPort = await listenOnLoopback(reserved);
  await new Promise<void>((resolve) => reserved.close(() => resolve()));

  const controller = new BrowserBridgeController(
    {
      port: 0,
      ssh_host: "workstation",
      ws_endpoint: `ws://127.0.0.1:${upstreamPort}/cdp`,
      token,
    },
    { probeTimeoutMs: 1_000 },
  );
  await controller.start();
  onTestFinished(() => controller.close());

  const env = controller.sessionEnv();
  expect(env.YAAT_BROWSER_CDP_PORT).toMatch(/^\d+$/);
  expect(env.YAAT_BROWSER_CDP_URL).toBe(`http://127.0.0.1:${env.YAAT_BROWSER_CDP_PORT}`);
  expect(env.YAAT_BROWSER_BRIDGE_STATUS_URL).toBe(
    `http://127.0.0.1:${env.YAAT_BROWSER_CDP_PORT}/yaat/status`,
  );
  expect(JSON.stringify(env)).not.toContain(token);

  // 1. waiting_for_client: client bridge is not listening yet.
  const waitingClient = await controller.status();
  expect(waitingClient.state).toBe("waiting_for_client");
  expect(waitingClient.connectCommand).toContain("--ssh workstation");
  expect(waitingClient.connectCommand).toContain(`--remote-port ${upstreamPort}`);
  expect(JSON.stringify(waitingClient)).not.toContain(token);

  // Loopback /yaat/status serves the same status and enforces Origin/Host guards.
  const localPort = Number(env.YAAT_BROWSER_CDP_PORT);
  const viaLoopback = await fetch(`http://127.0.0.1:${localPort}/yaat/status`);
  expect(viaLoopback.status).toBe(200);
  expect(((await viaLoopback.json()) as BrowserBridgeStatus).state).toBe("waiting_for_client");
  expect(
    (
      await fetch(`http://127.0.0.1:${localPort}/yaat/status`, {
        headers: { Origin: "https://example.org" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await loopbackRequest(localPort, "/yaat/status", {
        headers: { host: "evil.example.org" },
      })
    ).status,
  ).toBe(403);

  // 2. waiting_for_chrome: client bridge starts, but DevToolsActivePort does not exist yet.
  const clientBridge = createBridgeServer({ userDataDir, token });
  await clientBridge.listen(upstreamPort);
  onTestFinished(() => clientBridge.close());

  const missingPortFile = await controller.status();
  expect(missingPortFile.state).toBe("waiting_for_chrome");
  expect(JSON.stringify(missingPortFile)).not.toContain(token);

  // 3. waiting_for_chrome: stale DevToolsActivePort points to a closed TCP port.
  const dead = createServer();
  const deadPort = await listenOnLoopback(dead);
  await new Promise<void>((resolve) => dead.close(() => resolve()));
  writeFileSync(join(userDataDir, "DevToolsActivePort"), `${deadPort}\n/devtools/browser/stale\n`);
  const stalePortFile = await controller.status();
  expect(stalePortFile.state).toBe("waiting_for_chrome");
  expect(stalePortFile.detail).toContain("not reachable");

  // 4. connected: live TCP listener matches DevToolsActivePort.
  await using liveChromePort = createServer();
  const chromePort = await listenOnLoopback(liveChromePort);
  writeFileSync(join(userDataDir, "DevToolsActivePort"), `${chromePort}\n/devtools/browser/live\n`);
  const connected = await controller.status();
  expect(connected.state).toBe("connected");
  expect(connected.port).toBe(localPort);
  expect(connected.chrome).toMatchObject({
    browser: "Chrome (YAAT bridge)",
    protocolVersion: "1.3",
  });
  expect(JSON.stringify(connected)).not.toContain(token);
});

it("generates foreground one-liners without raw tokens and exits cleanly on SIGINT when piped via stdin", async () => {
  const token = "super-secret-browser-token";
  const socketCmd = buildConnectCommand(
    { port: 9223, ssh_host: "mac-mini", socket: "/Users/alice/.cache/yaat/cdp.sock" },
    { scriptPath: "/opt/yaat/dist/browser-bridge.mjs" },
  );
  expect(socketCmd).toBe(
    "ssh mac-mini 'cat /opt/yaat/dist/browser-bridge.mjs' | node --input-type=module - --ssh mac-mini --remote-socket /Users/alice/.cache/yaat/cdp.sock",
  );

  const tcpCmd = buildConnectCommand(
    { port: 9223, ssh_host: "devbox", ws_endpoint: "ws://127.0.0.1:19222/cdp", token },
    { scriptPath: "/opt/yaat/dist/browser-bridge.mjs" },
  );
  expect(tcpCmd).toContain("YAAT_BROWSER_TOKEN='<your-browser-token>'");
  expect(tcpCmd).toContain("--remote-port 19222");
  expect(tcpCmd).not.toContain(token);

  // Execute the real script over stdin (`node --input-type=module -`) just like the one-liner.
  const scriptFile = resolveBridgeScriptPath(resolve(__dirname, "../../.."));
  expect(scriptFile).toBeTruthy();
  const userDataDir = testDirectory("bridge-stdin-");
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-", "--port", "0", "--user-data-dir", userDataDir],
    {
      env: { ...process.env, YAAT_BROWSER_TOKEN: token },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  let stdout = "";
  let boundPort = 0;
  const listening = new Promise<number>((resolvePort, rejectPort) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const match = stdout.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (match && stdout.includes("Press Ctrl-C to stop.") && !boundPort) {
        boundPort = Number(match[1]);
        resolvePort(boundPort);
      }
    });
    child.once("exit", (code) => {
      if (!boundPort) rejectPort(new Error(`Bridge exited early with code ${code}: ${stdout}`));
    });
  });

  child.stdin.end(readFileSync(scriptFile!, "utf8"));
  const port = await listening;
  expect(stdout).toContain("Press Ctrl-C to stop.");

  const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(503);
  expect(res.headers.get("x-yaat-bridge")).toBe("1");
  expect(await res.json()).toMatchObject({ status: "waiting_for_chrome" });

  // Ctrl-C (SIGINT) stops cleanly with exit code 0 on POSIX; on Windows, Node's
  // child.kill("SIGINT") invokes TerminateProcess on piped non-TTY children rather
  // than delivering a catchable console CTRL_C_EVENT.
  const exited = once(child, "exit");
  child.kill("SIGINT");
  const [code, signal] = (await exited) as [number | null, NodeJS.Signals | null];
  if (process.platform === "win32") {
    expect(signal).toBe("SIGINT");
    expect(code).toBeNull();
  } else {
    expect(signal).toBeNull();
    expect(code).toBe(0);
    expect(stdout).toContain("[browser-bridge] Stopped.");
  }
});

it("injects live browser bridge env into Pi and Codex sessions, strips stale inherited values, and avoids hardcoded 9222 in browser-skill", async () => {
  vi.stubEnv("YAAT_BROWSER_CDP_PORT", "9222");
  vi.stubEnv("YAAT_BROWSER_CDP_URL", "http://127.0.0.1:9222");
  vi.stubEnv("YAAT_BROWSER_BRIDGE_STATUS_URL", "http://127.0.0.1:9222/yaat/status");
  vi.stubEnv("YAAT_BROWSER_BRIDGE_ERROR", "bind_failed:9222:EADDRINUSE");

  // 1. Codex session receives live env from LocalHost and never receives raw tokens.
  const codexEnvs: NodeJS.ProcessEnv[] = [];
  CodexSession.hooks = {
    transport: (_session, env) => {
      codexEnvs.push(env);
      throw new Error("stop-after-env-capture");
    },
  };
  const boundHost = new LocalHost(
    "local",
    "Local",
    undefined,
    undefined,
    undefined,
    undefined,
    () => ({
      YAAT_BROWSER_CDP_PORT: "9223",
      YAAT_BROWSER_CDP_URL: "http://127.0.0.1:9223",
      YAAT_BROWSER_BRIDGE_STATUS_URL: "http://127.0.0.1:9223/yaat/status",
    }),
  );
  onTestFinished(() => boundHost.close());
  const codex = boundHost.createSession("a1", { cwd: process.cwd(), backend: "codex" });
  await codex.send("hi");
  expect(codexEnvs[0]).toMatchObject({
    YAAT_BROWSER_CDP_PORT: "9223",
    YAAT_BROWSER_CDP_URL: "http://127.0.0.1:9223",
    YAAT_BROWSER_BRIDGE_STATUS_URL: "http://127.0.0.1:9223/yaat/status",
  });
  expect(codexEnvs[0]?.YAAT_BROWSER_BRIDGE_ERROR).toBeUndefined();

  // 2. Unconfigured host strips stale inherited YAAT_BROWSER_* vars.
  const unconfiguredHost = new LocalHost(
    "local",
    "Local",
    undefined,
    undefined,
    undefined,
    undefined,
    () => ({}),
  );
  onTestFinished(() => unconfiguredHost.close());
  const codexUnconf = unconfiguredHost.createSession("a2", {
    cwd: process.cwd(),
    backend: "codex",
  });
  await codexUnconf.send("hi");
  expect(codexEnvs[1]?.YAAT_BROWSER_CDP_PORT).toBeUndefined();
  expect(codexEnvs[1]?.YAAT_BROWSER_CDP_URL).toBeUndefined();
  expect(codexEnvs[1]?.YAAT_BROWSER_BRIDGE_STATUS_URL).toBeUndefined();
  expect(codexEnvs[1]?.YAAT_BROWSER_BRIDGE_ERROR).toBeUndefined();

  // 3. PiSession injects bind_failed error and strips stale CDP port.
  const piRoot = testDirectory("pi-browser-env-");
  let piSpawnEnv: NodeJS.ProcessEnv | undefined;
  const pi = new PiSession(
    {
      cwd: piRoot,
      backend: "pi",
      dataDir: piRoot,
      piAgentDir: piRoot,
      piSessionDir: join(piRoot, "sessions"),
      piBridgeExtensionPath: resolve(__dirname, "../../../service/src/session/pi.ts"),
    },
    {
      sessionEnv: () => ({ YAAT_BROWSER_BRIDGE_ERROR: "bind_failed:9223:EADDRINUSE" }),
      rpcFactory: (opts: PiRpcSpawnOptions) => {
        piSpawnEnv = opts.env;
        const fake = Object.assign(new EventEmitter(), {
          call: () => Promise.reject(new Error("stop-after-pi-env")),
          shutdown: () => Promise.resolve(),
        });
        return fake as unknown as PiRpcClient;
      },
    },
  );
  onTestFinished(() => pi.dispose());
  await expect(pi.ensureStarted()).rejects.toThrow("stop-after-pi-env");
  expect(piSpawnEnv?.YAAT_BROWSER_BRIDGE_ERROR).toBe("bind_failed:9223:EADDRINUSE");
  expect(piSpawnEnv?.YAAT_BROWSER_CDP_PORT).toBeUndefined();
  expect(piSpawnEnv?.YAAT_BROWSER_CDP_URL).toBeUndefined();
  expect(piSpawnEnv?.YAAT_BROWSER_BRIDGE_STATUS_URL).toBeUndefined();

  // 4. Pi catalogOnly probe also strips stale inherited YAAT_BROWSER_* vars.
  let piCatalogEnv: NodeJS.ProcessEnv | undefined;
  const piCatalog = new PiSession(
    {
      cwd: piRoot,
      backend: "pi",
      dataDir: piRoot,
      piAgentDir: piRoot,
      piSessionDir: join(piRoot, "catalog-sessions"),
      piBridgeExtensionPath: resolve(__dirname, "../../../service/src/session/pi.ts"),
    },
    {
      catalogOnly: true,
      sessionEnv: () => ({ YAAT_BROWSER_CDP_PORT: "9223" }),
      rpcFactory: (opts: PiRpcSpawnOptions) => {
        piCatalogEnv = opts.env;
        const fake = Object.assign(new EventEmitter(), {
          call: () => Promise.reject(new Error("stop-after-catalog-env")),
          shutdown: () => Promise.resolve(),
        });
        return fake as unknown as PiRpcClient;
      },
    },
  );
  onTestFinished(() => piCatalog.dispose());
  await expect(piCatalog.ensureStarted()).rejects.toThrow("stop-after-catalog-env");
  expect(piCatalogEnv?.YAAT_BROWSER_CDP_PORT).toBeUndefined();
  expect(piCatalogEnv?.YAAT_BROWSER_BRIDGE_ERROR).toBeUndefined();

  // 5. Managed browser skill references injected env vars rather than hardcoded --cdp 9222.
  const skillRoot = testDirectory("browser-skill-");
  const skillFile = browserSkill(join(skillRoot, "managed"), join(skillRoot, "host"));
  const text = readFileSync(skillFile, "utf8");
  expect(text).toContain("$YAAT_BROWSER_BRIDGE_STATUS_URL");
  expect(text).toContain("$YAAT_BROWSER_CDP_PORT");
  expect(text).toContain("YAAT_BROWSER_BRIDGE_ERROR");
  expect(text).not.toContain("--cdp 9222");
});
