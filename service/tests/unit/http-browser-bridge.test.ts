import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { browserTargets, shellQuoteRemotePath } from "../../../scripts/browser-bridge.mjs";
import { BrowserBridgeController } from "../../src/server/browser-bridge";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

const exec = promisify(execFile);
const script = join(__dirname, "../../../scripts/browser-bridge.mjs");

it("locates Chrome and Edge User Data directories on Windows, macOS, and Linux", () => {
  const home = "/home/test";
  const winHome = String.raw`C:\Users\Test`;
  const windows = browserTargets("win32", winHome, { LOCALAPPDATA: String.raw`D:\Local` });
  expect(windows.map((target) => target.userDataDir)).toEqual(
    [
      "Google/Chrome",
      "Google/Chrome Beta",
      "Google/Chrome Dev",
      "Google/Chrome SxS",
      "Microsoft/Edge",
      "Microsoft/Edge Beta",
      "Microsoft/Edge Dev",
      "Microsoft/Edge SxS",
    ].map((dir) => `D:\\Local\\${dir.replace("/", "\\")}\\User Data`),
  );
  const mac = browserTargets("darwin", home, {});
  expect(mac.map((target) => target.userDataDir)).toEqual(
    ["Google/Chrome", "Microsoft Edge"].flatMap((dir) =>
      ["", " Beta", " Dev", " Canary"].map(
        (suffix) => `${home}/Library/Application Support/${dir}${suffix}`,
      ),
    ),
  );
  const linux = browserTargets("linux", home, {});
  expect(linux.map((target) => target.userDataDir)).toEqual(
    [
      "google-chrome",
      "google-chrome-beta",
      "google-chrome-unstable",
      "google-chrome-canary",
      "microsoft-edge",
      "microsoft-edge-beta",
      "microsoft-edge-dev",
    ].map((dir) => `${home}/.config/${dir}`),
  );
});

function bridgeCli() {
  const home = testDirectory("yaat-bridge-");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    CHROME_CONFIG_HOME: "",
    PATH: "", // The installer must not link its launcher into the host's PATH.
  };
  const run = (...args: string[]) =>
    exec(process.execPath, [script, ...args], { env, timeout: 5000 });
  const install = (...args: string[]) => run("--install", "--no-start", ...args);
  const config = join(home, ".local", "share", "yaat-browser-bridge", "config.json");
  const targets = browserTargets(process.platform, home, env);
  return {
    home,
    run,
    install,
    config,
    saved: (): unknown => JSON.parse(readFileSync(config, "utf8")),
    chrome: targets.find((target) => target.browser === "chrome" && target.channel === "stable")!,
    edge: targets.find((target) => target.browser === "edge" && target.channel === "beta")!,
  };
}

function publishPort(userDataDir: string, port: number) {
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(join(userDataDir, "DevToolsActivePort"), `${port}\n/devtools/browser/test\n`);
}

it("exits without installing when only a stale DevTools port is present", async () => {
  const cli = bridgeCli();
  const closed = createServer();
  const stalePort = await listenOnLoopback(closed);
  await closeLoopback(closed);
  publishPort(cli.chrome.userDataDir, stalePort);
  await expect(cli.install()).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("No active Chrome or Edge DevTools endpoint") as unknown,
  });
  expect(existsSync(cli.config)).toBe(false);
});

it("selects a lone Edge or Chrome, rejects ambiguity, and lets a channel narrow discovery", async () => {
  const cli = bridgeCli();
  await using edge = createServer((socket) => socket.end());
  await using chrome = createServer((socket) => socket.end());
  const edgePort = await listenOnLoopback(edge);
  const chromePort = await listenOnLoopback(chrome);
  publishPort(cli.edge.userDataDir, edgePort);
  expect((await cli.install()).stdout).toContain(
    `Auto-selected Microsoft Edge (beta): ${cli.edge.userDataDir} (127.0.0.1:${edgePort})`,
  );
  expect(cli.saved()).toMatchObject({ browser: "edge", userDataDir: cli.edge.userDataDir });
  publishPort(cli.chrome.userDataDir, chromePort);
  const error = await cli.install().catch((err: unknown) => err);
  expect(error).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Multiple active browsers") as unknown,
  });
  expect(error).toHaveProperty(
    "stderr",
    expect.stringContaining(
      `Microsoft Edge (beta): ${cli.edge.userDataDir} (127.0.0.1:${edgePort})`,
    ),
  );
  expect(error).toHaveProperty(
    "stderr",
    expect.stringContaining(
      `Google Chrome (stable): ${cli.chrome.userDataDir} (127.0.0.1:${chromePort})`,
    ),
  );
  expect((await cli.install("--channel", "beta")).stdout).toContain(
    "Auto-selected Microsoft Edge (beta)",
  );
  await closeLoopback(edge);
  expect((await cli.install()).stdout).toContain("Auto-selected Google Chrome (stable)");
  expect(cli.saved()).toMatchObject({ browser: "chrome", userDataDir: cli.chrome.userDataDir });
});

it("persists an explicit offline Edge target and lets an explicit directory override --installed in either order", async () => {
  const cli = bridgeCli();
  const dir = join(cli.home, "Custom Profile");
  const { stdout } = await cli.install("--browser", "edge", "--channel", "beta");
  expect(stdout).toContain("edge://inspect/#remote-debugging");
  expect(cli.saved()).toMatchObject({ browser: "edge", userDataDir: cli.edge.userDataDir });
  if (process.platform !== "win32") {
    expect(stdout).toContain("edge://extensions");
    expect(
      existsSync(join(cli.edge.userDataDir, "NativeMessagingHosts", "dev.yaat.tab_bridge.json")),
    ).toBe(true);
  }
  await cli.install("--installed");
  expect(cli.saved()).toMatchObject({ browser: "edge", userDataDir: cli.edge.userDataDir });
  expect((await cli.install("--user-data-dir", dir, "--installed")).stdout).toContain(
    "chrome://inspect/#remote-debugging or edge://inspect/#remote-debugging",
  );
  expect(cli.saved()).toMatchObject({ userDataDir: dir });
  expect(cli.saved()).not.toHaveProperty("browser");
  await cli.install("--installed", "--user-data-dir", cli.chrome.userDataDir);
  expect(cli.saved()).toMatchObject({ browser: "chrome", userDataDir: cli.chrome.userDataDir });
});

it.each<[string[], string]>([
  [["--browser", "firefox"], "Unknown browser: firefox"],
  [["--channel", "nightly"], "Unknown channel: nightly"],
  [["--browser", "--installed"], "Missing value for --browser"],
  [
    ["--user-data-dir", "custom", "--channel", "beta"],
    "--channel cannot be combined with --user-data-dir",
  ],
])("rejects invalid selection arguments %j", async (args, message) => {
  await expect(bridgeCli().install(...args)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(message) as unknown,
  });
});

it.skipIf(process.platform === "win32")(
  "quotes remote Unix socket paths literally and expands only the home prefix",
  async () => {
    const literal = "browser 雪/owner's $(printf expanded)/../bridge.sock";
    const base = "/home/remote user'";
    const quote = async (value: string) =>
      (
        await exec("/bin/sh", ["-c", `printf '%s' ${shellQuoteRemotePath(value)}`], {
          env: { HOME: base },
          timeout: 5000,
        })
      ).stdout;
    expect(await quote(`/${literal}`)).toBe(`/${literal}`);
    expect(await quote(`~/${literal}`)).toBe(`${base}/${literal}`);
    for (const invalid of ["", "relative.sock", "~other/bridge.sock", "/a\u0000b", "/a\nb"])
      expect(() => shellQuoteRemotePath(invalid)).toThrow(/remote socket path/);
  },
);

it("streams browser RPC responses large enough for a 16 MiB image", async () => {
  const bytes = 16 * 1024 * 1024;
  const response = JSON.stringify({
    data: { bytes, base64: Buffer.alloc(bytes).toString("base64") },
  });
  await using remote = createHttpServer((req, res) => {
    req.resume();
    res.end(response);
  });
  const port = await listenOnLoopback(remote);
  const controller = new BrowserBridgeController({
    port: 0,
    http_endpoint: `http://127.0.0.1:${port}`,
  });
  await using _relay = { [Symbol.asyncDispose]: () => controller.close() };
  await controller.start();
  const reply = await fetch(`${controller.sessionEnv().YAAT_BROWSER_BRIDGE_URL}/yaat/rpc`, {
    method: "POST",
    body: JSON.stringify({ op: "bg.screenshot" }),
  });
  expect(reply.status).toBe(200);
  const body = await reply.text();
  expect(body.length).toBe(response.length);
  expect(body === response).toBe(true);
});

it("refuses native host startup without a selected profile", async () => {
  await expect(bridgeCli().run("--native-host")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      process.platform === "win32"
        ? "Native tab management requires macOS or Linux"
        : "--native-host requires a profile ID",
    ) as unknown,
  });
});
