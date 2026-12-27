import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { Server } from "../../src/server/server";
import { listenOnLoopback } from "./helpers/http-test-scenarios";
import { startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("serves the UI socket when another process owns the browser bridge port", async () => {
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
  const status = await fetch(`http://127.0.0.1:${client.port}/api/browser-bridge/status`);
  expect(await status.json()).toMatchObject({
    state: "bind_failed",
    configuredPort: port,
    bindError: { code: "EADDRINUSE" },
  });
});

it("refuses starting without [auth] on non-loopback hosts and keeps [auth] active on hot-reload", async () => {
  const noAuthBase = testDirectory("no-auth-bind-");
  writeFileSync(join(noAuthBase, "config.toml"), "[pi]\nenabled = false\n");
  vi.stubEnv("AGENT_TEAM_HOST", "0.0.0.0");
  expect(() => new Server(0, noAuthBase, noAuthBase)).toThrow(/non-loopback host 0\.0\.0\.0/);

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
