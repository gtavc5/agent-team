import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { buildSync } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeReport } from "../../src/config/diagnostics";
import { executable, shellQuote } from "./helpers/deploy-sandbox";
import { inventory, read, seedFile as write } from "./helpers/migrate-instance";
import { testDirectory } from "./helpers/temp-directory";
import { deferred } from "./helpers/async";
import * as controller from "../../../scripts/deploy-controller.ts";
import * as locking from "../../../scripts/ops/lock.ts";
import type { Manager } from "../../../scripts/deploy-controller.ts";

type Request = (base: string, message: Record<string, unknown>) => Promise<unknown>;
type Probe = (status: unknown, release: string) => void;
type Preflight = (release: string) => { ok: boolean };
const legacyFiles = [
  "server.js",
  "history-worker.js",
  "webview/index.html",
  "webview/manifest.webmanifest",
];
const candidateFiles = [...legacyFiles, "pi-extension.mjs", "pi-bash-timeout.mjs"];
let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(testDirectory("yaat-job-"));
});
afterEach(() => vi.unstubAllEnvs());

const layoutMarker = "instance-layout-v1";
const pointers = ["current", "previous"];
const gc = (root: string, processes = "") =>
  controller.gcReleases({
    root,
    now: 86_401_001,
    listProcesses: () => Promise.resolve(processes),
  });
function releaseGcFixture() {
  const root = path.join(dir, ".yaat", "releases");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  function register(id: string, phase = "succeeded", fields = {}) {
    const release = path.join(root, `gen-${id}`);
    fs.mkdirSync(release);
    const status = write(
      path.join(root, "jobs", id, "status.json"),
      JSON.stringify({ id, phase, ...fields }),
    );
    fs.utimesSync(status, 1, 1);
    return release;
  }
  fs.mkdirSync(path.join(root, "jobs"), { mode: 0o700 });
  return { root, register };
}

describe.skipIf(process.platform === "win32")("release garbage collection", () => {
  it("protects archived pointers, live processes and unfinished jobs", async () => {
    const { root, register } = releaseGcFixture();
    for (const name of pointers) {
      register(name);
      fs.symlinkSync(`gen-${name}`, path.join(root, `pre-layout-${name}`));
    }
    const live = register("live");
    fs.mkdirSync(`${register("building", "building")}-prior`);
    register("queued", "queued");
    fs.mkdirSync(`${register("failed", "failed")}-prior`);
    const alias = path.join(dir, "alias");
    fs.symlinkSync(root, alias);
    expect(await gc(alias, `1337 node ${path.join(live, "server.js")}\n`)).toEqual({
      releases: ["gen-failed", "gen-failed-prior"],
      jobs: ["failed"],
    });
    expect(fs.statSync(path.join(root, "gen-building-prior")).isDirectory()).toBe(true);
    for (const name of pointers) fs.symlinkSync(`gen-${name}`, path.join(root, name));
    expect(await gc(alias, "7 node unrelated.js\n")).toEqual({
      releases: ["gen-live"],
      jobs: ["live"],
    });
  });

  it.each(["offline success", "rollback"])("keeps a verified fallback after %s", (scenario) => {
    const { root, register } = releaseGcFixture();
    register("healthy", "succeeded", { candidate: "gen-healthy" });
    if (scenario === "offline success") {
      register("broken", "failed");
      register("active", "succeeded", {
        mode: "offline",
        prior: "gen-broken",
        candidate: "gen-active",
      });
    } else {
      register("active");
      register("broken", "rolled_back", { candidate: "gen-broken", prior: "gen-active" });
    }
    for (const name of pointers) fs.symlinkSync("gen-active", path.join(root, name));
    return expect(gc(root)).resolves.toEqual({ releases: ["gen-broken"], jobs: ["broken"] });
  });
});

it("rebuilds the standalone Pi extension when a dependency changes", async () => {
  const repo = path.resolve(__dirname, "../../..");
  const service = path.join(dir, "service");
  const out = path.join(dir, "dist");
  for (const source of ["service/src", "shared"])
    fs.cpSync(path.join(repo, source), path.join(dir, source), { recursive: true });
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"), "dir");
  const child = spawn(process.execPath, [path.join(repo, "service/esbuild.mjs"), "--watch"], {
    cwd: service,
    env: { ...process.env, YAAT_BUILD_OUT_DIR: out },
    // The native esbuild service inherits stderr and the fixture cwd. Keep
    // its pipe open so `close` also waits for that service on Windows.
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.resume();
  const closed = once(child, "close");
  try {
    const bundle = path.join(out, "pi-extension.mjs");
    const original = "yaat-paired-prompt";
    const changed = "watch-test-new-pair-marker";
    await vi.waitFor(() => expect(read(bundle)).toContain(original), { timeout: 5_000 });
    const dep = path.join(service, "src/session/pi-recovery.ts");
    write(dep, read(dep).replaceAll(original, changed));
    await vi.waitFor(() => expect(read(bundle)).toContain(changed), { timeout: 5_000 });
    expect(read(bundle)).not.toContain(original);
  } finally {
    child.kill();
    await closed;
  }
}, 20_000);

function fixture(offline = false) {
  const root = path.join(dir, ".yaat", "releases");
  const job = path.join(root, "jobs/one");
  fs.mkdirSync(job, { recursive: true, mode: 0o700 });
  for (const file of offline ? [...candidateFiles, layoutMarker] : [layoutMarker])
    write(path.join(root, "gen-old", file), "prior fixture");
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
  };
  const manager = {
    verifyLauncher: vi.fn<Manager["verifyLauncher"]>(async () => {}),
    pid: vi.fn(() => Promise.resolve(running ? state.pid : undefined)),
    stop: vi.fn(() => {
      running = false;
    }),
    start: vi.fn(start),
    verify: vi.fn((pid: number, _release?: string) => {
      if (!running || pid !== state.pid) throw new Error("Service manager PID does not match");
    }),
    restart: vi.fn(start),
  };
  const stage = vi.fn((candidate: string) => {
    for (const file of [...candidateFiles, layoutMarker])
      write(path.join(candidate, file), "fixture");
  });
  const rpc = vi.fn((_base: string, msg: Record<string, unknown>) => {
    if (msg.cmd === "seal") {
      state.sealed = state.commitReady = true;
      state.committed = msg.commit === true;
      state.deployId = String(msg.deployId);
    }
    if (msg.cmd === "unseal") state.sealed = false;
    return Promise.resolve({ ...state });
  });
  const options = {
    root,
    job,
    id: "one",
    target,
    manager,
    stage: stage as (candidate: string) => void,
    offline,
    preflight: (() => ({ ok: true })) as Preflight | undefined,
    request: rpc as Request,
    probe: vi.fn<Probe>(),
    now: () => time,
    pause: (ms: number) => {
      time += ms;
    },
    timeoutMs: 1000,
  };
  return {
    root,
    manager,
    stage,
    probe: options.probe,
    state,
    rpc,
    options,
    afterStage: (change: (candidate: string) => void) => {
      options.stage = (candidate: string) => {
        stage(candidate);
        change(candidate);
      };
    },
    deploy: () => controller.deploy(options),
    current: () =>
      fs.lstatSync(path.join(root, "current"), { throwIfNoEntry: false })
        ? fs.readlinkSync(path.join(root, "current"))
        : null,
    hasTransaction: () => fs.existsSync(path.join(root, "transaction.json")),
    transaction: () => JSON.parse(read(path.join(root, "transaction.json"))) as unknown,
    previous: () => fs.readlinkSync(path.join(root, "previous")),
    cancel: () => fs.writeFileSync(path.join(job, "decision"), "cancel\n", { flag: "wx" }),
    onlyStatusRequests: () => rpc.mock.calls.every(([, request]) => request.cmd === "status"),
    status: () =>
      JSON.parse(read(path.join(job, "status.json"))) as {
        phase: string;
        preflight?: { issues: RuntimeReport["issues"] };
      },
  };
}

function expectNoSwitch(f: ReturnType<typeof fixture>, before: string | null = "gen-old") {
  expect(f.current()).toBe(before);
  const actions = [f.manager.restart, f.manager.stop, f.manager.start];
  expect(actions.flatMap((action) => action.mock.calls)).toEqual([]);
}

function legacyDist(f: ReturnType<typeof fixture>) {
  fs.unlinkSync(path.join(f.root, "current"));
  f.state.releaseId = "legacy";
  const legacy = path.join(f.options.target.installedRepoDir, "dist");
  for (const file of legacyFiles) write(path.join(legacy, file), "legacy fixture");
  write(path.join(legacy, layoutMarker), "");
  return legacy;
}

const socketError = (code: string) => Object.assign(new Error(`deploy.sock: ${code}`), { code });

describe.skipIf(process.platform === "win32")("offline cutover", () => {
  it("refuses direct deploy and prune calls while another imported deploy is staging", async () => {
    const f = fixture(true);
    const staged = deferred();
    const release = deferred();
    const first = controller.deploy({
      ...f.options,
      stage: async (candidate) => {
        staged.resolve();
        await release.promise;
        f.stage(candidate);
      },
    });
    try {
      await staged.promise;
      await expect(gc(f.root)).rejects.toThrow("release lock");
      await expect(f.deploy()).rejects.toThrow("release lock");
      expectNoSwitch(f);
    } finally {
      release.resolve();
      await first;
    }
  });

  it.each(["sealed", "missing", "incomplete"])("bypasses %s old admission", async (admission) => {
    const f = fixture(true);
    const legacy = admission === "missing";
    const prior = legacy ? "gen-one-prior" : "gen-old";
    if (legacy) legacyDist(f);
    const { pid, bootId } = f.state;
    Object.assign(f.state, { sealed: true, blockers: { workspaces: 1 } });
    f.options.request = async (base, msg) => {
      if (f.state.pid !== pid || admission === "sealed") return f.rpc(base, msg);
      if (legacy) throw socketError("ENOENT");
      return {};
    };
    const preflight = vi.fn(() => ({ ok: true }));
    f.options.preflight = preflight;
    const stop = f.manager.stop.getMockImplementation()!;
    f.manager.stop.mockImplementation(() => {
      const before = admission === "sealed" ? { pid, bootId } : { pid };
      expect(f.transaction()).toMatchObject({ id: "one", candidate: "gen-one", prior, before });
      expect(preflight).toHaveBeenCalledOnce();
      expect(f.current()).toBe(legacy ? null : "gen-old");
      return stop();
    });
    await f.deploy();
    expect(f.status()).toMatchObject({ phase: "succeeded", candidate: "gen-one", prior });
    expect([f.current(), f.previous()]).toEqual(["gen-one", prior]);
    if (legacy) expect(read(path.join(f.root, prior, "server.js"))).toBe("legacy fixture");
    expect(f.manager.stop).toHaveBeenCalledBefore(f.manager.start);
    expect(f.manager.restart).not.toHaveBeenCalled();
    expect(f.manager.verify).toHaveBeenCalledWith(f.state.pid);
    expect(f.probe).toHaveBeenCalledOnce();
    expect(f.hasTransaction()).toBe(false);
    expect(f.onlyStatusRequests()).toBe(true);
  });

  it.each([
    ["launcher", "launcher mismatch"],
    ["preflight", "startup blocker"],
    ["staged", "instance layout build marker"],
    ["legacy", "Missing release artifact: history-worker.js"],
    ["identity", "identity mismatch"],
    ["pid", "PID does not match"],
  ])("does not touch the service or pointers if %s fails", async (stage, diagnostic) => {
    const f = fixture(true);
    if (stage === "launcher") f.manager.verifyLauncher.mockRejectedValue(new Error(diagnostic));
    if (stage === "preflight") f.options.preflight = () => ({ ok: false });
    if (stage === "staged") fs.unlinkSync(path.join(f.root, "gen-old", layoutMarker));
    if (stage === "legacy") fs.unlinkSync(path.join(legacyDist(f), "history-worker.js"));
    if (stage === "identity") f.state.label = "wrong";
    if (stage === "pid") f.manager.pid.mockResolvedValue(1234);
    await expect(f.deploy()).rejects.toThrow(diagnostic);
    expect(f.status().phase).toBe("failed");
    if (stage === "preflight") expect(f.status()).toMatchObject({ preflight: { ok: false } });
    if (stage === "launcher") expect(f.stage).not.toHaveBeenCalled();
    expectNoSwitch(f, stage === "legacy" ? null : "gen-old");
    expect(fs.existsSync(path.join(f.root, "previous"))).toBe(false);
    expect(f.hasTransaction()).toBe(false);
    expect(f.onlyStatusRequests()).toBe(true);
  });

  function rollbackFixture(legacy = false) {
    const f = fixture(true);
    if (legacy) legacyDist(f);
    const prior = legacy ? "gen-one-prior" : "gen-old";
    const priorDir = path.join(f.root, prior);
    f.probe.mockImplementation((_status, release) => {
      if (release !== priorDir) throw new Error("bad candidate assets");
    });
    const start = f.manager.start.getMockImplementation()!;
    const started: Array<string | null> = [];
    f.manager.start.mockImplementation(() => {
      expect(f.hasTransaction()).toBe(true);
      started.push(f.current());
      return start();
    });
    return { ...f, prior, priorDir, started };
  }

  it.each(["ENOENT", "ECONNREFUSED"])("verifies socketless rollback after %s", async (code) => {
    const f = rollbackFixture();
    f.options.request = (base, msg) =>
      f.started.length === 2 ? Promise.reject(socketError(code)) : f.rpc(base, msg);
    await f.deploy();
    expect(f.status()).toMatchObject({ phase: "rolled_back", error: "bad candidate assets" });
    expect([f.current(), f.previous()]).toEqual([f.prior, f.prior]);
    expect(f.started).toEqual(["gen-one", f.prior]);
    expect(f.manager.stop).toHaveBeenCalledTimes(2);
    expect(f.manager.restart).not.toHaveBeenCalled();
    expect(f.manager.verify).toHaveBeenLastCalledWith(f.state.pid, f.priorDir);
    expect(f.probe).toHaveBeenLastCalledWith(
      expect.objectContaining({ port: f.state.port }),
      f.priorDir,
    );
    expect(f.hasTransaction()).toBe(false);
    expect(f.onlyStatusRequests()).toBe(true);
  });

  const candidateFaults = ["pid", "bootId", "missing socket"] as const;
  it.each(candidateFaults)("rejects the candidate's %s", async (fault) => {
    const f = fixture(true);
    const old = { ...f.state };
    f.options.request = async (base, msg) => {
      const status = await f.rpc(base, msg);
      if (status.releaseId !== "gen-one") return status;
      if (fault === "missing socket") throw socketError("ENOENT");
      return { ...status, [fault]: old[fault] };
    };
    const error =
      fault === "missing socket" ? "deploy.sock: ENOENT" : "Server has not changed boot";
    await f.deploy();
    expect(f.status()).toMatchObject({ phase: "rolled_back", error });
    expect(f.current()).toBe("gen-old");
    expect(f.probe).toHaveBeenCalledOnce();
    expect(f.probe.mock.calls[0][1]).toBe(path.join(f.root, "gen-old"));
    expect(f.hasTransaction()).toBe(false);
  });

  const rollbackFaults = [
    "identity mismatch",
    "EACCES",
    "invalid socket permissions",
    "manager PID mismatch",
  ];
  it.each(rollbackFaults)("requires manual recovery after %s on rollback", async (fault) => {
    const f = rollbackFixture();
    const badPid = fault === "manager PID mismatch";
    if (badPid)
      f.manager.pid.mockImplementation(() =>
        Promise.resolve(f.started.length === 2 ? 1234 : f.state.pid),
      );
    f.options.request = async (base, msg) => {
      const status = await f.rpc(base, msg);
      if (f.started.length !== 2) return status;
      if (fault === "identity mismatch") return { ...status, label: "other-service" };
      if (fault === "invalid socket permissions") throw new Error(fault);
      throw socketError(badPid ? "ENOENT" : fault);
    };
    await expect(f.deploy()).rejects.toThrow(badPid ? "PID does not match" : fault);
    expect(f.status()).toMatchObject({ phase: "failed", recoveryRequired: true });
    expect(f.hasTransaction()).toBe(true);
    expect(f.current()).toBe(f.prior);
    expect(f.started).toEqual(["gen-one", f.prior]);
    expect(f.probe.mock.calls.map(([, release]) => path.basename(release))).not.toContain(f.prior);
    expect(f.onlyStatusRequests()).toBe(true);
  });

  it("keeps the legacy rollback job through garbage collection", async () => {
    const f = rollbackFixture(true);
    await f.deploy();
    expect(f.status().phase).toBe("rolled_back");
    const status = path.join(f.options.job, "status.json");
    fs.utimesSync(status, 1, 1);
    expect(await gc(f.root)).toEqual({ releases: ["gen-one"], jobs: [] });
    expect(read(path.join(f.priorDir, "server.js"))).toBe("legacy fixture");
  });
});

describe("cutover safety", () => {
  // Windows CI has no installed-service lock or manager. Exercise the same cutover
  // policy with its platform primitives replaced, as we already do for the manager.
  beforeEach(() => {
    if (process.platform === "win32")
      vi.spyOn(locking, "withDeployLock").mockImplementation((_repo, operation) =>
        Promise.resolve().then(operation),
      );
  });
  afterEach(() => vi.restoreAllMocks());

  const preflights = ["ACP conflict", "bad config"];
  it.each(preflights)("preflights %s without writes", async (fault) => {
    const f = fixture(true);
    const base = path.join(dir, "instance");
    const home = path.join(dir, "home");
    f.options.target.baseDir = f.state.baseDir = base;
    for (const key of ["HOME", "USERPROFILE"]) vi.stubEnv(key, home);
    const pi = path.join(home, ".pi/agent");
    const pkg = "pi-antigravity-acp-provider";
    write(
      path.join(pi, `npm/node_modules/${pkg}/extensions/index.ts`),
      'throw Error("Loaded Pi extension");',
    );
    write(path.join(pi, "settings.json"), JSON.stringify({ packages: [`npm:${pkg}`] }));
    const store = "antigravity-acp-provider/gemini/antigravity-acp/acp_token.json";
    write(path.join(pi, store), '{"refresh_token":"synthetic-host"}');
    write(path.join(base, "state/pi-home", store), '{"refresh_token":"synthetic-managed"}');
    const blocked = fault === "bad config";
    write(path.join(base, "config.toml"), blocked ? "[pi.acp]\npermissions = 42" : "[pi]");
    const snapshot = () => [base, home].map((root) => inventory(root, "preflight"));
    const before = snapshot();
    f.options.preflight = undefined;
    f.afterStage((release) =>
      buildSync({
        entryPoints: [path.resolve(__dirname, "../../src/index.ts")],
        platform: "node",
        bundle: true,
        outfile: path.join(release, "server.js"),
      }),
    );
    f.options.request = () => {
      f.cancel();
      return Promise.resolve({});
    };
    if (blocked) await expect(f.deploy()).rejects.toThrow("startup blocker");
    else await f.deploy();
    const status = f.status();
    expect(status.phase).toBe(blocked ? "failed" : "cancelled");
    expect(status.preflight).toMatchObject({
      ok: !blocked,
      acpRemoteAuth: { value: "unverified offline" },
    });
    const code = blocked ? "CONFIG_INVALID" : "acp_auth_conflict";
    expect(status.preflight?.issues.map((issue) => issue.code)).toContain(code);
    expect(JSON.stringify(status)).not.toContain("synthetic-");
    expect(snapshot()).toEqual(before);
    expectNoSwitch(f);
  });

  it("fails closed if candidate preflight attempts a disk write", async () => {
    const f = fixture();
    const sentinel = write(path.join(dir, "live.json"), "original");
    f.options.preflight = undefined;
    const code = `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'changed')`;
    f.afterStage((candidate) => write(path.join(candidate, "server.js"), code));
    await expect(f.deploy()).rejects.toThrow("did not return a valid report");
    expect(read(sentinel)).toBe("original");
    expectNoSwitch(f);
  });

  it.each([
    ["active", layoutMarker, "instance layout build marker"],
    ["candidate", layoutMarker, "instance layout build marker"],
    ["candidate", "pi-extension.mjs", "Missing release artifact"],
    ["candidate", "pi-bash-timeout.mjs", "Missing release artifact: pi-bash-timeout.mjs"],
  ])("rejects %s without %s before sealing", async (release, file, error) => {
    const f = fixture();
    if (release === "active") fs.unlinkSync(path.join(f.root, "gen-old", file));
    else f.afterStage((candidate) => fs.unlinkSync(path.join(candidate, file)));
    await expect(f.deploy()).rejects.toThrow(error);
    expectNoSwitch(f);
    expect(f.onlyStatusRequests()).toBe(true);
  });
  it.each(["timed_out", "cancelled"])("does not switch on %s", async (phase) => {
    const f = fixture();
    f.state.blockers.workspaces = 1;
    if (phase === "cancelled") f.options.pause = () => f.cancel();
    await f.deploy();
    expect(f.status().phase).toBe(phase);
    expectNoSwitch(f);
    expect(fs.existsSync(path.join(f.root, "previous"))).toBe(false);
    expect(f.hasTransaction()).toBe(false);
    expect(f.onlyStatusRequests()).toBe(true);
  });

  it.each(["label", "bootId"] as const)("fails closed on changed %s", async (key) => {
    const f = fixture();
    if (key === "bootId") {
      f.state.blockers.workspaces = 1;
      f.options.pause = () => {
        f.state.bootId = "wrong";
      };
    } else f.state.label = "wrong";
    await expect(f.deploy()).rejects.toThrow("identity mismatch");
    expectNoSwitch(f);
    if (key === "label") expect(f.stage).not.toHaveBeenCalled();
  });

  const handoffs = ["lost reply", "lost reply and seal", "late reply and seal"];
  it.each(handoffs)("keeps the journal only for unverified handoff (%s)", async (scenario) => {
    const f = fixture();
    const sealed = scenario.endsWith("seal");
    const late = scenario.startsWith("late");
    const error = "unseal timed out";
    f.options.request = async (base, msg) => {
      if (msg.cmd === "unseal" && sealed) throw new Error(error);
      const reply = await f.rpc(base, msg);
      if (msg.commit === true) {
        if (!late) throw new Error("commit reply timed out");
        f.options.pause(2000);
      }
      return reply;
    };
    await expect(f.deploy()).rejects.toThrow(late ? error : "commit reply timed out");
    expect(f.status()).toMatchObject({ phase: "failed", recoveryRequired: sealed });
    expect(f.hasTransaction()).toBe(sealed);
    expect(f.state.sealed).toBe(sealed);
    expectNoSwitch(f);
  });

  const unix = it.skipIf(process.platform === "win32");
  unix("restarts the prior generation after bad assets", async () => {
    const f = fixture();
    f.probe.mockImplementation((_status, release) => {
      expect(f.hasTransaction()).toBe(true);
      if (path.basename(release) === "gen-one") throw new Error("bad static assets");
    });
    await f.deploy();
    expect(f.status().phase).toBe("rolled_back");
    expect([f.current(), f.previous()]).toEqual(["gen-old", "gen-old"]);
    expect(f.manager.restart).toHaveBeenCalledTimes(2);
    expect(f.hasTransaction()).toBe(false);
  });

  function launchd(body: string) {
    return controller.serviceManager("test", dir, {
      YAAT_SERVICE_OS: "Darwin",
      YAAT_PLIST_DIR: dir,
      YAAT_UID: "17",
      YAAT_LAUNCHCTL_BIN: executable(dir, "launchctl", body),
    });
  }

  unix("validates launchd's launcher and PID", async () => {
    const output = path.join(dir, "print");
    const manager = launchd(
      `if [[ "$*" = 'print gui/17/test' ]]; then cat ${shellQuote(output)}; else [[ "$*" = 'kickstart -k gui/17/test' ]]; fi`,
    );
    await expect(manager.verifyLauncher()).rejects.toThrow();
    const launcher = path.join(dir, "scripts/start-server.sh");
    const printed = (program: string, args = "") =>
      write(output, `gui/17/test = {\n\tprogram = ${program}\n${args}\tpid = 52\n}\n`);
    const args = `\targuments = {\n\t\t/bin/bash\n\t\t${launcher}\n\t}\n`;
    for (const [program, argumentsBlock] of [
      [launcher, ""],
      ["/bin/bash", args],
    ]) {
      printed(program, argumentsBlock);
      await manager.verify(52);
    }
    await expect(manager.verify(5)).rejects.toThrow("PID");
    for (const [program, argument] of [
      ["/bin/bash", args.replace(launcher, `-c\n\t\t${launcher}`)],
      ["/wrong/bash", args],
    ]) {
      printed(program, argument);
      await expect(manager.verifyLauncher()).rejects.toThrow("launcher");
    }
    await manager.restart();
  });

  it.skipIf(process.platform !== "darwin")("validates unloaded launchd plist", async () => {
    const manager =
      launchd(`if [[ $1 == print ]]; then echo 'Could not find service "test"' >&2; exit 113; fi
printf '%s\\n' "$@" >> ${shellQuote(path.join(dir, "calls"))}`);
    const plist = path.join(dir, "test.plist");
    const register = (launcher: string) =>
      write(plist, JSON.stringify({ Label: "test", ProgramArguments: ["/bin/bash", launcher] }));
    register("/wrong/scripts/start-server.sh");
    await expect(manager.verifyLauncher(true)).rejects.toThrow("plist launcher");
    register(path.join(dir, "scripts/start-server.sh"));
    await manager.verifyLauncher(true);
    await manager.stop();
    expect(await manager.pid()).toBeUndefined();
    await manager.start();
    expect(read(path.join(dir, "calls"))).toBe(`bootstrap\ngui/17\n${plist}\n`);
  });
});
