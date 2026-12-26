import { createServer as httpServer } from "node:http";
import { channel } from "node:diagnostics_channel";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { listenOnLoopback } from "../unit/helpers/http-test-scenarios";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  symlinkSync,
  existsSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chromium } from "playwright";
import { it, expect, onTestFinished } from "vitest";

import { createBridgeServer, socketProbe } from "../../../scripts/browser-bridge.mjs";
import { BrowserBridgeController } from "../../src/server/browser-bridge";
import { loopbackRequest } from "../unit/helpers/loopback-request";
import { testDirectory } from "../unit/helpers/temp-directory";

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

function rpc(port: number, op: string, params: object = {}) {
  return loopbackRequest(port, "/yaat/rpc", {
    method: "POST",
    body: JSON.stringify({ op, params }),
  }).then(({ status, body }) => {
    const result = JSON.parse(body.toString()) as { data: unknown; error?: string };
    if (status !== 200) throw new Error(result.error);
    return result.data;
  });
}

it("keeps one approved connection and tab ownership across host restarts, then rediscovers a restarted Chrome", async () => {
  const userDataDir = testDirectory("chrome-");
  const token = randomUUID();
  const bridge = createBridgeServer({
    userDataDir,
    token,
    socketPath: join(userDataDir, "absent"),
  });
  const port = await bridge.listen();
  onTestFinished(() => bridge.close());
  const controller = new BrowserBridgeController({
    port: 0,
    http_endpoint: `http://127.0.0.1:${port}`,
    token,
  });
  await controller.start();
  onTestFinished(() => controller.close());
  const local = () => Number(new URL(controller.sessionEnv().YAAT_BROWSER_BRIDGE_URL).port);
  expect((await loopbackRequest(port, "/yaat/status")).status).toBe(401);
  for (const listener of [local(), port]) {
    for (const [key, value] of [
      ["host", "invalid.example"],
      ["origin", "null"],
    ]) {
      const headers = { authorization: "Bearer " + token, [key]: value };
      const reply = await loopbackRequest(listener, "/yaat/rpc", { method: "POST", headers });
      expect(reply.status).toBe(listener === port ? 401 : 403);
    }
    for (const route of ["/json/version", "/cdp"]) {
      expect(
        (
          await loopbackRequest(listener, route, {
            headers: {
              authorization: "Bearer " + token,
              connection: "Upgrade",
              upgrade: "websocket",
            },
          })
        ).status,
      ).toBe(404);
    }
  }
  await using site = httpServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.setHeader("content-security-policy", "script-src 'none'");
    setTimeout(
      () =>
        res.end(
          `<title>${req.url}</title><main style="height:5000px">News <a href="/news">link</a></main>`,
        ),
      req.url === "/owned" ? 500 : 0,
    );
  });
  const url = "http://127.0.0.1:" + (await listenOnLoopback(site));
  const launch = () =>
    chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      args: ["--remote-debugging-port=0"],
    });
  const opens = channel("undici:websocket:open");
  let count = 0;
  const opened = () => {
    count++;
  };
  opens.subscribe(opened);
  onTestFinished(() => {
    opens.unsubscribe(opened);
  });
  const context = await launch();
  const status = async () => (await controller.status()).state;
  try {
    const user = context.pages()[0];
    await user.goto(url + "/user");
    const foreground = await context.newPage();
    await foreground.goto(url + "/front");
    await expect.poll(status, { timeout: 5000 }).toBe("connected");
    const targets = async () =>
      (await rpc(local(), "bg.targets")) as { targetId: string; title: string; owned: boolean }[];
    // Playwright forces focus on every page, including background tabs.
    for (const page of [user, foreground]) {
      const session = await context.newCDPSession(page);
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    }
    expect(await user.evaluate(() => document.hasFocus())).toBe(false);
    expect(await foreground.evaluate(() => document.hasFocus())).toBe(true);
    const targetId = (await targets()).find((t) => t.title === "/user")!.targetId;
    expect(await rpc(local(), "bg.text", { targetId, links: true })).toMatchObject({
      title: "/user",
      links: [{ text: "link" }],
    });
    for (const op of ["bg.navigate", "bg.close"])
      await expect(rpc(local(), op, { targetId, url })).rejects.toThrow("not owned");
    for (const bad of ["file:///", "chrome://settings", "javascript:void(0)"])
      await expect(rpc(local(), "bg.open", { url: bad })).rejects.toThrow("HTTP");
    await expect(rpc(local(), "Browser.getVersion")).rejects.toThrow("Unsupported");
    const waiting = rpc(local(), "bg.wait", { targetId, selector: "#ready", timeoutMs: 4000 });
    await expect.poll(() => user.evaluate(() => document.hasFocus())).toBe(true);
    expect(
      await rpc(local(), "bg.eval", { targetId, expression: "Promise.resolve(document.title)" }),
    ).toBe("/user");
    expect(await user.evaluate(() => document.hasFocus())).toBe(true);
    await rpc(local(), "bg.eval", { targetId, expression: "document.body.id='ready'" });
    expect(await waiting).toMatchObject({ found: true });
    await expect(rpc(local(), "bg.scroll", { targetId, times: 100, delay: 10000 })).rejects.toThrow(
      "duration",
    );
    expect(await user.evaluate(() => scrollY)).toBe(0);
    await rpc(local(), "bg.scroll", { targetId, times: 1, delay: 10 });
    expect(await user.evaluate(() => scrollY)).toBeGreaterThan(0);
    const env = controller.sessionEnv();
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [env.YAAT_BROWSER_CLI, "open", url + "/owned", "--wait-selector", "main"],
      { env: { ...process.env, ...env } },
    );
    const owned = JSON.parse(stdout) as { targetId: string };
    expect(await foreground.evaluate(() => document.hasFocus())).toBe(true);
    await controller.close();
    await controller.start();
    expect(await targets()).toContainEqual(expect.objectContaining({ ...owned, owned: true }));
    expect(count).toBe(1);
    await rpc(local(), "bg.navigate", { ...owned, url: url + "/login" });
    await expect
      .poll(async () => (await targets()).find((t) => t.targetId === owned.targetId)?.title)
      .toBe("/login");
    await expect(rpc(local(), "bg.promote", owned)).rejects.toThrow("Unsupported");
    expect(await foreground.evaluate(() => document.hasFocus())).toBe(true);
    await rpc(local(), "bg.close", owned);
    await expect(rpc(local(), "bg.close", owned)).rejects.toThrow("not owned");
    expect(await targets()).not.toContainEqual(
      expect.objectContaining({ targetId: owned.targetId }),
    );
  } finally {
    await context.close();
  }
  await expect.poll(status).toBe("waiting_for_chrome");
  const next = await launch();
  try {
    await expect.poll(status, { timeout: 5000 }).toBe("connected");
    expect(count).toBe(2);
    await rpc(local(), "bg.open", { url });
    await expect.poll(() => next.pages().length).toBe(2);
    const firstOpen = next.waitForEvent("page");
    const inFlight = Promise.allSettled(
      Array.from({ length: 8 }, () => rpc(local(), "bg.open", { url })),
    );
    await firstOpen;
    await bridge.close();
    await inFlight;
    await expect.poll(() => next.pages().length, { timeout: 5000 }).toBe(1);
  } finally {
    await next.close();
  }
}, 30000);

it.skipIf(process.platform === "win32")(
  "installs the pinned extension, uses native messaging via a private socket, and uninstalls",
  async () => {
    const home = testDirectory("yb-");
    const bin = join(home, "bin");
    mkdirSync(bin);
    const env = {
      ...process.env,
      HOME: home,
      PATH: bin + ":" + process.env.PATH,
      YAAT_BROWSER_TOKEN: randomUUID(),
    };
    const script = join(__dirname, "../../../scripts/browser-bridge.mjs");
    const run = (...args: string[]) =>
      execFileSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
    run("--install", "--no-start", "--ssh", "devbox", "--remote-socket", "~/bridge.sock");
    const dir = join(home, ".local/share/yaat-browser-bridge");
    const extension = join(dir, "extension");
    const config = join(dir, "config.json");
    expect(readFileSync(config, "utf8")).not.toContain(env.YAAT_BROWSER_TOKEN);
    expect(lstatSync(config).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(dir, "browser-bridge.mjs")).mode & 0o777).toBe(0o700);
    const manifest = JSON.parse(readFileSync(join(extension, "manifest.json"), "utf8")) as {
      permissions: string[];
    };
    expect(manifest.permissions.sort()).toEqual(["nativeMessaging", "tabGroups", "tabs"]);
    const id = "bdcdneclpjeibmhfdlfbhnbfnhhcmfdl";
    const native = join(
      home,
      process.platform === "darwin"
        ? "Library/Application Support/Google/Chrome"
        : ".config/google-chrome",
      "NativeMessagingHosts",
    );
    const file = join(native, "dev.yaat.tab_bridge.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      allowed_origins: [`chrome-extension://${id}/`],
    });
    expect(existsSync(join(home, ".zshrc"))).toBe(false);
    expect(lstatSync(join(bin, "yaat-browser-bridge")).isSymbolicLink()).toBe(true);
    const profile = join(home, "profile");
    mkdirSync(profile);
    symlinkSync(native, join(profile, "NativeMessagingHosts"));
    const socketPath = join(home, ".local/state/yaat-browser-bridge/local.sock");
    const socket = join(home, "rpc.sock");
    const client = createBridgeServer({ userDataDir: join(native, ".."), socketPath });
    client.server.listen(socket);
    await once(client.server, "listening");
    onTestFinished(() => client.close());
    const relay = new BrowserBridgeController({ port: 0, socket });
    await relay.start();
    onTestFinished(() => relay.close());
    const { YAAT_BROWSER_BRIDGE_URL, YAAT_BROWSER_BRIDGE_STATUS_URL } = relay.sessionEnv();
    const port = Number(new URL(YAAT_BROWSER_BRIDGE_URL).port);
    const tabs = (op: string, p?: object) => rpc(port, "tabs." + op, p);
    const context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      env,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    try {
      await expect.poll(() => existsSync(socketPath), { timeout: 6000 }).toBe(true);
      expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
      expect(await tabs("ping")).toMatchObject({ reloadRequired: false });
      expect(await (await fetch(YAAT_BROWSER_BRIDGE_STATUS_URL)).json()).toMatchObject({
        configured: true,
        port,
        transport: "socket",
        state: "waiting_for_chrome",
        tabs: { state: "connected" },
      });
      expect(await tabs("groups")).toEqual([]);
      const different = createBridgeServer({ userDataDir: join(home, "different"), socketPath });
      try {
        await expect(rpc(await different.listen(), "tabs.list")).rejects.toThrow(
          "another Chrome profile",
        );
      } finally {
        await different.close();
      }
      const worker = context
        .serviceWorkers()
        .find((w) => w.url() === `chrome-extension://${id}/background.js`)!;
      const pinned = await worker.evaluate<{ id: number }>(
        "chrome.tabs.create({active:false,pinned:true})",
      );
      const list = async () =>
        (await tabs("list")) as { id: number; active: boolean; pinned: boolean }[];
      const active = (await list()).find((t) => t.active)!;
      expect(active).not.toHaveProperty("incognito");
      const tab = (await tabs("open", { url: "http://127.0.0.1:1/", active: true })) as {
        id: number;
        active: boolean;
      };
      expect(tab.active).toBe(false);
      expect(
        await tabs("close", { tabIds: [active.id, pinned.id, tab.id], olderThanDays: 1 }),
      ).toMatchObject({
        closed: [],
        skipped: [
          { id: active.id, reason: "active" },
          { id: pinned.id, reason: "pinned" },
          { id: tab.id, reason: "age" },
        ],
      });
      expect(await tabs("close", { tabIds: [tab.id] })).toMatchObject({ closed: [tab.id] });
      const remaining = await list();
      expect(remaining.find((t) => t.id === pinned.id)?.pinned).toBe(true);
      expect(remaining.some((t) => t.id === tab.id)).toBe(false);
    } finally {
      await context.close();
    }
    await expect.poll(() => existsSync(socketPath)).toBe(false);
    run("--uninstall");
    for (const f of [file, dir, join(bin, "yaat-browser-bridge")])
      expect(existsSync(f)).toBe(false);
  },
  20000,
);

it("holds a single Chrome upgrade across concurrent requests and stays idle after denial", async () => {
  const userDataDir = testDirectory("approval-");
  const boundary = httpServer();
  const attempts: Duplex[] = [];
  boundary.on("upgrade", (_, socket) => {
    attempts.push(socket);
  });
  const port = await listenOnLoopback(boundary);
  writeFileSync(join(userDataDir, "DevToolsActivePort"), `${port}\n/devtools/browser/approval`);
  const client = createBridgeServer({ userDataDir, socketPath: join(userDataDir, "absent") });
  onTestFinished(async () => {
    await client.close();
    for (const socket of attempts) socket.destroy();
    boundary.close();
  });
  const local = await client.listen();
  const state = async () =>
    ((await (await fetch(`http://127.0.0.1:${local}/yaat/status`)).json()) as { state: string })
      .state;
  const poll = async (expected: string) => expect(await state()).toBe(expected);
  const duringApproval = () =>
    Promise.all(
      Array.from({ length: 3 }, async () => {
        await Promise.all([
          poll("waiting_for_approval"),
          expect(rpc(local, "bg.targets")).rejects.toThrow("waiting_for_approval"),
        ]);
      }),
    );
  await expect.poll(() => attempts.length).toBe(1);
  await duringApproval();
  await delay(1200);
  await duringApproval();
  expect(attempts).toHaveLength(1);

  attempts[0].end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  await expect.poll(state).toBe("approval_denied");
  await delay(1200);
  await poll("approval_denied");
  expect(attempts).toHaveLength(1);

  await expect(rpc(local, "bg.targets")).rejects.toThrow("waiting_for_approval");
  await expect.poll(() => attempts.length).toBe(2);
  await duringApproval();
  expect(attempts).toHaveLength(2);
});
