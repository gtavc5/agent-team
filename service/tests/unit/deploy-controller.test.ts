import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { buildSync } from "esbuild";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeReport } from "../../src/config/diagnostics";

interface Target {
  port: number;
  label: string;
  installedRepoDir: string;
  baseDir: string;
}
interface Options {
  root: string;
  job: string;
  id: string;
  target: Target;
  timeoutMs: number;
  offline?: boolean;
  manager: {
    verifyLauncher(offline?: boolean): Promise<unknown>;
    pid(): Promise<number | undefined>;
    stop(): Promise<void>;
    start(): Promise<void>;
    verify(pid: number, releaseDir?: string): Promise<void>;
    restart(): Promise<void>;
  };
  stage(dir: string, signal: AbortSignal): Promise<void>;
  preflight?(dir: string, baseDir: string, signal: AbortSignal): Promise<{ ok: boolean }>;
  request(base: string, message: Record<string, unknown>): Promise<unknown>;
  probe(status: unknown, dir: string): Promise<void>;
  now(): number;
  pause: (ms: number) => Promise<void>;
}
let coordinator: {
  deploy(options: Options): Promise<void>;
  gcReleases(options: {
    root: string;
    now: number;
    listProcesses: () => Promise<string>;
  }): Promise<{
    releases: string[];
    jobs: string[];
  }>;
  serviceManager(label: string, repo: string, env: NodeJS.ProcessEnv): Options["manager"];
};
beforeAll(async () => {
  // The coordinator runs as plain JavaScript in the pinned Node runtime.
  // @ts-expect-error The operational script has no declarations.
  coordinator = (await import("../../../scripts/deploy-controller.mjs")) as typeof coordinator;
});
const legacyFiles = [
  "server.js",
  "history-worker.js",
  "webview/index.html",
  "webview/manifest.webmanifest",
];
const candidateFiles = [...legacyFiles, "pi-extension.mjs"];
let dir: string;
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), "yaat-job-")));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const read = (file: string) => fs.readFileSync(file, "utf8");
const layoutMarker = "instance-layout-v1";
const pointers = ["current", "previous"];
const write = (file: string, data: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};
function releaseGcFixture() {
  const root = path.join(dir, "releases");
  const jobs = path.join(root, "jobs");
  fs.mkdirSync(jobs, { recursive: true, mode: 0o700 });
  function register(
    id: string,
    phase: string,
    {
      mtime = 1,
      prior,
      candidate,
      mode,
    }: { mtime?: number; prior?: string; candidate?: string; mode?: "offline" } = {},
  ) {
    const release = path.join(root, `gen-${id}`);
    fs.mkdirSync(release);
    const status = path.join(jobs, id, "status.json");
    write(status, JSON.stringify({ id, phase, prior, candidate, mode }));
    fs.utimesSync(status, mtime, mtime);
    return release;
  }
  return { root, jobs, register };
}

describe.skipIf(process.platform === "win32")("release garbage collection", () => {
  it("keeps current, rollback, live processes and unfinished jobs", async () => {
    const { root, jobs, register } = releaseGcFixture();
    const now = Date.now();
    register("current", "succeeded");
    register("previous", "succeeded");
    register("live", "succeeded");
    fs.mkdirSync(`${register("building", "building")}-prior`);
    register("queued", "queued");
    fs.mkdirSync(`${register("failed", "failed")}-prior`);
    for (const name of pointers) {
      fs.symlinkSync(`gen-${name}`, path.join(root, `pre-layout-${name}`));
    }
    const alias = path.join(dir, "alias");
    fs.symlinkSync(root, alias);
    const options = {
      root: alias,
      now,
      listProcesses: () =>
        Promise.resolve(`1337 /usr/bin/node ${path.join(root, "gen-live", "server.js")}\n`),
    };
    expect(await coordinator.gcReleases(options)).toEqual({
      releases: ["gen-failed", "gen-failed-prior"],
      jobs: ["failed"],
    });
    for (const name of pointers) {
      expect(fs.statSync(path.join(root, `pre-layout-${name}`)).isDirectory()).toBe(true);
      register(`compatible-${name}`, "succeeded");
      fs.symlinkSync(`gen-compatible-${name}`, path.join(root, name));
    }
    for (const id of ["current", "previous", "live", "building", "queued"]) {
      for (const kept of [path.join(root, `gen-${id}`), path.join(jobs, id)])
        expect(fs.lstatSync(kept).isDirectory(), kept).toBe(true);
    }
    expect(fs.existsSync(path.join(root, "gen-building-prior"))).toBe(true);
    expect(
      await coordinator.gcReleases({
        ...options,
        listProcesses: () => Promise.resolve("7 node unrelated.js\n"),
      }),
    ).toEqual({ releases: ["gen-live"], jobs: ["live"] });
    expect(fs.existsSync(path.join(root, "gen-live"))).toBe(false);
    expect(fs.existsSync(path.join(jobs, "live"))).toBe(false);
    fs.unlinkSync(path.join(root, "pre-layout-previous"));
    expect(await coordinator.gcReleases(options)).toEqual({
      releases: ["gen-previous"],
      jobs: ["previous"],
    });
  });

  it("does not promote an unverified offline prior to a known-good fallback", async () => {
    const { root, register } = releaseGcFixture();
    register("healthy", "succeeded", { candidate: "gen-healthy" });
    register("broken", "failed");
    register("live", "succeeded", {
      mode: "offline",
      mtime: 2,
      prior: "gen-broken",
      candidate: "gen-live",
    });
    for (const p of pointers) fs.symlinkSync("gen-live", path.join(root, p));
    expect(
      await coordinator.gcReleases({
        root,
        now: Date.now(),
        listProcesses: () => Promise.resolve("12 node unrelated.js"),
      }),
    ).toEqual({ releases: ["gen-broken"], jobs: ["broken"] });
  });

  it("keeps a verified fallback when rollback leaves both pointers on the same generation", async () => {
    const { root, register } = releaseGcFixture();
    for (const [id, phase, mtime] of [
      ["healthy", "succeeded", 1],
      ["broken", "rolled_back", 2],
    ] as const) {
      const release = register(id, phase, { mtime, candidate: `gen-${id}`, prior: "gen-current" });
      fs.utimesSync(release, mtime, mtime);
    }
    fs.mkdirSync(path.join(root, "gen-current"));
    for (const pointer of pointers) fs.symlinkSync("gen-current", path.join(root, pointer));
    expect(
      await coordinator.gcReleases({
        root,
        now: Date.now(),
        listProcesses: () => Promise.resolve("100 node unrelated.js\n"),
      }),
    ).toEqual({ releases: ["gen-broken"], jobs: ["broken"] });
    expect(fs.existsSync(path.join(root, "gen-healthy"))).toBe(true);
  });
});

it("rebuilds the standalone Pi extension when a dependency changes", async () => {
  const repo = path.resolve(__dirname, "../../..");
  const service = path.join(dir, "service");
  const out = path.join(dir, "dist");
  fs.mkdirSync(service);
  fs.cpSync(path.join(repo, "service/src"), path.join(service, "src"), { recursive: true });
  fs.cpSync(path.join(repo, "shared"), path.join(dir, "shared"), { recursive: true });
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"), "dir");
  const child = spawn(process.execPath, [path.join(repo, "service/esbuild.mjs"), "--watch"], {
    cwd: service,
    env: { ...process.env, YAAT_BUILD_OUT_DIR: out },
    stdio: "ignore",
  });
  const closed = once(child, "close");
  try {
    const bundled = path.join(out, "pi-extension.mjs");
    const published = (marker: string) =>
      vi.waitFor(() => expect(read(bundled)).toContain(marker), { timeout: 5_000 });
    await published("yaat-paired-prompt");
    const dependency = path.join(service, "src/session/pi-recovery.ts");
    fs.writeFileSync(
      dependency,
      read(dependency).replaceAll("yaat-paired-prompt", "watch-test-new-pair-marker"),
    );
    await published("watch-test-new-pair-marker");
    expect(read(bundled)).not.toContain("yaat-paired-prompt");
  } finally {
    child.kill();
    await closed;
  }
}, 20_000);

function fixture() {
  const root = path.join(dir, ".yaat", "releases");
  const job = path.join(root, "jobs/one");
  fs.mkdirSync(path.dirname(root), { mode: 0o700 });
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(path.dirname(job), { mode: 0o700 });
  fs.mkdirSync(job, { mode: 0o700 });
  write(path.join(root, "gen-old", layoutMarker), "");
  fs.symlinkSync("gen-old", path.join(root, "current"));
  const target = { port: 19991, label: "test", installedRepoDir: dir, baseDir: dir };
  let time = 1;
  const state = {
    ...target,
    pid: 771,
    bootId: "boot-1",
    releaseId: "gen-old",
    blockers: { workspaces: 0 },
    deployId: "",
    sealed: false,
    commitReady: false,
    committed: false,
    leaseRemainingMs: 20_000,
  };
  let running = true;
  const start = () => {
    state.pid++;
    state.bootId = `boot-${state.pid}`;
    state.releaseId = fs.readlinkSync(path.join(root, "current"));
    state.sealed = state.committed = state.commitReady = false;
    running = true;
    return Promise.resolve();
  };
  const manager = {
    verifyLauncher: vi.fn(() => Promise.resolve()),
    pid: vi.fn((): Promise<number | undefined> => Promise.resolve(running ? state.pid : undefined)),
    stop: vi.fn(() => {
      running = false;
      return Promise.resolve();
    }),
    start: vi.fn(start),
    verify: vi.fn((pid: number) =>
      running && pid === state.pid
        ? Promise.resolve()
        : Promise.reject(new Error("Service manager PID does not match the running server")),
    ),
    restart: vi.fn(start),
  };
  const stage = vi.fn((candidate: string) => {
    for (const file of candidateFiles) write(path.join(candidate, file), "fixture");
    write(path.join(candidate, layoutMarker), "");
    return Promise.resolve();
  });
  const rpc = vi.fn((_base: string, msg: Record<string, unknown>) => {
    if (msg.cmd === "seal") {
      state.sealed = state.commitReady = true;
      state.committed = msg.commit === true;
      state.deployId = String(msg.deployId);
    }
    if (msg.cmd === "unseal") state.sealed = false;
    return Promise.resolve({ ...state, blockers: { ...state.blockers } });
  });
  const options: Options = {
    root,
    job,
    id: "one",
    target,
    manager,
    stage,
    preflight: () => Promise.resolve({ ok: true }),
    request: rpc,
    probe: () => Promise.resolve(),
    now: () => time,
    pause: (ms) => {
      time += ms;
      return Promise.resolve();
    },
    timeoutMs: 1000,
  };
  return {
    root,
    manager,
    stage,
    state,
    rpc,
    options,
    afterStage: (change: (candidate: string) => void) => {
      options.stage = async (candidate) => {
        await stage(candidate);
        change(candidate);
      };
    },
    deploy: () => coordinator.deploy(options),
    current: () => fs.readlinkSync(path.join(root, "current")),
    hasTransaction: () => fs.existsSync(path.join(root, "transaction.json")),
    cancel: () => fs.writeFileSync(path.join(job, "decision"), "cancel\n", { flag: "wx" }),
    onlyStatusRequests: () => rpc.mock.calls.every(([, request]) => request.cmd === "status"),
    status: () =>
      JSON.parse(read(path.join(job, "status.json"))) as {
        phase: string;
        preflight?: { issues: RuntimeReport["issues"] };
      },
  };
}

function expectNoSwitch(f: ReturnType<typeof fixture>) {
  expect(f.current()).toBe("gen-old");
  expect(f.manager.restart).not.toHaveBeenCalled();
  expect(f.manager.stop).not.toHaveBeenCalled();
  expect(f.manager.start).not.toHaveBeenCalled();
}

function legacyDist(f: ReturnType<typeof fixture>) {
  fs.unlinkSync(path.join(f.root, "current"));
  f.state.releaseId = "legacy";
  const legacy = path.join(f.options.target.installedRepoDir, "dist");
  for (const file of legacyFiles) write(path.join(legacy, file), "legacy fixture");
  write(path.join(legacy, layoutMarker), "");
  return legacy;
}

function contents(dir: string): unknown {
  return Object.fromEntries(
    fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
      const file = path.join(dir, entry.name);
      const data = entry.isDirectory()
        ? contents(file)
        : entry.isSymbolicLink()
          ? fs.readlinkSync(file)
          : fs.readFileSync(file).toString("base64");
      const { mode, mtimeMs } = fs.lstatSync(file);
      return [entry.name, { data, mode, mtimeMs }];
    }),
  );
}

function offlineFixture() {
  const f = fixture();
  for (const file of candidateFiles) write(path.join(f.root, "gen-old", file), "prior fixture");
  f.options.offline = true;
  const probe = vi.fn<Options["probe"]>(() => Promise.resolve());
  f.options.probe = probe;
  return {
    ...f,
    probe,
    transaction: () => JSON.parse(read(path.join(f.root, "transaction.json"))) as unknown,
    previous: () => fs.readlinkSync(path.join(f.root, "previous")),
  };
}

const socketError = (code: string) => Object.assign(new Error(`deploy.sock: ${code}`), { code });

describe.skipIf(process.platform === "win32")("offline cutover", () => {
  it.each(["staged", "legacy"])(
    "journals and verifies a candidate over a %s release without sealing admission",
    async (layout) => {
      const f = offlineFixture();
      const before = layout === "staged" ? "gen-old" : "legacy";
      const prior = layout === "staged" ? "gen-old" : "gen-one-prior";
      if (layout === "legacy") legacyDist(f);
      const { pid: oldPid, bootId: oldBootId } = f.state;
      f.state.blockers.workspaces = 1;
      const request = vi.fn<Options["request"]>((base, msg) => {
        if (msg.cmd !== "status") throw new Error(`Unexpected command: ${String(msg.cmd)}`);
        return layout === "legacy" && f.state.pid === oldPid
          ? Promise.reject(socketError("ENOENT"))
          : f.rpc(base, msg);
      });
      f.options.request = request;
      const preflight = vi.fn<NonNullable<Options["preflight"]>>(() =>
        Promise.resolve({ ok: true }),
      );
      f.options.preflight = preflight;
      const stop = f.manager.stop.getMockImplementation()!;
      f.manager.stop.mockImplementation(() => {
        if (before === "legacy") {
          expect(fs.existsSync(path.join(f.root, "current"))).toBe(false);
          expect(f.manager.pid).toHaveBeenCalled();
        } else {
          expect(f.current()).toBe(before);
        }
        expect(f.transaction()).toMatchObject({
          id: "one",
          candidate: "gen-one",
          prior,
          before: before === "legacy" ? { pid: oldPid } : { pid: oldPid, bootId: oldBootId },
        });
        return stop();
      });

      await f.deploy();

      expect(f.status()).toMatchObject({ phase: "succeeded", candidate: "gen-one", prior });
      expect(f.current()).toBe("gen-one");
      expect(f.previous()).toBe(prior);
      if (layout === "legacy") {
        expect(read(path.join(f.root, prior, "server.js"))).toBe("legacy fixture");
        expect(fs.existsSync(path.join(f.root, prior, "pi-extension.mjs"))).toBe(false);
      }
      expect(f.manager.verifyLauncher).toHaveBeenCalledBefore(f.stage);
      expect(f.stage).toHaveBeenCalledBefore(preflight);
      expect(preflight).toHaveBeenCalledBefore(f.manager.stop);
      expect(f.manager.stop).toHaveBeenCalledExactlyOnceWith();
      expect(f.manager.start).toHaveBeenCalledExactlyOnceWith();
      expect(f.manager.stop).toHaveBeenCalledBefore(f.manager.start);
      expect(f.manager.restart).not.toHaveBeenCalled();
      expect(f.manager.verify).toHaveBeenCalledWith(f.state.pid);
      expect(f.probe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pid: f.state.pid, bootId: f.state.bootId, releaseId: "gen-one" }),
        path.join(f.root, "gen-one"),
      );
      expect(request.mock.calls.every(([, msg]) => msg.cmd === "status")).toBe(true);
      expect(f.hasTransaction()).toBe(false);
    },
  );

  it("uses the manager identity when the old status response is incomplete", async () => {
    const f = offlineFixture();
    f.options.request = (base, msg) =>
      f.manager.start.mock.calls.length ? f.rpc(base, msg) : Promise.resolve({});
    await f.deploy();
    expect(f.status().phase).toBe("succeeded");
    expect(f.manager.pid).toHaveBeenCalled();
  });

  it("rejects an invalid launcher before staging", async () => {
    const f = offlineFixture();
    f.manager.verifyLauncher.mockRejectedValue(new Error("launcher mismatch"));
    await expect(f.deploy()).rejects.toThrow("launcher mismatch");
    expect(f.stage).not.toHaveBeenCalled();
    expect(f.status().phase).toBe("failed");
    expectNoSwitch(f);
    expect(f.hasTransaction()).toBe(false);
  });

  it("leaves the service and release pointers alone on failed preflight", async () => {
    const f = offlineFixture();
    f.options.preflight = () => Promise.resolve({ ok: false });
    await expect(f.deploy()).rejects.toThrow("startup blocker");
    expect(f.status()).toMatchObject({ phase: "failed", preflight: { ok: false } });
    expectNoSwitch(f);
    expect(fs.existsSync(path.join(f.root, "previous"))).toBe(false);
    expect(f.hasTransaction()).toBe(false);
    expect(f.onlyStatusRequests()).toBe(true);
  });

  it.each([
    ["staged", layoutMarker, "instance layout build marker"],
    ["legacy", "history-worker.js", "Missing release artifact: history-worker.js"],
  ])(
    "does not stop the service with an invalid %s prior release",
    async (layout, missing, error) => {
      const f = offlineFixture();
      const legacy = layout === "legacy";
      const active = legacy ? legacyDist(f) : path.join(f.root, "gen-old");
      fs.unlinkSync(path.join(active, missing));
      await expect(f.deploy()).rejects.toThrow(error);
      expect(f.status().phase).toBe("failed");
      if (legacy) {
        expect(fs.existsSync(path.join(f.root, "current"))).toBe(false);
        expect(f.manager.stop).not.toHaveBeenCalled();
        expect(f.manager.start).not.toHaveBeenCalled();
        expect(f.manager.restart).not.toHaveBeenCalled();
      } else {
        expectNoSwitch(f);
      }
      expect(fs.existsSync(path.join(f.root, "previous"))).toBe(false);
      expect(f.hasTransaction()).toBe(false);
      expect(f.onlyStatusRequests()).toBe(true);
    },
  );

  function rollbackFixture(layout: "staged" | "legacy" = "staged") {
    const f = offlineFixture();
    if (layout === "legacy") legacyDist(f);
    const prior = layout === "legacy" ? "gen-one-prior" : "gen-old";
    const priorDir = path.join(f.root, prior);
    f.probe.mockImplementation((_status, release) =>
      release === priorDir ? Promise.resolve() : Promise.reject(new Error("bad candidate assets")),
    );
    const start = f.manager.start.getMockImplementation()!;
    const started: string[] = [];
    f.manager.start.mockImplementation(() => {
      expect(f.hasTransaction()).toBe(true);
      started.push(f.current());
      return start();
    });
    return { ...f, prior, priorDir, started };
  }

  it.each(["ENOENT", "ECONNREFUSED"])(
    "rolls back with stop/start and verifies the manager PID and assets if deploy.sock reports %s",
    async (code) => {
      const f = rollbackFixture();
      f.options.request = (base, msg) =>
        f.started.length === 2 ? Promise.reject(socketError(code)) : f.rpc(base, msg);
      await f.deploy();

      expect(f.status()).toMatchObject({ phase: "rolled_back", error: "bad candidate assets" });
      expect(f.current()).toBe(f.prior);
      expect(f.previous()).toBe(f.prior);
      expect(f.started).toEqual(["gen-one", f.prior]);
      expect(f.manager.stop).toHaveBeenCalledTimes(2);
      expect(f.manager.stop.mock.invocationCallOrder[1]).toBeGreaterThan(
        f.manager.start.mock.invocationCallOrder[0],
      );
      expect(f.manager.stop.mock.invocationCallOrder[1]).toBeLessThan(
        f.manager.start.mock.invocationCallOrder[1],
      );
      expect(f.manager.restart).not.toHaveBeenCalled();
      expect(f.manager.pid.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
        f.manager.start.mock.invocationCallOrder[1],
      );
      expect(f.manager.verify).toHaveBeenLastCalledWith(f.state.pid, f.priorDir);
      expect(f.manager.verify.mock.invocationCallOrder.at(-1)).toBeLessThan(
        f.probe.mock.invocationCallOrder.at(-1)!,
      );
      expect(f.probe).toHaveBeenLastCalledWith(
        expect.objectContaining({ port: f.options.target.port }),
        f.priorDir,
      );
      expect(f.hasTransaction()).toBe(false);
      expect(f.onlyStatusRequests()).toBe(true);
    },
  );

  it.each(["pid", "bootId"] as const)(
    "rejects a candidate that repeats the old %s",
    async (field) => {
      const f = offlineFixture();
      const previousIdentity = f.state[field];
      f.options.request = async (base, msg) => {
        const status = await f.rpc(base, msg);
        return status.releaseId === "gen-one" ? { ...status, [field]: previousIdentity } : status;
      };
      await f.deploy();
      expect(f.status()).toMatchObject({
        phase: "rolled_back",
        error: "Server has not changed boot",
      });
      expect(f.current()).toBe("gen-old");
    },
  );

  it("does not use manager-only verification for the candidate", async () => {
    const f = rollbackFixture();
    f.options.request = (base, msg) =>
      f.started.length === 1 ? Promise.reject(socketError("ENOENT")) : f.rpc(base, msg);

    await f.deploy();

    expect(f.status()).toMatchObject({ phase: "rolled_back", error: "deploy.sock: ENOENT" });
    expect(f.started).toEqual(["gen-one", f.prior]);
    expect(f.probe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ releaseId: f.prior }),
      f.priorDir,
    );
    expect(f.hasTransaction()).toBe(false);
  });

  it.each(["identity mismatch", "EACCES", "invalid socket permissions", "manager PID mismatch"])(
    "requires manual recovery rather than accepting a rollback with %s",
    async (failure) => {
      const f = rollbackFixture();
      f.options.request = async (base, msg) => {
        const status = await f.rpc(base, msg);
        if (f.started.length !== 2) return status;
        if (failure === "identity mismatch") return { ...status, label: "other-service" };
        if (failure === "invalid socket permissions") throw new Error(failure);
        throw socketError(failure === "manager PID mismatch" ? "ENOENT" : failure);
      };
      if (failure === "manager PID mismatch") {
        const pid = f.manager.pid.getMockImplementation()!;
        f.manager.pid.mockImplementation(() =>
          f.started.length === 2 ? Promise.resolve(1234) : pid(),
        );
      }

      await expect(f.deploy()).rejects.toThrow(
        failure === "manager PID mismatch" ? "PID does not match" : failure,
      );
      expect(f.status()).toMatchObject({ phase: "failed", recoveryRequired: true });
      expect(f.hasTransaction()).toBe(true);
      expect(f.current()).toBe(f.prior);
      expect(f.started).toEqual(["gen-one", f.prior]);
      expect(f.probe.mock.calls.length).toBeGreaterThan(0);
      expect(f.probe.mock.calls.every(([, release]) => release !== f.priorDir)).toBe(true);
      expect(f.onlyStatusRequests()).toBe(true);
    },
  );

  it("keeps the actual offline job and its legacy rollback release during garbage collection", async () => {
    const f = rollbackFixture("legacy");
    await f.deploy();
    expect(f.status().phase).toBe("rolled_back");
    const status = path.join(f.options.job, "status.json");
    fs.utimesSync(status, 1, 1);
    expect(
      await coordinator.gcReleases({
        root: f.root,
        now: 86_401_001,
        listProcesses: () => Promise.resolve("100 node unrelated.js\n"),
      }),
    ).toEqual({ releases: ["gen-one"], jobs: [] });
    expect(fs.existsSync(status)).toBe(true);
    expect(read(path.join(f.priorDir, "server.js"))).toBe("legacy fixture");
  });
});

describe("deferred cutover", () => {
  it.each(["conflicting ACP credentials", "incompatible startup config"])(
    "records %s from the real candidate before cutover without writing to live or host data",
    async (scenario) => {
      const f = fixture();
      const baseDir = path.join(dir, "live");
      f.options.target.baseDir = f.state.baseDir = baseDir;
      const home = path.join(dir, "host");
      const inheritedRepo = path.join(dir, "unrelated-repo");
      fs.mkdirSync(path.join(inheritedRepo, ".agent-team", "releases"), { recursive: true });
      vi.stubEnv("AGENT_TEAM_INSTALLED_REPO", inheritedRepo);
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      const sourceAgentDir = path.join(home, ".pi", "agent");
      const extension = path.join(
        sourceAgentDir,
        "npm/node_modules/pi-antigravity-acp-provider/extensions/index.ts",
      );
      fs.mkdirSync(path.dirname(extension), { recursive: true });
      fs.writeFileSync(extension, 'throw new Error("Must not load an extension in preflight");');
      fs.writeFileSync(
        path.join(sourceAgentDir, "settings.json"),
        '{"packages":["npm:pi-antigravity-acp-provider"]}',
      );
      fs.writeFileSync(
        path.join(sourceAgentDir, "auth.json"),
        '{"other":{"type":"api_key","key":"synthetic-other-provider"}}',
      );
      const store = "antigravity-acp-provider/gemini/antigravity-acp";
      for (const [agentDir, token] of [
        [sourceAgentDir, "synthetic-host-secret"],
        [path.join(baseDir, "state", "pi-home"), "synthetic-managed-secret"],
      ]) {
        const folder = path.join(agentDir, store);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(
          path.join(folder, "acp_token.json"),
          JSON.stringify({ refresh_token: token }),
        );
      }
      const blocked = scenario === "incompatible startup config";
      fs.writeFileSync(
        path.join(baseDir, "config.toml"),
        blocked ? "[pi.acp]\npermissions = 42" : "[pi]\n",
      );
      const liveBefore = contents(baseDir);
      const hostBefore = contents(home);
      delete f.options.preflight;
      f.afterStage((candidate) => {
        buildSync({
          entryPoints: [path.resolve(__dirname, "../../src/index.ts")],
          platform: "node",
          bundle: true,
          outfile: path.join(candidate, "server.js"),
        });
      });
      f.state.blockers.workspaces = 1;
      const pause = f.options.pause;
      f.options.pause = (ms) => {
        expect(f.status().phase).toBe("waiting");
        f.cancel();
        return pause(ms);
      };
      if (blocked) await expect(f.deploy()).rejects.toThrow("startup blocker");
      else await f.deploy();
      const status = f.status();
      expect(status).toMatchObject({
        phase: blocked ? "failed" : "cancelled",
        preflight: {
          ok: !blocked,
          startup: { value: blocked ? "blocked" : "offline checks passed" },
          acpRemoteAuth: { value: "unverified offline" },
        },
      });
      const issue = status.preflight?.issues.find(
        ({ code }) => code === (blocked ? "CONFIG_INVALID" : "acp_auth_conflict"),
      );
      expect(issue?.value).toContain(blocked ? "pi.acp.permissions" : "directories are separate");
      if (!blocked) expect(issue?.nextStep).toContain("move the managed gemini directory");
      expect(JSON.stringify(status)).not.toContain("synthetic-");
      expect(contents(baseDir)).toEqual(liveBefore);
      expect(contents(home)).toEqual(hostBefore);
      expectNoSwitch(f);
      expect(f.onlyStatusRequests()).toBe(true);
    },
  );
  it("denies writes by the candidate process and fails closed without a preflight report", async () => {
    const f = fixture();
    const sentinel = path.join(dir, "live-state.json");
    fs.writeFileSync(sentinel, "original");
    delete f.options.preflight;
    f.afterStage((candidate) => {
      fs.writeFileSync(
        path.join(candidate, "server.js"),
        `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'changed')`,
      );
    });
    await expect(f.deploy()).rejects.toThrow("did not return a valid report");
    expect(read(sentinel)).toBe("original");
    expectNoSwitch(f);
  });

  it("rejects a staged build missing its bundled Pi extension before sealing", async () => {
    const f = fixture();
    f.afterStage((candidate) => fs.unlinkSync(path.join(candidate, "pi-extension.mjs")));
    await expect(f.deploy()).rejects.toThrow("Missing release artifact: pi-extension.mjs");
    expectNoSwitch(f);
    expect(f.onlyStatusRequests()).toBe(true);
  });
  it.each(["active", "candidate"])(
    "refuses an unmarked %s binary before sealing",
    async (which) => {
      const f = fixture();
      if (which === "active") fs.unlinkSync(path.join(f.root, "gen-old", layoutMarker));
      else f.afterStage((candidate) => fs.unlinkSync(path.join(candidate, layoutMarker)));
      await expect(f.deploy()).rejects.toThrow("instance layout build marker");
      expectNoSwitch(f);
      expect(f.onlyStatusRequests()).toBe(true);
    },
  );
  it("can stage over compatible dist without requiring all candidate artifacts in its rollback snapshot", async () => {
    const f = fixture();
    legacyDist(f);
    await f.deploy();
    expect(f.status().phase).toBe("succeeded");
    expect(f.current()).toBe("gen-one");
    expect(fs.readlinkSync(path.join(f.root, "previous"))).toBe("gen-one-prior");
    expect(read(path.join(f.root, "gen-one-prior/server.js"))).toBe("legacy fixture");
  });

  it.each(["timed_out", "cancelled"])(
    "changes no live pointers or service on %s",
    async (phase) => {
      const f = fixture();
      f.state.blockers.workspaces = 1; // The turn that scheduled the deploy has not ended.
      const pause = f.options.pause;
      if (phase === "cancelled")
        f.options.pause = (ms) => {
          f.cancel();
          return pause(ms);
        };
      await f.deploy();
      expect(f.status().phase).toBe(phase);
      expectNoSwitch(f);
      expect(fs.existsSync(path.join(f.root, "previous"))).toBe(false);
      expect(f.hasTransaction()).toBe(false);
      expect(f.onlyStatusRequests()).toBe(true);
    },
  );

  it.each(["label", "port", "baseDir", "installedRepoDir", "releaseId"] as const)(
    "fails closed for a wrong %s",
    async (key) => {
      const f = fixture();
      Object.assign(f.state, { [key]: "wrong" });
      await expect(f.deploy()).rejects.toThrow("identity mismatch");
      expectNoSwitch(f);
      expect(f.stage).not.toHaveBeenCalled();
    },
  );

  it("fails closed if the server is replaced while waiting", async () => {
    const f = fixture();
    f.state.blockers.workspaces = 1;
    f.options.pause = () => {
      f.state.bootId = "boot-replaced";
      return Promise.resolve();
    };
    await expect(f.deploy()).rejects.toThrow("identity mismatch");
    expectNoSwitch(f);
  });

  it.each([true, false])(
    "recovers a lost commit reply when unseal is verified (%s)",
    async (canUnseal) => {
      const f = fixture();
      f.options.request = async (base, msg) => {
        if (msg.cmd === "unseal" && !canUnseal) throw new Error("unseal timed out");
        const reply = await f.rpc(base, msg);
        if (msg.commit === true) throw new Error("commit reply timed out");
        return reply;
      };
      await expect(f.deploy()).rejects.toThrow("commit reply timed out");
      expect(f.status()).toMatchObject({ phase: "failed", recoveryRequired: !canUnseal });
      expect(f.hasTransaction()).toBe(!canUnseal);
      expect(f.state.sealed).toBe(!canUnseal);
      expectNoSwitch(f);
    },
  );

  it("reports recovery required rather than a clean timeout if commit crossed the deadline and unseal failed", async () => {
    const f = fixture();
    f.options.request = async (base, msg) => {
      if (msg.cmd === "unseal") throw new Error("unseal timed out");
      const reply = await f.rpc(base, msg);
      if (msg.commit === true) await f.options.pause(2000);
      return reply;
    };
    await expect(f.deploy()).rejects.toThrow("unseal timed out");
    expect(f.status()).toMatchObject({ phase: "failed", recoveryRequired: true });
    expect(f.hasTransaction()).toBe(true);
    expect(f.manager.restart).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32").each(["succeeded", "rolled_back"])(
    "checks the boot and release and leaves a %s job",
    async (outcome) => {
      const f = fixture();
      f.options.probe = (_status, release) => {
        expect(f.hasTransaction()).toBe(true);
        if (outcome === "rolled_back" && path.basename(release) === "gen-one")
          return Promise.reject(new Error("bad static assets"));
        return Promise.resolve();
      };
      await f.deploy();
      expect(f.status().phase).toBe(outcome);
      expect(f.current()).toBe(outcome === "succeeded" ? "gen-one" : "gen-old");
      expect(fs.readlinkSync(path.join(f.root, "previous"))).toBe("gen-old");
      expect(f.manager.restart).toHaveBeenCalledTimes(outcome === "succeeded" ? 1 : 2);
      expect(f.hasTransaction()).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "checks the launchd job's exact launcher and PID before targeting a restart",
    async () => {
      const bin = path.join(dir, "launchctl");
      const output = path.join(dir, "print");
      fs.writeFileSync(
        bin,
        `#!/bin/bash\n[ "$*" = 'print gui/17/test' ] && exec cat '${output}'\n[ "$*" = 'kickstart -k gui/17/test' ]`,
        { mode: 0o700 },
      );
      const manager = coordinator.serviceManager("test", dir, {
        YAAT_SERVICE_OS: "Darwin",
        YAAT_LAUNCHCTL_BIN: bin,
        YAAT_UID: "17",
      });
      await expect(manager.verifyLauncher()).rejects.toThrow();
      const launcher = `${dir}/scripts/start-server.sh`;
      const printed = (program: string, args = "") =>
        fs.writeFileSync(output, `gui/17/test = {\n\tprogram = ${program}\n${args}\tpid = 52\n}\n`);
      printed(launcher);
      await manager.verify(52);
      const args = `\targuments = {\n\t\t/bin/bash\n\t\t${launcher}\n\t}\n`;
      printed("/bin/bash", args);
      await manager.verify(52);
      await expect(manager.verify(5)).rejects.toThrow("PID");
      printed("/bin/bash", args.replace(launcher, `-c\n\t\t${launcher}`));
      await expect(manager.verifyLauncher()).rejects.toThrow("launcher");
      printed("/wrong/bash", args);
      await expect(manager.verifyLauncher()).rejects.toThrow("launcher");
      await manager.restart();
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "validates the unloaded launchd plist before an idempotent stop and bootstrap",
    async () => {
      const bin = path.join(dir, "launchctl");
      const plist = path.join(dir, "test.plist");
      fs.writeFileSync(
        bin,
        `#!/bin/bash\nif [[ $1 == print ]]; then echo 'Could not find service "test" in domain for user gui: 17' >&2; exit 113; fi\nprintf '%s\\n' "$@" >> '${dir}/calls'`,
        { mode: 0o700 },
      );
      const manager = coordinator.serviceManager("test", dir, {
        YAAT_SERVICE_OS: "Darwin",
        YAAT_PLIST_DIR: dir,
        YAAT_LAUNCHCTL_BIN: bin,
        YAAT_UID: "17",
      });
      const register = (launcher: string) =>
        fs.writeFileSync(
          plist,
          JSON.stringify({ Label: "test", ProgramArguments: ["/bin/bash", launcher] }),
        );
      register("/another/checkout/scripts/start-server.sh");
      await expect(manager.verifyLauncher(true)).rejects.toThrow("plist launcher");
      expect(fs.existsSync(path.join(dir, "calls"))).toBe(false);
      register(path.join(dir, "scripts/start-server.sh"));
      await manager.verifyLauncher(true);
      await manager.stop();
      expect(await manager.pid()).toBeUndefined();
      await manager.start();
      expect(read(path.join(dir, "calls"))).toBe(`bootstrap\ngui/17\n${plist}\n`);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a concurrent controller at the repository lock",
    () => {
      const scripts = path.resolve(__dirname, "../../../scripts");
      const installed = path.join(dir, "scripts");
      fs.cpSync(scripts, installed, { recursive: true });
      const controller = path.join(installed, "deploy-controller.mjs");
      const prepared = spawnSync(process.execPath, [controller, "prepare", dir, "two"], {
        encoding: "utf8",
      });
      expect(prepared.stderr).toBe("");
      expect(prepared.status).toBe(0);
      const result = spawnSync(
        "bash",
        [
          "-c",
          'REPO_DIR=$1; source "$1/scripts/deploy-lock.sh"; deploy_lock || exit 9; "$1/scripts/deploy-deferred.sh" --when-idle --timeout 1 --job two; result=$?; exit "$result"',
          "bash",
          dir,
        ],
        {
          env: { ...process.env, AGENT_TEAM_BASE_DIR: dir, YAAT_NODE_BIN: process.execPath },
          encoding: "utf8",
          timeout: 5000,
        },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(read(path.join(dir, ".yaat/releases/jobs/two/status.json"))).toContain("lock-failed");
    },
  );
});
