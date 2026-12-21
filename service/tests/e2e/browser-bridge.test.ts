import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright";
import { it, expect, onTestFinished } from "vitest";
import {
  createBridgeServer,
  readDevToolsActivePort,
  socketProbe,
} from "../../../scripts/browser-bridge.mjs";
import { startBrowserBridge } from "../../src/server/browser-bridge";
import { loopbackRequest } from "../unit/helpers/loopback-request";
import { testDirectory } from "../unit/helpers/temp-directory";

it("rediscovers Chromium after rotation and keeps the forwarded credential off the CDP client", async () => {
  const userDataDir = testDirectory("cdp-");
  const token = randomUUID();
  const bridge = createBridgeServer({ userDataDir, token });
  const port = await bridge.listen();
  onTestFinished(() => bridge.close());
  const tcp = await startBrowserBridge({
    port: 0,
    ws_endpoint: `ws://127.0.0.1:${port}/cdp`,
    token,
  });
  onTestFinished(() => tcp.close());
  const version = (port: number, headers?: HeadersInit) =>
    fetch(`http://127.0.0.1:${port}/json/version`, { headers });
  expect((await version(port)).status).toBe(401);
  expect((await version(tcp.port)).status).toBe(503);
  expect((await version(tcp.port, { Origin: "https://example.org" })).status).toBe(403);

  for (const listener of [port, tcp.port]) {
    const status = async (host: string) =>
      (
        await loopbackRequest(listener, "/json/version", {
          headers: { host, authorization: "Bearer " + token },
        })
      ).status;
    expect(await status("[::1]:1234")).toBe(503);
    expect(await status("localhost.example.org")).toBe(listener === port ? 401 : 403);
  }

  const listeners = [tcp];
  if (process.platform !== "win32") {
    const socket = join(userDataDir, "cdp.sock");
    const unix = createBridgeServer({ userDataDir });
    unix.server.listen(socket);
    await once(unix.server, "listening");
    onTestFinished(() => unix.close());
    const local = await startBrowserBridge({ port: 0, socket });
    listeners.push(local);
    onTestFinished(() => local.close());
  }
  let previous;
  for (const title of ["first", "second"]) {
    const context = await chromium.launchPersistentContext(userDataDir, {
      args: ["--remote-debugging-port=0"],
    });
    try {
      const page = context.pages()[0];
      await page.setContent(`<title>${title}</title>`);
      const { wsPath } = readDevToolsActivePort(userDataDir);
      expect(wsPath).not.toBe(previous);
      previous = wsPath;
      for (const local of listeners) {
        expect(await (await version(local.port)).json()).toMatchObject({
          webSocketDebuggerUrl: `ws://127.0.0.1:${local.port}/cdp`,
        });
        const attached = await chromium.connectOverCDP(`http://127.0.0.1:${local.port}`, {
          timeout: 5000,
        });
        try {
          expect(await attached.contexts()[0].pages()[0].title()).toBe(title);
        } finally {
          await attached.close();
        }
      }
    } finally {
      await context.close();
    }
  }
}, 30000);

it.skipIf(process.platform === "win32")(
  "only unlinks a refused Unix socket during SSH recovery",
  async () => {
    const dir = testDirectory("cdp-");
    const file = join(dir, "cdp.sock");
    const check = () =>
      spawnSync(process.execPath, ["--input-type=module", "-", file], {
        input: socketProbe,
        timeout: 3000,
      }).status;
    const listener = createServer().listen(file);
    await once(listener, "listening");
    try {
      const before = lstatSync(file);
      expect(check()).toBe(1);
      expect(lstatSync(file).ino).toBe(before.ino);
    } finally {
      listener.close();
    }
    const stale = spawnSync(
      process.execPath,
      [
        "-e",
        'require("node:net").createServer().listen(process.argv[1],()=>process.exit(0))',
        file,
      ],
      { timeout: 3000 },
    );
    expect(stale.status).toBe(0);
    expect(lstatSync(file).isSocket()).toBe(true);
    expect(check()).toBe(0);
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "reserved");
    expect(check()).toBe(1);
    expect(lstatSync(file).isFile()).toBe(true);
  },
);
