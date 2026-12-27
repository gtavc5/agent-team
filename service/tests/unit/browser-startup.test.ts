import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { createServer as httpServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { BROWSER_BRIDGE_ENV_KEYS, type BrowserBridgeStatus } from "../../../shared/browser-bridge";
import { createBridgeServer } from "../../../scripts/browser-bridge.mjs";
import { BrowserBridgeController } from "../../src/server/browser-bridge";
import { isLoopbackHost } from "../../src/server/auth";
import { Server } from "../../src/server/server";
import { browserSkill } from "../../src/session/browser-skill";
import { CodexSession } from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import { PiSession } from "../../src/session/pi";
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
  expect(status.bindError?.message).toBe(`Failed to bind port ${port} on 127.0.0.1`);
  expect(status.connectCommand).toContain(
    `node ~/Downloads/${status.scriptFilename} --install --ssh devbox --remote-socket `,
  );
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
  const hash = createHash("sha256")
    .update(await scriptRes.text())
    .digest("hex")
    .slice(0, 8);
  expect(status.scriptFilename).toBe(`yaat-browser-bridge-${hash}.mjs`);
  expect(scriptRes.headers.get("content-disposition")).toContain(status.scriptFilename);
  expect(scriptRes.headers.get("content-security-policy")).toBe("sandbox");
});

async function unusedPort() {
  await using server = createServer();
  return await listenOnLoopback(server);
}

function rejectingEndpoint() {
  return httpServer().on("upgrade", (_, socket) => socket.destroy());
}

it("keeps the status endpoint available when a release lacks the bridge script", async () => {
  const release = testDirectory("bridge-release-");
  const file = join(release, "controller.cjs");
  buildSync({
    entryPoints: [resolve(__dirname, "../../src/server/browser-bridge.ts")],
    platform: "node",
    format: "cjs",
    outfile: file,
  });
  const { BrowserBridgeController: Controller } = createRequire(file)(
    file,
  ) as typeof import("../../src/server/browser-bridge");
  const controller = new Controller({ port: 0, socket: join(release, "missing.sock") });
  await controller.start();
  onTestFinished(() => controller.close());
  const env = controller.sessionEnv();
  expect(env.YAAT_BROWSER_CLI).toBeUndefined();
  const status = (await (
    await fetch(env.YAAT_BROWSER_BRIDGE_STATUS_URL)
  ).json()) as BrowserBridgeStatus;
  expect(status.state).toBe("waiting_for_client");
  expect(status.scriptPath).toBeUndefined();
  expect(status.connectCommand).toBeUndefined();
});

it("distinguishes an unreachable bridge from a stale Chrome port without leaking tokens", async () => {
  const userDataDir = testDirectory("browser-states-");
  const token = randomUUID();
  const upstreamPort = await unusedPort();
  const controller = new BrowserBridgeController({
    port: 0,
    ssh_host: "workstation",
    http_endpoint: `http://127.0.0.1:${upstreamPort}`,
    token,
  });
  await controller.start();
  onTestFinished(() => controller.close());
  const env = controller.sessionEnv();
  expect(env.YAAT_BROWSER_CLI).toMatch(/yaat-browser\.mjs$/);
  expect(env.YAAT_BROWSER_BRIDGE_STATUS_URL).toBe(env.YAAT_BROWSER_BRIDGE_URL + "/yaat/status");
  expect(JSON.stringify(env)).not.toContain(token);
  const localPort = Number(new URL(env.YAAT_BROWSER_BRIDGE_URL).port);
  const status = async () => {
    const res = await fetch(env.YAAT_BROWSER_BRIDGE_STATUS_URL);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(token);
    return JSON.parse(body) as BrowserBridgeStatus;
  };
  const waiting = await status();
  expect(waiting.state).toBe("waiting_for_client");
  expect(waiting.endpoint).toBe(`http://127.0.0.1:${upstreamPort}/`);
  expect(waiting.connectCommand).toContain(
    `~/Downloads/${waiting.scriptFilename} --install --ssh workstation --remote-port ${upstreamPort}`,
  );
  for (const [key, value] of [
    ["host", "invalid.example"],
    ["origin", "null"],
  ]) {
    const res = await loopbackRequest(localPort, "/yaat/status", { headers: { [key]: value } });
    expect(res.status).toBe(403);
  }
  const deadPort = await unusedPort();
  writeFileSync(join(userDataDir, "DevToolsActivePort"), `${deadPort}\n/devtools/browser/stale\n`);
  const client = createBridgeServer({
    userDataDir,
    token,
    socketPath: join(userDataDir, "absent"),
  });
  await client.listen(upstreamPort);
  onTestFinished(() => client.close());
  // Give both initial discovery and the next scheduled probe a chance to fail.
  await delay(1200);
  expect((await status()).state).toBe("waiting_for_chrome");
  // Leave DevToolsActivePort unchanged. Discovery must retry the same TCP address.
  await using recovered = rejectingEndpoint();
  recovered.listen(deadPort, "127.0.0.1");
  await once(recovered, "listening");
  await expect.poll(async () => (await status()).state, { timeout: 4000 }).toBe("approval_denied");
}, 10000);

it("runs the installed bridge from another directory with its chosen port and profile, stops and uninstalls", async () => {
  const home = testDirectory("bridge-install-");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: "",
    YAAT_BROWSER_TOKEN: randomUUID(),
  };
  const script = resolve(__dirname, "../../../scripts/browser-bridge.mjs");
  const dir = join(home, ".local/share/yaat-browser-bridge");
  const installed = join(dir, "browser-bridge.mjs");
  const profile = join(home, "custom");
  mkdirSync(profile);
  const port = await unusedPort();
  execFileSync(
    process.execPath,
    [script, "--install", "--no-start", "--port", String(port), "--user-data-dir", "custom"],
    { env, cwd: home },
  );
  const manifest = join(profile, "NativeMessagingHosts", "dev.yaat.tab_bridge.json");
  if (process.platform !== "win32") expect(existsSync(manifest)).toBe(true);
  const child = spawn(process.execPath, [installed, "--installed"], {
    env,
    cwd: dir,
    stdio: "ignore",
  });
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const status = async () => {
    const res = await loopbackRequest(port, "/yaat/status", {
      headers: { authorization: "Bearer " + env.YAAT_BROWSER_TOKEN },
    });
    expect(res.status).toBe(200);
    return (JSON.parse(res.body.toString()) as BrowserBridgeStatus).state;
  };
  await expect.poll(status, { timeout: 4000 }).toBe("waiting_for_chrome");
  // Only discovery from the saved directory can reach this deliberately rejected upgrade.
  await using boundary = rejectingEndpoint();
  const chromePort = await listenOnLoopback(boundary);
  writeFileSync(join(profile, "DevToolsActivePort"), `${chromePort}\n/devtools/browser/profile\n`);
  await expect.poll(status, { timeout: 4000 }).toBe("approval_denied");
  const exit = once(child, "exit");
  child.kill("SIGINT");
  const result = await exit;
  // Windows terminates piped children without delivering a console Ctrl-C event.
  if (process.platform !== "win32") expect(result).toEqual([0, null]);
  execFileSync(process.execPath, [installed, "--installed", "--uninstall"], { env });
  expect(existsSync(manifest)).toBe(false);
  expect(existsSync(dir)).toBe(false);
}, 12000);

const bound = {
  YAAT_BROWSER_CLI: "/release/yaat-browser.mjs",
  YAAT_BROWSER_BRIDGE_URL: "http://127.0.0.1:9223",
  YAAT_BROWSER_BRIDGE_STATUS_URL: "http://127.0.0.1:9223/yaat/status",
};

it.each([
  ["codex", false, bound],
  ["codex", false, {}],
  ["pi", false, { YAAT_BROWSER_BRIDGE_ERROR: "bind_failed:9223:EADDRINUSE" }],
  ["pi", true, bound],
] as const)(
  "isolates browser settings at %s spawn (catalog only %s, settings %j)",
  async (backend, catalogOnly, settings) => {
    for (const key of BROWSER_BRIDGE_ENV_KEYS) vi.stubEnv(key, "stale");
    vi.stubEnv("YAAT_BROWSER_TOKEN", randomUUID());
    const sessionEnv = (): Record<string, string> => settings;
    let captured: NodeJS.ProcessEnv | undefined;
    function capture(env?: NodeJS.ProcessEnv): never {
      captured = env;
      throw new Error("captured spawn environment");
    }
    const cwd = testDirectory("browser-env-");
    if (backend === "codex") {
      CodexSession.hooks = { transport: (_, env) => capture(env) };
      const host = new LocalHost(
        "local",
        "Local",
        undefined,
        undefined,
        undefined,
        undefined,
        sessionEnv,
      );
      onTestFinished(() => host.close());
      await host.createSession("agent", { cwd, backend }).send("hi");
    } else {
      const pi = new PiSession(
        {
          cwd,
          backend,
          dataDir: cwd,
          piAgentDir: cwd,
          piSessionDir: join(cwd, "sessions"),
          piBridgeExtensionPath: resolve(__dirname, "../../src/session/pi.ts"),
        },
        { catalogOnly, sessionEnv, rpcFactory: ({ env }) => capture(env) },
      );
      onTestFinished(() => pi.dispose());
      await expect(pi.ensureStarted()).rejects.toThrow("captured spawn environment");
    }
    expect(captured).toBeDefined();
    expect(captured!.YAAT_BROWSER_TOKEN).toBeUndefined();
    for (const key of BROWSER_BRIDGE_ENV_KEYS)
      expect(captured![key]).toBe(catalogOnly ? undefined : sessionEnv()[key]);
  },
);

it("registers the session CLI and status variables in the managed skill", () => {
  const text = readFileSync(browserSkill(testDirectory("browser-skill-")), "utf8");
  expect(text).toContain("$YAAT_BROWSER_BRIDGE_STATUS_URL");
  expect(text).toContain("$YAAT_BROWSER_CLI");
  expect(text).toContain("YAAT_BROWSER_BRIDGE_ERROR");
});

it("refuses starting without [auth] on non-loopback hosts and keeps [auth] active on hot-reload", async () => {
  expect(isLoopbackHost("127.0.0.1")).toBe(true);
  expect(isLoopbackHost("127.0.0.2")).toBe(true);
  expect(isLoopbackHost("localhost")).toBe(true);
  expect(isLoopbackHost("::1")).toBe(true);
  expect(isLoopbackHost("[::1]")).toBe(true);
  expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
  expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
  expect(isLoopbackHost("0.0.0.0")).toBe(false);
  expect(isLoopbackHost("::")).toBe(false);
  expect(isLoopbackHost("192.168.1.10")).toBe(false);
  expect(isLoopbackHost("127.0.0.1.evil.test")).toBe(false);

  const noAuthBase = testDirectory("no-auth-bind-");
  writeFileSync(join(noAuthBase, "config.toml"), "[pi]\nenabled = false\n");
  vi.stubEnv("AGENT_TEAM_HOST", "0.0.0.0");
  expect(() => new Server(0, noAuthBase, noAuthBase)).toThrow(/non-loopback host 0\.0\.0\.0/);

  vi.stubEnv("AGENT_TEAM_HOST", "");
  const loopbackServer = new Server(0, noAuthBase, noAuthBase);
  onTestFinished(() => loopbackServer.close());
  const loopbackPort = await loopbackServer.listening;
  expect((await fetch(`http://127.0.0.1:${loopbackPort}/api/browser-bridge/status`)).status).toBe(
    200,
  );

  // Start bound to a non-loopback host with [auth], then remove [auth] on disk.
  const authBase = testDirectory("auth-reload-");
  const configFile = join(authBase, "config.toml");
  const writeConfig = (withAuth: boolean) =>
    writeFileSync(
      configFile,
      `[pi]
enabled = false
${
  withAuth
    ? `[auth]
username = "agent"
password = "secret-password"
session_secret = "0123456789abcdef0123456789abcdef"
`
    : ""
}`,
    );
  writeConfig(true);
  vi.stubEnv("AGENT_TEAM_HOST", "0.0.0.0");
  const authServer = new Server(0, authBase, authBase);
  onTestFinished(() => authServer.close());
  const authPort = await authServer.listening;
  expect((await fetch(`http://127.0.0.1:${authPort}/api/browser-bridge/status`)).status).toBe(401);

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  writeConfig(false);
  await expect
    .poll(
      () =>
        warn.mock.calls.some((args) =>
          String(args[0]).includes("Ignoring removal of [auth] in config.toml"),
        ),
      { timeout: 5000 },
    )
    .toBe(true);
  expect((await fetch(`http://127.0.0.1:${authPort}/api/browser-bridge/status`)).status).toBe(401);
}, 10000);
