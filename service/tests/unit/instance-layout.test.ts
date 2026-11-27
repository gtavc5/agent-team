import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createECDH } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket from "ws";
import { waitForState } from "../e2e/pilot-assertions";
import { lifecycleWriter } from "../../src/usage/lifecycle";
import { recordJourney } from "../../src/usage/ledger";
import { saveCachedCommands } from "../../src/workspace/state";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { checkoutGitEnv } from "./helpers/checkout-git";
import { inventory, migrateArgs, modeOf, read, seedFile } from "./helpers/migrate-instance";
import { watchClient } from "./helpers/seeded-server";
// @ts-expect-error The standalone deploy controller is plain JavaScript.
import { controlRequest as request } from "../../../scripts/deploy-controller.mjs";
const controlRequest = request as (
  base: string,
  command: { cmd: "status" },
  timeout: number,
) => Promise<unknown>;

const containing = (fields: object) =>
  expect.objectContaining(fields) as { asymmetricMatch(item: unknown): boolean };
const windows = process.platform === "win32";
const model = "openai-codex/gpt-6.2-astra";
const preload = pathToFileURL(join(__dirname, "fixtures/foreground-preload.mjs")).href;
const serverArgs = ["--import", preload, "dist/server.js"];
const jsonFile = (file: string): unknown => JSON.parse(read(file));
const sidecars = (file: string) => [`${file}-wal`, `${file}-shm`];
const sqliteFiles = (file: string) => [file, ...sidecars(file)];
let scratch: string;

beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(join(windows ? tmpdir() : "/tmp", "yl-")));
  execFileSync(process.execPath, ["esbuild.mjs"], {
    cwd: resolve(__dirname, "../.."),
    env: { ...process.env, YAAT_BUILD_OUT_DIR: join(scratch, "dist") },
    timeout: 10_000,
  });
}, 15_000);

afterAll(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

function sandbox(name: string) {
  const home = join(scratch, `${name}-home`);
  const repo = join(scratch, name);
  for (const dir of [home, repo]) fs.mkdirSync(dir);
  const userDirs = ["LOCALAPPDATA", "APPDATA", "TMPDIR", "TEMP", "TMP"];
  const xdg = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"];
  const env: NodeJS.ProcessEnv = {
    ...checkoutGitEnv(home),
    ...Object.fromEntries([...userDirs, ...xdg].map((key) => [key, home])),
    AGENT_TEAM_HOST: "127.0.0.1",
    AGENT_TEAM_PORT: "0",
    YAAT_PI_BIN: process.execPath,
    VITEST: "1", // The real Codex transport refuses to run under Vitest.
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env });
  git("init", "--quiet", "--template=");
  fs.writeFileSync(join(repo, "tracked.txt"), "workspace content\n");
  git("add", "tracked.txt");
  fs.cpSync(join(scratch, "dist"), join(repo, "dist"), { recursive: true });
  return { home, repo, env };
}

function instanceDir(mode: string, repo: string, env: NodeJS.ProcessEnv) {
  return mode === "explicit" ? (env.AGENT_TEAM_BASE_DIR = `${repo} instance`) : join(repo, ".yaat");
}

function onlyEntry(dir: string) {
  const files = fs.readdirSync(dir);
  expect(files, dir).toHaveLength(1);
  return files[0];
}

function privateTree(root: string) {
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  for (const file of [root, ...entries.map((entry) => join(entry.parentPath, entry.name))]) {
    const info = fs.lstatSync(file);
    expect(info.isDirectory() || info.isFile() || info.isSocket(), file).toBe(true);
    if (!windows) expect(info.mode & 0o777, file).toBe(info.isDirectory() ? 0o700 : 0o600);
  }
}

function dbCount(file: string, table: "observations" | "lifecycle") {
  if (!fs.existsSync(file)) return 0;
  using db = new DatabaseSync(file, { readOnly: true, timeout: 500 });
  return Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
}

it.each(["foreground", "explicit"])(
  "confines all instance writers in %s mode",
  async (mode) => {
    const { home, repo, env } = sandbox(mode);
    const before = inventory(repo);
    const rootsBefore = fs.readdirSync(repo).sort();
    const base = instanceDir(mode, repo, env);
    const at = (...parts: string[]) => join(base, ...parts);
    env.YAAT_TEST_INSTANCE = base;
    const installed = mode === "explicit" && !windows;
    if (installed)
      Object.assign(env, { AGENT_TEAM_INSTALLED_REPO: repo, YAAT_SERVICE_LABEL: "layout-gate" });
    const upstream = createServer((_req, res) => res.end("{}"));
    const upstreamPort = await listenOnLoopback(upstream);
    fs.mkdirSync(base, { mode: 0o755 });
    seedFile(
      at("config.toml"),
      `[pi]\noffline = true\n[pi.acp.proxy]\nupstream_url = "http://127.0.0.1:${upstreamPort}"\nport = 0\n[telemetry]\nenabled = true\n[workspace]\narchive_after_days = 0\n`,
    );
    const child = spawn(process.execPath, serverArgs, { cwd: repo, env });
    const done = once(child, "close");
    void done.catch(() => {});
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
    let ws: WebSocket | undefined;
    let successful = false;
    try {
      const listener = () => /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      const origin = (await waitForState("foreground http listener", listener, Boolean))!;
      async function api(path: string, status: number, init?: RequestInit) {
        const response = await fetch(origin + path, { ...init, signal: AbortSignal.timeout(3000) });
        const text = await response.text();
        expect(response.status, `${path}: ${text}`).toBe(status);
        return text ? (JSON.parse(text) as unknown) : undefined;
      }
      const post = (path: string, status: number, body: unknown) =>
        api(path, status, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const upload = (await api("/upload", 200, {
        method: "POST",
        headers: { "x-filename": "layout.png" },
        body: "offline bytes",
      })) as { url: string };
      const debug = (await post("/debug/snapshot", 200, { offline: true })) as { path: string };
      await post("/api/telemetry", 204, {
        tab_run_id: "a".repeat(32),
        events: [{ ts: Date.now(), layout: "wide", action: "chat.send", outcome: "trigger" }],
      });
      await api("/api/push/public-key", 200);

      ws = new WebSocket(origin.replace("http:", "ws:"));
      ws.on("error", (error) => {
        output += `WebSocket: ${error.message}\n`;
      });
      const { frames, send } = await watchClient(ws, async (ready, label) => {
        await waitForState(label, ready, Boolean);
      });
      const frame = async (type: string, fields = {}) => {
        const expected = containing({ type, ...fields });
        return (await waitForState(
          type,
          () => frames.find((item) => expected.asymmetricMatch(item)),
          Boolean,
        ))!;
      };
      const name = "offline workspace";
      send({ type: "create_workspace", name, path: repo });
      const created = await frame("workspace_created", {
        workspace: containing({ name }),
      });
      const { id: workspaceId } = created.workspace as { id: string };
      const action = (type: string, data = {}) => send({ type, workspaceId, ...data });
      const display = { name: "Offline Pi", avatar: "P", color: "#112233" };
      action("add_agent", { ...display, model, effort: "high" });
      const { agent } = await frame("agent_added", { workspaceId });
      const { id: target } = agent as { id: string };
      action("open_workspace");
      const content = "offline layout turn";
      action("send_message", { target, content, requestId: "layout" });
      await frame("send_receipt");
      await frame("message_done", { workspaceId, status: "done", content: "xxxxx" });
      await frame("agent_idle", { workspaceId });

      await waitForState(
        "Pi produced a usage observation and lifecycle marks",
        () => ({
          usage: dbCount(at("state/usage.sqlite"), "observations"),
          lifecycle: dbCount(at("state/lifecycle.sqlite"), "lifecycle"),
          output,
        }),
        ({ usage, lifecycle }) => usage > 0 && lifecycle > 0,
      );
      const p256dh = createECDH("prime256v1").generateKeys().toString("base64url");
      // Numeric public address bypasses DNS. Subscribe after the reply; unsubscribe
      // immediately to exercise both writes without ever attempting push delivery.
      const endpoint = "https://93.184.215.14/offline";
      const keys = { p256dh, auth: Buffer.alloc(16).toString("base64url") };
      await post("/api/push/subscribe", 200, { endpoint, keys });
      const subscriptions = at("state/push/subscriptions.json");
      expect(jsonFile(subscriptions)).toMatchObject([{ endpoint }]);
      await post("/api/push/unsubscribe", 200, { endpoint });
      expect(jsonFile(subscriptions)).toEqual([]);

      const projectId = onlyEntry(at("projects"));
      expect(jsonFile(at("projects", projectId, "project.json"))).toMatchObject({ id: projectId });
      expect(await api(`/api/file?project=${projectId}&path=tracked.txt`, 200)).toMatchObject({
        content: "workspace content\n",
        ref: "tracked.txt",
      });
      expect(read(at("state/uploads", basename(upload.url)))).toBe("offline bytes");
      expect(read(at("logs/debug", basename(debug.path)))).toBe('{"offline":true}');
      const nativeLogs = at("logs/pi-sessions", workspaceId);
      const sessionFile = join(nativeLogs, onlyEntry(nativeLogs));
      expect(read(sessionFile)).toContain(content);
      if (!windows)
        await waitForState(
          "managed Pi log is chmodded after the native write",
          () => modeOf(sessionFile),
          (mode) => mode === 0o600,
        );
      const files = [
        `cache/workspaces/${workspaceId}.json`,
        ...sqliteFiles("cache/history.db"),
        ...sqliteFiles("cache/history-index.db"),
        "cache/index.json",
        ...sqliteFiles("state/telemetry.db"),
        "state/push/vapid.json",
        "state/push/subscriptions.json",
        "state/pi-home/settings.json",
        `logs/workspaces/${workspaceId}/stream.jsonl`,
        "logs/ccpa-proxy-metrics.jsonl",
      ];
      await waitForState(
        "foreground writer artifacts",
        () => files.filter((file) => !fs.existsSync(at(file))),
        (missing) => missing.length === 0,
      );
      for (const file of files) expect(fs.lstatSync(at(file)).isFile(), file).toBe(true);
      if (installed) {
        const socket = at("run/deploy.sock");
        await waitForState("deploy control socket", () => fs.existsSync(socket), Boolean);
        expect(fs.lstatSync(socket).isSocket()).toBe(true);
        expect(await controlRequest(base, { cmd: "status" }, 3000)).toMatchObject({
          pid: child.pid,
          baseDir: base,
          releaseId: "legacy",
          sealed: false,
        });
      }
      const roots = ["cache", "config.toml", "logs", "projects", "state"];
      if (installed) roots.push("run");
      expect(fs.readdirSync(base).sort()).toEqual(roots.sort());
      privateTree(base);
      if (windows && mode === "foreground") {
        const offline = fs.mkdtempSync(join(scratch, "offline-"));
        const probe = spawnSync(process.execPath, migrateArgs(join(offline, "instance"), offline), {
          encoding: "utf8",
          timeout: 12_000,
        });
        expect(probe.status, probe.stderr).toBe(1);
        expect(probe.stderr).toContain(`YAAT process ${child.pid} may be using this layout`);
        expect(fs.readdirSync(offline)).toEqual([]);
      }
      successful = true;
    } catch (cause) {
      throw new Error(`YAAT ${mode} child output:\n${output}`, { cause });
    } finally {
      ws?.terminate();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      upstream.closeAllConnections();
      try {
        const exited = await Promise.race([done, delay(3000, undefined, { ref: false })]);
        if (!exited) {
          child.kill("SIGKILL");
          await done;
          if (successful) throw new Error(`YAAT did not stop on SIGTERM:\n${output}`);
        } else if (successful && !windows) expect(exited, output).toEqual([0, null]);
      } finally {
        await closeLoopback(upstream);
      }
    }
    expect(fs.readdirSync(repo).sort()).toEqual(
      [...rootsBefore, ...(mode === "foreground" ? [".yaat"] : [])].sort(),
    );
    expect(inventory(repo, mode === "foreground" ? "outside-instance" : "repo")).toEqual(before);
    expect(fs.readdirSync(home)).toEqual([]);
  },
  windows ? 35_000 : 25_000,
);

it.each([
  { mode: "foreground", kind: "missing" },
  { mode: "foreground", kind: "invalid" },
  { mode: "foreground", kind: "legacy" },
  { mode: "explicit", kind: "missing" },
  { mode: "explicit", kind: "invalid" },
])("fails before any $mode writes for $kind config", ({ mode, kind }) => {
  const { home, repo, env } = sandbox(`${mode}-${kind}`);
  const base = instanceDir(mode, repo, env);
  if (kind === "invalid") {
    seedFile(join(base, "config.toml"), "[broken\n");
  } else if (kind === "legacy") {
    // A root-level file must not be accepted as implicit config.
    fs.writeFileSync(join(repo, "config.toml"), "[telemetry]\nenabled = true\n");
  }
  const instance = () => (fs.existsSync(base) ? inventory(base) : null);
  const before = inventory(repo);
  const baseBefore = instance();
  const options = { cwd: repo, env, timeout: 4_000 };
  const result = spawnSync(process.execPath, serverArgs, { ...options, encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
  expect(result.stderr).toContain("config.toml");
  if (kind === "legacy") expect(result.stderr).toContain("migrate-layout --apply");
  expect(result.stdout).not.toContain("server listening");
  expect(inventory(repo)).toEqual(before);
  expect(instance()).toEqual(baseBefore);
  expect(fs.readdirSync(home)).toEqual([]);
});

it("keeps the command cache and both SQLite lock fallbacks in the instance", () => {
  const { repo } = sandbox("fallback");
  const before = inventory(repo);
  const base = join(repo, ".yaat");
  saveCachedCommands(base, [{ name: "fixture", description: "offline command", argumentHint: "" }]);
  const mark = {
    turnId: "turn",
    stepId: "step",
    kind: "user",
    marker: "stepStart",
    at: 1,
  } as const;
  const workspaceId = "fixture";
  const writeLifecycle = lifecycleWriter({ dataDir: base, workspaceId }, "pi", () => "session")!;
  const journey = {
    id: "first",
    source: "pi",
    sessionId: "session",
    workspaceId,
    timestamp: 1,
    kind: "tool",
    name: "offline tool",
  } as const;
  writeLifecycle(mark);
  recordJourney(base, journey);
  const state = join(base, "state");
  using usage = new DatabaseSync(join(state, "usage.sqlite"));
  using lifecycle = new DatabaseSync(join(state, "lifecycle.sqlite"));
  usage.exec("BEGIN IMMEDIATE");
  lifecycle.exec("BEGIN IMMEDIATE");
  recordJourney(base, { ...journey, id: "blocked" });
  writeLifecycle({ ...mark, marker: "stepEnd" });
  for (const [pending, fact] of [
    ["usage-pending", { id: "blocked" }],
    [`lifecycle-pending/${Buffer.from(workspaceId).toString("base64url")}`, { marker: "stepEnd" }],
  ] as const) {
    const dir = join(state, pending);
    expect(jsonFile(join(dir, onlyEntry(dir)))).toMatchObject(fact);
  }
  expect(jsonFile(join(base, "cache/commands.json"))).toMatchObject({
    commands: [{ name: "fixture" }],
  });
  for (const file of ["usage.sqlite", "lifecycle.sqlite"].flatMap(sidecars))
    expect(fs.lstatSync(join(state, file)).isFile()).toBe(true);
  privateTree(base);
  expect(inventory(repo, "outside-instance")).toEqual(before);
});
