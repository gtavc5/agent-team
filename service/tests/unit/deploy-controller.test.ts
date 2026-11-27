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
  manager: { restart(): Promise<void>; verify(pid: number): Promise<void> };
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
  serviceManager(
    label: string,
    repo: string,
    env: NodeJS.ProcessEnv,
  ): Options["manager"] & { verifyLauncher(): Promise<void> };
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
const candidateFiles = [
  ...legacyFiles,
  "pi-panel-bridge.ts",
  "pi-rate-limit.ts",
  "pi-quota.ts",
  "quota-schema.ts",
  "acp-readiness.ts",
  "quota/antigravity.ts",
  "quota/kimi-coding.ts",
  "quota/oauth.ts",
  "quota/openai-codex.ts",
  "quota/pi-adapters.ts",
  "quota/pi-context.ts",
  "quota/registry.ts",
];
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
    { mtime = 1, prior, candidate }: { mtime?: number; prior?: string; candidate?: string } = {},
  ) {
    const release = path.join(root, `gen-${id}`);
    fs.mkdirSync(release);
    const status = path.join(jobs, id, "status.json");
    write(status, JSON.stringify({ id, phase, prior, candidate }));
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

it("re-publishes backend extensions when watch-only source files change or disappear", async () => {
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
    const bridge = "pi-panel-bridge.ts";
    const extra = "quota/watch-only.ts";
    const src = (name: string) => path.join(service, "src/session", name);
    const dst = (name: string) => path.join(out, name);
    const published = (name: string, marker: string) =>
      vi.waitFor(
        () => {
          expect(read(dst(name))).toContain(marker);
        },
        { timeout: 5_000 },
      );
    await published(bridge, "function piPanelBridge");
    fs.appendFileSync(src(bridge), "\n// test edit\n");
    await published(bridge, "// test edit");
    fs.writeFileSync(src(extra), "export const watched = true;\n");
    await published(extra, "watched = true");
    fs.unlinkSync(src(extra));
    await vi.waitFor(() => expect(fs.existsSync(dst(extra))).toBe(false), { timeout: 5_000 });
  } finally {
    child.kill();
    await closed;
  }
}, 20_000);

function fixture() {
  const root = path.join(dir, ".yaat", "releases");
  const job = path.join(root, "jobs/one");
  fs.mkdirSync(job, { recursive: true });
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
  const manager = {
    verify: vi.fn(() => Promise.resolve()),
    restart: vi.fn(() => {
      state.pid++;
      state.bootId = `boot-${state.pid}`;
      state.releaseId = fs.readlinkSync(path.join(root, "current"));
      state.sealed = state.committed = state.commitReady = false;
      return Promise.resolve();
    }),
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

  it("rejects a staged build missing a nested quota artifact before sealing", async () => {
    const f = fixture();
    f.afterStage((candidate) => fs.unlinkSync(path.join(candidate, "quota/oauth.ts")));
    await expect(f.deploy()).rejects.toThrow("Missing release artifact: quota/oauth.ts");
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
    fs.unlinkSync(path.join(f.root, "current"));
    f.state.releaseId = "legacy";
    const legacy = path.join(f.options.target.installedRepoDir, "dist");
    for (const file of legacyFiles) write(path.join(legacy, file), "legacy fixture");
    fs.writeFileSync(path.join(legacy, layoutMarker), "");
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
