import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createECDH, createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import WebSocket from "ws";
import { waitForState } from "../e2e/pilot-assertions";
import { lifecycleWriter } from "../../src/usage/lifecycle";
import { recordJourney } from "../../src/usage/ledger";
import { saveCachedCommands } from "../../src/workspace/state";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";

const windows = process.platform === "win32";
const model = "openai-codex/gpt-6.2-astra";
const serverArgs = [
  "--import",
  join(__dirname, "fixtures/foreground-preload.mjs"),
  "dist/server.js",
];
const read = (file: string) => fs.readFileSync(file, "utf8");
const jsonFile = (file: string): unknown => JSON.parse(read(file));
const sqliteFiles = (file: string) => [file, `${file}-wal`, `${file}-shm`];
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
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    APPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    AGENT_TEAM_HOST: "127.0.0.1",
    AGENT_TEAM_PORT: "0",
    YAAT_PI_BIN: process.execPath,
    VITEST: "1", // The real Codex transport refuses to run under Vitest.
  };
  execFileSync("git", ["init", "--quiet", "--template="], { cwd: repo, env });
  fs.writeFileSync(join(repo, "tracked.txt"), "workspace content\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd: repo, env });
  fs.cpSync(join(scratch, "dist"), join(repo, "dist"), { recursive: true });
  return { home, repo, env };
}

function instanceDir(mode: string, repo: string, env: NodeJS.ProcessEnv) {
  return mode === "explicit" ? (env.AGENT_TEAM_BASE_DIR = `${repo} instance`) : join(repo, ".yaat");
}

function inventory(root: string, excludeInstance = false) {
  const entries: Record<string, string> = {};
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const key = relative(root, file).split(sep).join("/");
    if (excludeInstance && (key === ".yaat" || key.startsWith(".yaat/"))) continue;
    const content = entry.isFile()
      ? createHash("sha256").update(fs.readFileSync(file)).digest("hex")
      : entry.isSymbolicLink()
        ? fs.readlinkSync(file)
        : "";
    entries[key] = `${fs.lstatSync(file).mode}:${content}`;
  }
  return entries;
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

async function controlStatus(file: string): Promise<unknown> {
  const socket = createConnection(file);
  socket.setTimeout(3000, () => socket.destroy(new Error("Deploy control timed out")));
  try {
    await once(socket, "connect");
    socket.write('{"cmd":"status"}\n');
    let response = "";
    for await (const chunk of socket.setEncoding("utf8")) response += chunk;
    return JSON.parse(response);
  } finally {
    socket.destroy();
  }
}

it.each(["foreground", "explicit"])(
  "confines all instance writers in %s mode",
  async (mode) => {
    const { home, repo, env } = sandbox(mode);
    const before = inventory(repo);
    const rootsBefore = fs.readdirSync(repo).sort();
    const base = instanceDir(mode, repo, env);
    env.YAAT_TEST_INSTANCE = base;
    const installed = mode === "explicit" && !windows;
    if (installed)
      Object.assign(env, { AGENT_TEAM_INSTALLED_REPO: repo, YAAT_SERVICE_LABEL: "layout-gate" });
    const upstream = createServer((_req, res) => res.end("{}"));
    const upstreamPort = await listenOnLoopback(upstream);
    fs.mkdirSync(base, { mode: 0o755 });
    fs.writeFileSync(
      join(base, "config.toml"),
      `[pi]\noffline = true\n[pi.acp.proxy]\nupstream_url = "http://127.0.0.1:${upstreamPort}"\nport = 0\n[telemetry]\nenabled = true\n[workspace]\narchive_after_days = 0\n`,
      { mode: 0o644 },
    );
    const child = spawn(process.execPath, serverArgs, {
      cwd: repo,
      env,
    });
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
      const ready = await waitForState(
        "foreground http listener",
        () => ({ output, match: /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output) }),
        ({ match }) => Boolean(match),
      );
      const origin = ready.match![1];
      async function api(path: string, status: number, init?: RequestInit) {
        const response = await fetch(origin + path, { ...init, signal: AbortSignal.timeout(3000) });
        const text = await response.text();
        expect(response.status, `${path}: ${text}`).toBe(status);
        return text ? (JSON.parse(text) as unknown) : undefined;
      }
      const json = (body: unknown): RequestInit => ({
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const upload = (await api("/upload", 200, {
        method: "POST",
        headers: { "x-filename": "layout.png" },
        body: "offline bytes",
      })) as { url: string };
      const debug = (await api("/debug/snapshot", 200, json({ offline: true }))) as {
        path: string;
      };
      await api(
        "/api/telemetry",
        204,
        json({
          tab_run_id: "a".repeat(32),
          events: [{ ts: Date.now(), layout: "wide", action: "chat.send", outcome: "trigger" }],
        }),
      );
      await api("/api/push/public-key", 200);

      ws = new WebSocket(origin.replace("http:", "ws:"));
      ws.on("error", (error) => {
        output += `WebSocket: ${error.message}\n`;
      });
      const frames: Array<{
        type: string;
        workspace?: { id: string; name: string };
        workspaceId?: string;
        agent?: { id: string };
        status?: string;
        content?: string;
      }> = [];
      ws.on("message", (data: Buffer) =>
        frames.push(JSON.parse(data.toString()) as (typeof frames)[number]),
      );
      const send = (message: object) => ws!.send(JSON.stringify(message));
      const frame = async (
        type: string,
        match: (item: (typeof frames)[number]) => boolean = () => true,
      ) => {
        await waitForState(
          type,
          () => frames.filter((item) => item.type === type || item.type === "error"),
          (items) => items.some((item) => item.type === type && match(item)),
        );
        return frames.find((item) => item.type === type && match(item))!;
      };
      await frame("init");
      send({ type: "create_workspace", name: "offline workspace", path: repo });
      const workspaceId = (
        await frame("workspace_created", (item) => item.workspace?.name === "offline workspace")
      ).workspace!.id;
      send({
        type: "add_agent",
        workspaceId,
        name: "Offline Pi",
        model,
        avatar: "P",
        color: "#112233",
        effort: "high",
      });
      const agentId = (await frame("agent_added", (item) => item.workspaceId === workspaceId))
        .agent!.id;
      send({ type: "open_workspace", workspaceId });
      send({
        type: "send_message",
        workspaceId,
        target: agentId,
        content: "offline layout turn",
        requestId: "layout",
      });
      await frame("send_receipt");
      await frame(
        "message_done",
        (item) =>
          item.workspaceId === workspaceId && item.status === "done" && item.content === "xxxxx",
      );
      await frame("agent_idle", (item) => item.workspaceId === workspaceId);

      await waitForState(
        "Pi produced a usage observation and lifecycle marks",
        () => ({
          usage: dbCount(join(base, "state/usage.sqlite"), "observations"),
          lifecycle: dbCount(join(base, "state/lifecycle.sqlite"), "lifecycle"),
          output,
        }),
        ({ usage, lifecycle }) => usage > 0 && lifecycle > 0,
      );
      const ecdh = createECDH("prime256v1");
      const p256dh = ecdh.generateKeys().toString("base64url");
      // Numeric public address bypasses DNS. Subscribe after the reply; unsubscribe
      // immediately to exercise both writes without ever attempting push delivery.
      const endpoint = "https://93.184.215.14/offline";
      await api(
        "/api/push/subscribe",
        200,
        json({ endpoint, keys: { p256dh, auth: Buffer.alloc(16).toString("base64url") } }),
      );
      const subscriptions = join(base, "state/push/subscriptions.json");
      expect(jsonFile(subscriptions)).toMatchObject([{ endpoint }]);
      await api("/api/push/unsubscribe", 200, json({ endpoint }));
      expect(jsonFile(subscriptions)).toEqual([]);

      const projects = fs.readdirSync(join(base, "projects"));
      expect(projects).toHaveLength(1);
      const [projectId] = projects;
      expect(jsonFile(join(base, "projects", projectId, "project.json"))).toMatchObject({
        id: projectId,
      });
      expect(await api(`/api/file?project=${projectId}&path=tracked.txt`, 200)).toMatchObject({
        content: "workspace content\n",
        ref: "tracked.txt",
      });
      expect(read(join(base, "state/uploads", basename(upload.url)))).toBe("offline bytes");
      expect(read(join(base, "logs/debug", basename(debug.path)))).toBe('{"offline":true}');
      const nativeLogs = join(base, "logs/pi-sessions", workspaceId);
      const sessions = fs.readdirSync(nativeLogs);
      expect(sessions).toHaveLength(1);
      const sessionFile = join(nativeLogs, sessions[0]);
      expect(read(sessionFile)).toContain("offline layout turn");
      if (!windows)
        await waitForState(
          "managed Pi log is chmodded after the native write",
          () => fs.statSync(sessionFile).mode & 0o777,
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
        () => files.filter((file) => !fs.existsSync(join(base, file))),
        (missing) => missing.length === 0,
      );
      for (const file of files) expect(fs.lstatSync(join(base, file)).isFile(), file).toBe(true);
      if (installed) {
        const socket = join(base, "run/deploy.sock");
        await waitForState("deploy control socket", () => fs.existsSync(socket), Boolean);
        expect(fs.lstatSync(socket).isSocket()).toBe(true);
        expect(await controlStatus(socket)).toMatchObject({
          pid: child.pid,
          baseDir: base,
          releaseId: "legacy",
          sealed: false,
        });
      }
      expect(fs.readdirSync(base).sort()).toEqual([
        "cache",
        "config.toml",
        "logs",
        "projects",
        ...(installed ? ["run"] : []),
        "state",
      ]);
      privateTree(base);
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
    expect(inventory(repo, mode === "foreground")).toEqual(before);
    expect(fs.readdirSync(home)).toEqual([]);
  },
  25_000,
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
    fs.mkdirSync(base);
    fs.writeFileSync(join(base, "config.toml"), "[broken\n");
  } else if (kind === "legacy") {
    // A root-level file must not be accepted as implicit config.
    fs.writeFileSync(join(repo, "config.toml"), "[telemetry]\nenabled = true\n");
  }
  const instance = () => (fs.existsSync(base) ? inventory(base) : null);
  const before = inventory(repo);
  const baseBefore = instance();
  const result = spawnSync(process.execPath, serverArgs, {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: 4_000,
  });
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
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(jsonFile(join(dir, files[0]))).toMatchObject(fact);
  }
  expect(jsonFile(join(base, "cache/commands.json"))).toMatchObject({
    commands: [{ name: "fixture" }],
  });
  for (const name of ["usage.sqlite", "lifecycle.sqlite"]) {
    for (const suffix of ["-wal", "-shm"])
      expect(fs.lstatSync(join(state, name + suffix)).isFile()).toBe(true);
  }
  privateTree(base);
  expect(inventory(repo, true)).toEqual(before);
});
