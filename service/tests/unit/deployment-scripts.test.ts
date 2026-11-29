import { execFile, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer as httpServer } from "node:http";
import { createServer as unixServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "@iarna/toml";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { modeOf, read, seedFile } from "./helpers/migrate-instance";

const scripts = resolve(__dirname, "../../../scripts");
const unixSuite = describe.skipIf(process.platform === "win32");
const shellTest = { timeout: 20_000 }; // One test can launch several independent shell commands.
const scriptNames = [
  "runtime-paths.sh",
  "runtime-pins.awk",
  "setup-prereqs.sh",
  "start-server.sh",
  "yaat-service.sh",
  "deploy-deferred.sh",
  "deploy-lock.sh",
  "deploy-controller.mjs",
];
// Only these host utilities are visible; installers and service managers stay stubbed.
const tools =
  "awk basename bash cat chmod date dirname env grep id mkdir mktemp mv printenv readlink rm sed sleep touch uname".split(
    " ",
  );
if (process.platform === "linux") tools.push("flock");
const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const configAt = (instance = base) => join(instance, "config.toml");
const traces = () => read(trace);
const traceLines = () => traces().trimEnd().split("\n");
const releasesDir = () => join(root, ".yaat/releases");
const deployArgs = (timeout = "600") => ["deploy-deferred", "--when-idle", "--timeout", timeout];
const installFlags = ["install", "--global=false", "--location=project", "--prefix"];
const localNpmInstallArgs = () => [...installFlags, root];
const scheduledJob = () => {
  const jobs = join(releasesDir(), "jobs");
  const [id] = readdirSync(jobs);
  return { id, job: join(jobs, id) };
};

function executable(dir: string, name: string, body: string) {
  return seedFile(join(dir, name), `#!/bin/bash\nset -eu\n${body}\n`, 0o755);
}
function link(target: string, path: string) {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

const traceArgs = `printf '%s\\n' "$@" >> "$TRACE"`;
const alternateRuntime = () => runtime(join(root, "other"), "v28.0.0", "other");
const prependPath = (dir: string) => `${dir}:${bin}`;

function runtime(dir: string, version: string, name: string) {
  const cmd = (tool: string, body: string) => executable(dir, tool, body);
  const traceCall = (tool: string, extra = "") =>
    `printf '%s\\n' '${name}-${tool}' "$@" ${extra} >> "$TRACE"`;
  return {
    node: cmd(
      "node",
      `if [[ \${1:-} = --version ]]; then echo ${version}; exit 0; fi\nexec ${shellQuote(process.execPath)} "$@"`,
    ),
    npm: cmd("npm", traceCall("npm", '"$(command -v node)" "$YAAT_PI_BIN"')),
    pi: cmd("pi", traceCall("pi")),
  };
}

let scratch: string, root: string, home: string, bin: string, base: string, trace: string;
let env: NodeJS.ProcessEnv;
let nvm: ReturnType<typeof runtime>;

beforeEach(() => {
  if (process.platform === "win32") return;
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "yaat deployment ")));
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
  root = join(scratch, "checkout");
  home = join(scratch, "home");
  bin = join(scratch, "bin");
  base = join(home, "service base");
  trace = join(scratch, "trace");
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const name of scriptNames) cpSync(join(scripts, name), join(root, "scripts", name));
  cpSync(join(scripts, "../config.example.toml"), join(root, "config.example.toml"));
  for (const tool of tools) {
    const source = ["/bin", "/usr/bin"].map((dir) => join(dir, tool)).find(existsSync);
    if (!source) throw new Error(`test requires ${tool}`);
    link(source, join(bin, tool));
  }
  executable(bin, "git", "exit 0");
  executable(bin, "curl", 'echo 200; printf "%s\\n" curl >> "$TRACE"');
  nvm = runtime(join(home, ".nvm", "versions", "node", "v26.13.1", "bin"), "v26.13.1", "nvm");
  env = {
    PATH: bin,
    HOME: home,
    TRACE: trace,
    AGENT_TEAM_BASE_DIR: base,
    YAAT_NO_DEFAULT_PATH: "1",
    YAAT_SETUP_OS: "Darwin",
    YAAT_SETUP_ARCH: "arm64",
    YAAT_SERVICE_OS: "Linux",
    YAAT_UID: "1000",
    YAAT_UNIT_DIR: join(scratch, "units"),
    YAAT_PLIST_DIR: join(scratch, "plists"),
    YAAT_DEPLOY_LOG: join(root, "deploy.log"),
    // Forbid accidental calls to the host's managers even where the fake PATH is bypassed.
    YAAT_SYSTEMCTL_BIN: join(bin, "systemctl"),
    YAAT_SYSTEMD_RUN_BIN: join(bin, "systemd-run"),
    YAAT_LAUNCHCTL_BIN: join(bin, "launchctl"),
  };
});

function run(script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = root) {
  const entry = join(root, "scripts", `${script}.sh`);
  const command = ["-c", 'umask 022; exec /bin/bash "$@"', "bash", entry, ...args];
  const result = spawnSync("/bin/bash", command, {
    cwd,
    encoding: "utf8",
    env: { ...env, ...extraEnv },
    timeout: 10000,
  });
  if (result.error) throw result.error;
  return result;
}

function ok(script: string, args: string[], extraEnv?: NodeJS.ProcessEnv, cwd?: string): string {
  const result = run(script, args, extraEnv, cwd);
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout;
}

function expectFailure(result: ReturnType<typeof run>, ...diagnostics: string[]) {
  expect(result.status, result.stdout).toBe(1);
  for (const diagnostic of diagnostics) expect(result.stderr).toContain(diagnostic);
}

it.skipIf(process.platform === "win32").each([true, false])(
  "schedules a separate launchd controller (bootstrap succeeds: %s)",
  (success) => {
    const darwin = { YAAT_SERVICE_OS: "Darwin" };
    const args = deployArgs();
    ok("yaat-service", [...args, "--dry-run"], darwin);
    expectAbsent(join(releasesDir(), "jobs"));
    executable(bin, "launchctl", `printf '%s\\n' "$@" > "$TRACE"; exit ${success ? 0 : 1}`);
    const result = run("yaat-service", args, darwin);
    expect(result.status, result.stderr).toBe(success ? 0 : 1);
    const { id, job } = scheduledJob();
    const controller = join(job, "controller.plist");
    expect(traceLines()).toEqual(["bootstrap", "gui/1000", controller]);
    const plist = read(controller);
    const log = join(base, "logs/deploy", `${id}.log`);
    const label = `com.yaat.deploy.${id}`;
    expectContains(plist, label, log, join(bin, "launchctl"), "--when-idle", base);
    expect(modeOf(log)).toBe(0o600);
    expect(modeOf(dirname(log))).toBe(0o700);
    expectAbsent(join(job, "controller.log"));
    expect(read(join(job, "status.json"))).toContain(success ? "queued" : "launch-failed");
  },
  shellTest.timeout,
);

it.skipIf(process.platform !== "linux")(
  "schedules staged deploy logging only in the systemd journal",
  shellTest,
  () => {
    executable(bin, "systemctl", '[ "$*" = "--user show-environment" ]');
    executable(bin, "systemd-run", 'printf "%s\\n" "$@" > "$TRACE"');
    expect(ok("yaat-service", deployArgs())).toContain("Scheduled safe deploy");
    const { id } = scheduledJob();
    const worker = join(root, "scripts/deploy-deferred.sh");
    const flags = [`--unit=yaat-deploy-${id}`, "--setenv=AGENT_TEAM_BASE_DIR"];
    expect(traceLines()).toEqual(
      expect.arrayContaining([...flags, worker, "--when-idle", "600", id]),
    );
    expectAbsent(base);
  },
);

it.skipIf(process.platform !== "darwin")(
  "records an early controller failure before unloading the LaunchAgent",
  shellTest,
  () => {
    executable(bin, "launchctl", `printf '%s\\n' "$@" >> ${shellQuote(trace)}`);
    ok("yaat-service", deployArgs("10"), { YAAT_SERVICE_OS: "Darwin" });
    const { id, job } = scheduledJob();
    const convert = ["-convert", "json", "-o", "-", join(job, "controller.plist")];
    const plist = JSON.parse(execFileSync("/usr/bin/plutil", convert, { encoding: "utf8" })) as {
      ProgramArguments: [string, ...string[]];
      EnvironmentVariables: NodeJS.ProcessEnv;
    };
    const [cmd, ...args] = plist.ProgramArguments;
    mkdirSync(join(base, "pi-agent-home")); // Force an early worker failure before the controller runs.
    const result = spawnSync(cmd, args, {
      env: { HOME: home, ...plist.EnvironmentVariables },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const calls = read(trace);
    expect(calls).toContain(`bootout\ngui/1000/com.yaat.deploy.${id}`);
    expect(calls).not.toContain("kickstart");
    expect(JSON.parse(read(join(job, "status.json")))).toMatchObject({
      phase: "failed",
      error: "controller-failed",
    });
  },
);

const englishForArtifacts =
  "default to English unless you explicitly request another language for that content";
function expectContains(text: string, ...parts: string[]) {
  for (const part of parts) expect(text).toContain(part);
}
function expectAbsent(...paths: string[]) {
  for (const path of paths) expect(existsSync(path), path).toBe(false);
}
const installWithoutBuild = ["install", "--no-start", "--no-build"];
const installArgs = [...installWithoutBuild, "--no-auth"];

function install(extraEnv?: NodeJS.ProcessEnv, cwd?: string) {
  return ok("yaat-service", installArgs, extraEnv, cwd);
}

function stubBundle(dir = join(root, "dist")) {
  seedFile(join(dir, "instance-layout-v1"), "");
  writeFileSync(
    join(dir, "server.js"),
    `console.log(JSON.stringify({
      args: process.argv.slice(2),
      base: process.env.AGENT_TEAM_BASE_DIR,
      cwd: process.cwd(),
      node: process.env.YAAT_NODE_BIN,
      npm: process.env.YAAT_NPM_BIN,
      pi: process.env.YAAT_PI_BIN,
      pins: process.env.YAAT_RUNTIME_PINS,
    }));`,
  );
}

function expectPins({ node, npm, pi }: ReturnType<typeof runtime>) {
  const config = configAt();
  expect(read(config)).toContain(
    `[runtime]\nnode = ${JSON.stringify(node)}\nnpm = ${JSON.stringify(npm)}\npi = ${JSON.stringify(pi)}\n`,
  );
  expect(modeOf(config)).toBe(0o600);
  expectAbsent(join(base, ".yaat-runtime-paths"));
}

function start(args: string[] = [], extraEnv?: NodeJS.ProcessEnv, cwd?: string): unknown {
  return JSON.parse(ok("start-server", args, extraEnv, cwd));
}

unixSuite("setup-prereqs.sh", shellTest, () => {
  it("finds nvm in a minimal env without running npm, Pi, or installer commands during --check", () => {
    executable(bin, "node", "echo v24.1.0");
    const agentDir = join(home, ".pi", "agent");
    const auth = '{"test":{"token":"dummy-auth-token"}}';
    for (const extension of ["pi-subagents", "pi-antigravity-acp-provider"]) {
      mkdirSync(join(agentDir, "npm", "node_modules", extension), { recursive: true });
    }
    writeFileSync(join(agentDir, "auth.json"), auth);
    const output = ok("setup-prereqs", ["--check", "--strict"]);
    for (const name of ["brew", "openssl", "python3", "pip3"]) {
      expect(output).toMatch(new RegExp(`\\[warn\\] ${name} .*\\(optional\\)`));
    }
    expectContains(output, ...Object.values(nvm));
    expect(output).not.toContain("dummy-auth-token");
    expect(read(join(agentDir, "auth.json"))).toBe(auth);
    expectAbsent(trace, base);
  });

  it("fails for missing required tools and only requires Pi auth and extensions in strict mode", () => {
    expect(ok("setup-prereqs", ["--check"])).toContain("auth.json not verified");
    expect(run("setup-prereqs", ["--strict"]).status).toBe(1);
    for (const [exe, diagnostic] of [
      [nvm.npm, "npm"],
      [nvm.pi, "pi"],
      [join(bin, "curl"), "curl"],
    ]) {
      rmSync(exe);
      const result = run("setup-prereqs", ["--check"]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`[missing] ${diagnostic}`);
    }
    expectAbsent(trace);
  });

  it("does not install optional tooling when required macOS tools are available", () => {
    const output = ok("setup-prereqs", ["--install", "--dry-run"]);
    expect(output).not.toMatch(/brew|openssl|python/i);
    expect(output).toContain("npm:pi-subagents");
    expectAbsent(trace, base);
  });
});

unixSuite("yaat-service.sh and start-server.sh", shellTest, () => {
  it.each(["Linux", "Darwin"])(
    "pins the verified runtime for %s without starting a service",
    (os) => {
      install({ YAAT_SERVICE_OS: os });
      expect(traces()).toBe("nvm-pi\n--version\n");
      const pins = configAt();
      expectPins(nvm);
      expect(readdirSync(base)).not.toContainEqual(expect.stringMatching(/^config\.toml\./));
      const service =
        os === "Linux" ? "units/agent-team-server.service" : "plists/com.yaat.server.plist";
      const registration = read(join(scratch, service));
      expectContains(registration, base, "scripts/start-server.sh");
      expect(modeOf(base)).toBe(0o700);
      if (os === "Darwin") {
        const logs = join(base, "logs");
        expect(modeOf(logs)).toBe(0o700);
        for (const log of ["server.out.log", "server.err.log"]) {
          expect(registration).toContain(join(logs, log));
          expect(modeOf(join(logs, log))).toBe(0o600);
        }
      } else {
        expect(registration).not.toMatch(/server\.(out|err)\.log/);
        expect(existsSync(join(base, "logs"))).toBe(false);
      }

      const other = alternateRuntime();
      const unrelated = { PATH: prependPath(join(root, "other")), YAAT_PI_BIN: other.pi };
      expect(ok("setup-prereqs", ["--check"], unrelated)).toContain(nvm.pi);
      stubBundle();
      expect(start([], unrelated)).toEqual({ args: [], base, cwd: root, ...nvm, pins });
      install({ YAAT_SERVICE_OS: os });
      expectPins(nvm);
      ok("yaat-service", installWithoutBuild, { ...unrelated, YAAT_SERVICE_OS: os });
      expectPins(other);
    },
  );

  it("preserves existing config comments and sections when re-pinning and tightens permissions", () => {
    const oldRuntime = runtime(join(root, 'résumé\\#" old'), "v26.3.0", "old");
    mkdirSync(join(base, "logs"), { recursive: true, mode: 0o755 });
    const config = configAt();
    const prefix =
      '[user]\nname = """\n[runtime]\nnode = a decoy\n"""\n  [ "runtime" ] # operator note\n';
    const suffix = "\n[workspace]\narchive_after_days = 4 # keep me\n";
    const withPins = ({ node, npm, pi }: ReturnType<typeof runtime>) =>
      prefix +
      `  node = ${JSON.stringify(node)} # node note\n  npm = ${JSON.stringify(npm)}\n  pi = ${JSON.stringify(pi)}\n` +
      suffix;
    writeFileSync(config, withPins(oldRuntime), { mode: 0o644 });
    stubBundle();
    expect(start()).toMatchObject({ node: oldRuntime.node, pi: oldRuntime.pi });
    install({ YAAT_SERVICE_OS: "Darwin" });
    expect(read(config)).toBe(withPins(nvm));
    expect(modeOf(config)).toBe(0o600);
    expect(modeOf(join(base, "logs"))).toBe(0o700);
  });

  it.each(["installed default", "explicit"])(
    "initializes and pins only config.toml (%s)",
    (mode) => {
      const explicit = mode === "explicit";
      const instance = explicit ? join(scratch, "explicit instance") : join(home, ".yaat");
      const unselected = { AGENT_TEAM_BASE_DIR: undefined };
      rmSync(join(home, ".nvm"), { recursive: true });
      const configRuntime = runtime(bin, process.version, "config");
      executable(bin, "npm", "exit 99");
      executable(bin, "pi", '[[ "$*" = --version && "$PI_OFFLINE" = 1 ]]');
      const flags = explicit ? ["--base-dir", instance] : [];
      const service = (args: string[]) => ok("yaat-service", [...args, ...flags], unselected);
      service(["init-config", "--dry-run"]);
      expectAbsent(instance);
      const output = service(["init-config"]);
      const configFile = configAt(instance);
      const generated = read(configFile);
      const parsed = parse(generated);
      expect(parsed.auth).toHaveProperty("password");
      const auth = parsed.auth as { password: string; session_secret: string };
      expect(auth.password).toMatch(/^[a-f0-9]{24}$/);
      expect(auth.session_secret).toMatch(/^[a-f0-9]{64}$/);
      expect(parsed.usage).toHaveProperty("pricing");
      expect(parsed).not.toHaveProperty("runtime");
      expect(generated).toContain('[user]\nlanguage = "简体中文"\n');
      expect(generated.split("[usage.pricing]")[1]).toBe(
        read(join(root, "config.example.toml")).split("[usage.pricing]")[1],
      );
      const note = `[note] [user].language is set to "简体中文" in ${configFile}`;
      expectContains(output, note, "user-facing chat language only", englishForArtifacts);

      const config = `# operator comment\n${generated}`;
      writeFileSync(configFile, config);
      for (const args of [["init-config"], [...installWithoutBuild, "--dry-run"]]) {
        service(args);
        expect(read(configFile)).toBe(config);
      }
      expectAbsent(join(scratch, "units"));
      service(installWithoutBuild);
      const installed = read(configFile);
      expect(installed).toContain("# operator comment\n");
      const { runtime: pins, ...remaining } = parse(installed);
      expect(remaining).toEqual(parsed);
      expect(pins).toEqual(configRuntime);
      expect(readdirSync(instance)).toEqual(["config.toml"]);
      expect(modeOf(instance)).toBe(0o700);
      expect(modeOf(configFile)).toBe(0o600);
      expect(readdirSync(root).sort()).toEqual(["config.example.toml", "scripts"]);
      expect(readdirSync(home)).toEqual(explicit ? [] : [".yaat"]);
      expect(read(join(scratch, "units/agent-team-server.service"))).toContain(
        `AGENT_TEAM_BASE_DIR=${instance}`,
      );

      stubBundle();
      const launched = start([], {
        AGENT_TEAM_BASE_DIR: explicit ? instance : undefined,
        YAAT_NODE_BIN: "/incorrect/node",
        YAAT_NPM_BIN: "/incorrect/npm",
        YAAT_PI_BIN: "/incorrect/pi",
      });
      expect(launched).toMatchObject({ ...configRuntime, base: instance, pins: configFile });
      expect(read(configFile)).toBe(installed);
    },
  );

  it("installs and launches the unauthenticated service in ~/.yaat without a base override", () => {
    const defaultEnv = { AGENT_TEAM_BASE_DIR: undefined };
    const instance = join(home, ".yaat");
    install(defaultEnv);
    stubBundle();
    expect(start([], defaultEnv)).toMatchObject({ base: instance, pins: configAt(instance) });
    expect(readdirSync(instance)).toEqual(["config.toml"]);
  });

  it("dispatches migration using Node 26 before pin and layout checks, with flags in either position", () => {
    const options = ["--base-dir", base, "--repo-dir", root];
    rmSync(join(root, "scripts/deploy-lock.sh"));
    mkdirSync(join(root, ".agent-team/releases"), { recursive: true });
    executable(bin, "python3", "exit 99");
    const migrator = join(root, "scripts/migrate-layout.mjs");
    writeFileSync(migrator, "console.log(JSON.stringify(process.argv.slice(1)));\n");
    for (const args of [
      ["migrate-layout", "--check", ...options],
      [...options, "migrate-layout", "--apply"],
    ]) {
      const forwarded = args.filter((arg) => arg !== "migrate-layout");
      const output = ok("yaat-service", args, {
        PATH: prependPath(dirname(nvm.node)),
        YAAT_NODE_BIN: "/invalid/service-pin",
      });
      expect(JSON.parse(output)).toEqual([migrator, ...forwarded]);
    }
    rmSync(nvm.node);
    executable(bin, "node", "echo v24.1.0");
    const unsupported = run("yaat-service", ["migrate-layout", "--check", ...options]);
    expectFailure(unsupported, "migrate-layout requires Node.js >= 26");
    expectAbsent(base, trace);
  });

  it.each(["Linux", "Darwin"])(
    "refuses unmigrated %s service commands without touching data or the manager",
    (os) => {
      const osEnv = { YAAT_SERVICE_OS: os };
      const legacy = join(base, "pi-agent-home");
      mkdirSync(legacy, { recursive: true });
      for (const args of [
        installArgs,
        ["init-config", "--force"],
        ["doctor", "--json"],
        ["deploy"],
        ["start"],
      ]) {
        expectFailure(
          run("yaat-service", args, osEnv),
          `legacy YAAT data at ${legacy}`,
          "migrate-layout --check",
        );
      }
      expect(readdirSync(base)).toEqual(["pi-agent-home"]);
      expectAbsent(join(root, ".yaat"), trace);
      const launcher = run("start-server", ["--doctor"], osEnv);
      expect(launcher.stderr).toContain(legacy);

      executable(bin, os === "Linux" ? "systemctl" : "launchctl", traceArgs);
      ok("yaat-service", ["status"], osEnv);
      ok("yaat-service", ["stop"], osEnv);
      expect(traces()).toContain(os === "Linux" ? "stop" : "bootout");
      expect(run("deploy-deferred", ["0"], osEnv).stderr).toContain(legacy);
    },
  );

  it("refuses init-config when a symlinked foreground base has an unmigrated root config", () => {
    const alias = join(scratch, "checkout link");
    symlinkSync(root, alias);
    const legacy = join(root, "config.toml");
    const original = "[telemetry]\nenabled = true\n";
    writeFileSync(legacy, original);
    const result = run("yaat-service", ["init-config", "--base-dir", join(alias, ".yaat")]);
    expectFailure(
      result,
      legacy,
      "migrate-layout --check",
      "./scripts/yaat-service.sh migrate-layout --apply",
    );
    expect(read(legacy)).toBe(original);
    expectAbsent(join(root, ".yaat"), trace);
  });

  it("guards old checkout deployment state when the instance is separate", () => {
    mkdirSync(join(root, ".agent-team", "releases"), { recursive: true });
    const result = run("yaat-service", ["doctor"]);
    expect(result.stderr).toContain(join(root, ".agent-team", "releases"));
    expectAbsent(base);
  });

  it("checks only the selected build's marker, including for offline doctor", () => {
    stubBundle();
    rmSync(join(root, "dist", "instance-layout-v1"));
    expect(run("start-server", ["--doctor"]).stderr).toContain("npm run build");
    const releases = releasesDir();
    const current = join(releases, "gen-fixture");
    stubBundle(current);
    symlinkSync("gen-fixture", join(releases, "current"));
    expect(start(["--doctor"])).toMatchObject({ args: ["--doctor"] });
    rmSync(join(current, "instance-layout-v1"));
    expect(run("start-server", ["--doctor"]).stderr).toContain(current);
  });

  it("does not run Pi or write pins in a service install dry-run", () => {
    const output = ok("yaat-service", ["install", "--dry-run", "--no-start"]);
    expectContains(output, "pin runtime", nvm.node, "run build");
    expectAbsent(base, trace);
  });

  it.each([
    [true, "[server]\n[workspace]\narchive_after_days = 14\n"],
    [true, '# [user]\n# language = "简体中文"\n[user]\n# language = "English"\nname = "You"\n'],
    [true, '[user]\nlanguage = "   " # blank\n'],
    [
      true,
      '[other]\nlanguage = "English"\n[user]\nname = "You"\n[user.profile]\nlanguage = "English"\n',
    ],
    [true, '[workspace]\ndescription = """\n[user]\nlanguage = "English"\n"""\n'],
    [true, '[user]\nlanguage = "\\uFEFF"\n'],
    [false, '  [ user ] # user settings\n  language = "English" # chat language\n'],
    [false, 'user = { language = "English" }\n'],
    [false, '[user]\nlanguage = """English"""\n'],
    [false, "user.language = '简体中文' # chat language\n"],
  ] as const)("prints the install language reminder: %s for TOML %j", (expectReminder, toml) => {
    const configPath = seedFile(configAt(), toml);
    function checkReminder(output: string) {
      if (expectReminder)
        expect(output).toContain(`[note] [user].language is not set in ${configPath}`);
      else expect(output).not.toContain("[user].language");
    }
    const bashFallbackOutput = install();
    checkReminder(bashFallbackOutput);
    if (expectReminder) {
      expectContains(bashFallbackOutput, "defaults to model choice", englishForArtifacts);
    }

    // Exercise the python3 tomllib inspection path when available.
    const python = ["/usr/bin/python3", "/usr/local/bin/python3"].find(existsSync);
    if (python && spawnSync(python, ["-c", "import tomllib"]).status === 0) {
      const pyDir = join(root, "pybin");
      link(python, join(pyDir, "python3"));
      checkReminder(install({ PATH: prependPath(pyDir) }));
    }

    // Exercise the @iarna/toml inspection path too.
    const tomlModule = resolve(__dirname, "../../../node_modules/@iarna/toml");
    if (existsSync(tomlModule)) {
      link(tomlModule, join(root, "node_modules/@iarna/toml"));
      checkReminder(install());
    }
  });

  it("forwards --doctor --json even if config and Pi are missing and does not write", () => {
    expectFailure(run("start-server", ["--doctor"]), "dist/server.js not found");
    rmSync(nvm.pi);
    stubBundle();
    const diagnostic: unknown = start(["--doctor", "--json"]);
    expect(diagnostic).toEqual({ args: ["--doctor", "--json"], base, cwd: root, node: nvm.node });
    expect(JSON.parse(ok("yaat-service", ["doctor", "--json", "--base-dir", base]))).toEqual(
      diagnostic,
    );
    expectFailure(run("start-server", []), "config.toml not found");
    expectAbsent(trace, base);
  });

  it("keeps production runtime pins even when a workspace dev Pi is first on PATH", () => {
    install();
    stubBundle();
    const other = alternateRuntime();
    const devBin = join(root, "node_modules/.bin");
    link(other.pi, join(devBin, "pi"));
    const unrelated = { PATH: prependPath(`${devBin}:${join(root, "other")}`) };
    const expected = { pi: nvm.pi, pins: configAt() };
    expect(start([], unrelated)).toMatchObject(expected);
    rmSync(nvm.pi);
    expect(start([], unrelated)).toMatchObject(expected);
    expect(start(["--doctor"], unrelated)).toMatchObject(expected);
    expect(run("setup-prereqs", ["--check"], unrelated).status).toBe(1);
    rmSync(nvm.node);
    expect(run("start-server", ["--doctor"], unrelated).stderr).toContain(
      `executable: ${nvm.node}`,
    );
    expect(existsSync(other.node)).toBe(true);
  });

  it("rejects malformed pins without evaluating their contents", () => {
    install();
    stubBundle();
    const pins = configAt();
    writeFileSync(
      pins,
      `[runtime]\nnode = '$(printf evaluated >> "$TRACE")'\nnpm = '${nvm.npm}'\npi = '${nvm.pi}'\n`,
    );
    const previousTrace = traces();
    expectFailure(run("start-server", ["--doctor"]), `invalid runtime pins in ${pins}`);
    expect(traces()).toBe(previousTrace);
  });
});

unixSuite("runtime-paths.sh version managers", shellTest, () => {
  it.each(["directory", "files"])(
    "pins fnm's version bin instead of multishell %s links",
    (links) => {
      const installation = join(home, ".local/share/fnm/node-versions/v26.3.0/installation");
      const fnm = runtime(join(installation, "bin"), "v26.3.0", "fnm");
      const multishell = join(root, "fnm_multishells", "transient");
      const shellBin = join(multishell, "bin");
      if (links === "directory") link(installation, multishell);
      else for (const [name, target] of Object.entries(fnm)) link(target, join(shellBin, name));

      const active = { PATH: prependPath(shellBin), FNM_MULTISHELL_PATH: multishell };
      install(links === "files" ? { ...active, YAAT_NODE_BIN: join(shellBin, "node") } : active);
      expectPins(fnm);
      rmSync(multishell, { recursive: true });
      stubBundle();
      expect(start([], undefined, home)).toMatchObject({ node: fnm.node, pi: fnm.pi });
    },
  );

  it("resolves only discovered mise shims in the install repo and pins their physical bins", () => {
    const data = join(home, "custom mise data");
    const shims = join(data, "shims");
    const mise = runtime(join(data, "installs/node/26.3.0/bin"), "v26.3.0", "mise");
    rmSync(mise.npm);
    rmSync(mise.pi);
    const npmDir = join(data, "npm", "bin");
    const piDir = join(data, "pi", "bin");
    executable(npmDir, "npm-cli.js", 'printf "%s\\n" "$PWD" "$(command -v node)" "$@" >> "$TRACE"');
    const npm = join(npmDir, "npm");
    symlinkSync("npm-cli.js", npm);
    const pi = executable(piDir, "pi", traceArgs);
    const nodeAlias = join(data, "installs/node/latest");
    symlinkSync("26.3.0", nodeAlias);
    for (const name of ["node", "npm", "pi"]) {
      executable(shims, name, 'printf "%s\\n" shim >> "$TRACE"; exit 1');
    }
    executable(
      bin,
      "mise",
      `[[ $1 = which ]]
printf '%s\\n' "$PWD:$2" >> "$TRACE"
case "$2" in
  node) echo ${shellQuote(join(nodeAlias, "bin/node"))} ;;
  npm) echo ${shellQuote(npm)} ;;
  pi) echo ${shellQuote(pi)} ;;
esac`,
    );
    const active = { PATH: prependPath(shims), MISE_DATA_DIR: data };
    const checked = ok("setup-prereqs", ["--check"], active, home);
    expectContains(checked, mise.node, npm, pi);
    expect(traces()).toBe(`${root}:node\n${root}:npm\n${root}:pi\n`);
    writeFileSync(trace, "");

    ok("yaat-service", ["install-deps"], active, home);
    const resolved = [`${root}:node`, `${root}:npm`];
    expect(traceLines()).toEqual([...resolved, root, mise.node, ...localNpmInstallArgs()]);
    expectAbsent(base, join(scratch, "units"), join(scratch, "plists"));
    writeFileSync(trace, "");

    install(active, home);
    expectPins({ node: mise.node, npm, pi });
    const installTrace = `${root}:node\n${root}:npm\n${root}:pi\n--version\n`;
    expect(traces()).toBe(installTrace);
    stubBundle();
    expect(start([], active, home)).toMatchObject({ node: mise.node, pi });
    expect(traces()).toBe(installTrace);
  });

  it("does not pin a mise response that still points to a shim", () => {
    const shims = join(home, ".local/share/mise/shims");
    const shim = executable(shims, "node", 'printf "%s\\n" shim >> "$TRACE"; echo v26.9.0');
    executable(bin, "mise", `echo ${shellQuote(shim)}`);
    install({ PATH: prependPath(shims) });
    expectPins(nvm);
    expect(traces()).not.toContain("shim");
  });

  it.each([
    ["fnm", ".local/share/fnm/node-versions/v26.3.0/installation/bin"],
    ["mise", ".local/share/mise/installs/node/26.3.0/bin"],
  ])("finds a standard %s installation with no activated manager", (manager, dir) => {
    rmSync(join(home, ".nvm"), { recursive: true });
    const installed = runtime(join(home, dir), "v26.3.0", manager);
    expect(ok("setup-prereqs", ["--check"])).toContain(installed.node);
    expectAbsent(trace);
    install();
    expectPins(installed);
  });
});

unixSuite("yaat-service.sh install-deps", shellTest, () => {
  it("uses the requested instance pins instead of the caller's runtime without changing the instance", () => {
    const instance = join(home, "installed instance");
    ok("yaat-service", [...installArgs, "--base-dir", instance]);
    const configPath = configAt(instance);
    const config = read(configPath);
    const other = alternateRuntime();
    rmSync(nvm.pi);
    writeFileSync(trace, "");

    const caller = {
      PATH: prependPath(dirname(other.node)),
      YAAT_NODE_BIN: other.node,
      YAAT_NPM_BIN: other.npm,
    };
    ok("yaat-service", ["install-deps", "--base-dir", instance], caller, home);
    expect(traceLines()).toEqual(["nvm-npm", ...localNpmInstallArgs(), nvm.node, nvm.pi]);
    expect(read(configPath)).toBe(config);
    expectAbsent(join(instance, ".yaat-runtime-paths"), base);
  });

  it("prints the local install command without invoking npm or creating instance files in dry-run", () => {
    const output = ok("yaat-service", ["install-deps", "--dry-run"], undefined, home);
    expect(output).toContain("[dry-run]");
    expect(output.replaceAll("\\ ", " ")).toContain(nvm.npm);
    expect(output).toContain("install --global=false --location=project --prefix");
    expectAbsent(trace, base, join(scratch, "units"));
  });
});

unixSuite("staged maintenance from the external shell", shellTest, () => {
  const legacyCommands = [
    ["yaat-service", ["deploy"]],
    ["yaat-service", ["deploy-deferred", "0"]],
    ["deploy-deferred", ["0"]],
  ] as const;

  it("previews without writes and rejects conflicting options before any actions", () => {
    expectContains(
      ok("yaat-service", ["deploy", "--offline", "--dry-run", "--verify"]),
      "npm test before staging",
      "stop, switch, start",
    );
    for (const command of ["start", "deploy-deferred", "deploy-gc"])
      expectFailure(run("yaat-service", ["--offline", command]), "only supported with deploy");
    expectFailure(run("yaat-service", ["deploy", "--offline", "--no-build"]), "--no-build");
    expectAbsent(trace, base, join(root, ".yaat"));
  });

  it("does not create a job or change pointers if another deploy holds the lock", () => {
    const current = join(releasesDir(), "current");
    link("gen-keep", current);
    const result = spawnSync(
      "/bin/bash",
      [
        "-c",
        "REPO_DIR=$PWD; source scripts/deploy-lock.sh; deploy_lock && scripts/yaat-service.sh deploy --offline --verify",
      ],
      { cwd: root, env, encoding: "utf8" },
    );
    expectFailure(result, "Another deploy holds the release lock");
    expect(readlinkSync(current)).toBe("gen-keep");
    expectAbsent(
      trace,
      base,
      join(releasesDir(), "jobs"),
      join(releasesDir(), "previous"),
      join(releasesDir(), "transaction.json"),
    );
  });

  it("distinguishes a staged checkout from orphaned and corrupt transactions", () => {
    const journal = join(releasesDir(), "transaction.json");
    link("gen-keep", join(releasesDir(), "current"));
    for (const [script, args] of legacyCommands)
      expectFailure(
        run(script, [...args]),
        "deploy-deferred --when-idle --timeout",
        "deploy --offline",
      );
    const status = seedFile(
      join(releasesDir(), "jobs/lost/status.json"),
      JSON.stringify({ id: "lost", phase: "restarting" }),
    );
    for (const record of [
      "{",
      JSON.stringify({
        id: "lost",
        candidate: "gen-lost",
        prior: "gen-keep",
        controllerPid: process.pid,
      }),
    ]) {
      writeFileSync(journal, record);
      for (const [script, args] of [
        ...legacyCommands,
        ["yaat-service", ["deploy", "--offline", "--verify"]] as const,
      ]) {
        const result = run(script, [...args]);
        expectFailure(result, "manually inspect transaction.json, current, and the target unit");
        expect(result.stderr).not.toMatch(/deploy --offline|deploy-deferred|deploy-status/);
      }
      expect(read(journal)).toBe(record);
      expect(readlinkSync(join(releasesDir(), "current"))).toBe("gen-keep");
      expect(readdirSync(join(releasesDir(), "jobs"))).toEqual(["lost"]);
      expect(JSON.parse(read(status))).toMatchObject({ phase: "restarting" });
      expectAbsent(trace, base, join(releasesDir(), "previous"));
    }
  });

  it("cuts over a stopped service and routes concurrent callers to the live job", async () => {
    // Short private socket path also works under macOS's Unix socket length limit.
    const instance = realpathSync(mkdtempSync("/tmp/yaat-maint-"));
    onTestFinished(() => rmSync(instance, { recursive: true, force: true }));
    const runDir = join(instance, "run");
    mkdirSync(runDir, { mode: 0o700 });
    const prior = join(releasesDir(), "gen-old");
    mkdirSync(prior, { recursive: true, mode: 0o700 });
    link("gen-old", join(releasesDir(), "current"));
    for (const file of [
      "instance-layout-v1",
      "server.js",
      "history-worker.js",
      "webview/index.html",
      "webview/manifest.webmanifest",
    ])
      seedFile(join(prior, file), "old");
    const manifest = '{"icons":[{"src":"/icons/test.png"}]}';
    const doctor = JSON.stringify({
      facts: {
        startup: { value: "offline checks passed" },
        acpRemoteAuth: { value: "unverified offline" },
      },
      issues: [],
    });
    executable(
      dirname(nvm.npm),
      "npm",
      `echo "$*" >> "$TRACE"
if [[ \${2:-} == build ]]; then
  cd "$YAAT_BUILD_OUT_DIR"; mkdir -p webview/icons; touch instance-layout-v1 history-worker.js pi-extension.mjs webview/index.html
  printf %s ${shellQuote(manifest)} > webview/manifest.webmanifest; printf icon > webview/icons/test.png
  printf %s ${shellQuote(`console.log(${JSON.stringify(doctor)});`)} > server.js
fi`,
    );
    const running = join(instance, "started");
    executable(
      bin,
      "systemctl",
      `echo "$*" >> "$TRACE"
case "$*" in
  *ExecStart*) echo ${shellQuote(`{ path=${root}/scripts/start-server.sh ; }`)} ;;
  *MainPID*) if [[ -f ${shellQuote(running)} ]]; then echo ${process.pid}; else echo 0; fi ;;
  *' stop '*)
    # These callers see the actual lock, journal, and controller process.
    for entry in 'yaat-service.sh deploy' 'deploy-deferred.sh 0'; do
      if scripts/$entry >> "$TRACE" 2>&1; then exit 91; fi
    done ;;
  *' start '*) touch ${shellQuote(running)} ;;
  *) exit 92 ;;
esac`,
    );
    const hits: string[] = [];
    const http = httpServer((req, res) => {
      hits.push(req.url!);
      res.end(req.url === "/manifest.webmanifest" ? manifest : "icon");
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const port = (http.address() as AddressInfo).port;
    const calls: string[] = [];
    const sock = unixServer((client) =>
      client.once("data", (data) => {
        calls.push((JSON.parse(data.toString()) as { cmd: string }).cmd);
        client.end(
          JSON.stringify(
            existsSync(running)
              ? {
                  installedRepoDir: root,
                  baseDir: instance,
                  label: "maintenance-test",
                  releaseId: readlinkSync(join(releasesDir(), "current")),
                  port,
                  pid: process.pid,
                  bootId: "new",
                  sealed: false,
                  blockers: {},
                }
              : { error: "old endpoint unavailable" },
          ),
        );
      }),
    );
    try {
      const socket = join(runDir, "deploy.sock");
      sock.listen(socket);
      await once(sock, "listening");
      chmodSync(socket, 0o600);
      const { stdout } = await promisify(execFile)(
        join(root, "scripts/yaat-service.sh"),
        [
          "deploy",
          "--offline",
          "--verify",
          "--base-dir",
          instance,
          "--label",
          "maintenance-test",
          "--port",
          String(port),
        ],
        { cwd: root, env, timeout: 12000 },
      );
      const { id, job } = scheduledJob();
      expect(stdout).toContain(`Offline deploy ${id}: succeeded`);
      expect(JSON.parse(read(join(job, "status.json")))).toMatchObject({
        id,
        mode: "offline",
        phase: "succeeded",
      });
      expect(traceLines().filter((line) => line.includes(`deploy-status ${id}`))).toHaveLength(2);
      expect(traces()).toMatch(/run check\ntest\nrun build -w webview/);
      expect(readlinkSync(join(releasesDir(), "current"))).toBe(`gen-${id}`);
      expect(readlinkSync(join(releasesDir(), "previous"))).toBe("gen-old");
      expect(calls).toEqual(["status", "status"]);
      expect(hits).toEqual(["/manifest.webmanifest", "/icons/test.png"]);
      expectAbsent(join(releasesDir(), "transaction.json"));
    } finally {
      sock.close();
      http.close();
    }
  });
});

unixSuite("deploy-deferred.sh", shellTest, () => {
  it("uses the installed runtime for deploys from a different PATH", () => {
    install();
    const other = alternateRuntime();
    const unrelated = { PATH: prependPath(dirname(other.node)) };
    executable(bin, "systemctl", 'printf "%s\\n" "systemctl $*" >> "$TRACE"');
    executable(bin, "systemd-run", traceArgs);
    ok("yaat-service", ["deploy", "--verify", "--wait", "0"], unrelated);
    expect(traces()).toContain(`nvm-npm\nrun\ncheck\n${nvm.node}\n${nvm.pi}\n`);
    expect(traces()).toContain("systemctl --user restart agent-team-server.service");
    rmSync(nvm.pi);
    ok("yaat-service", ["deploy-deferred", "0"], unrelated);
    for (const key of ["AGENT_TEAM_BASE_DIR", "YAAT_NODE_BIN", "YAAT_PI_BIN"])
      expect(traces()).toContain(`--setenv=${key}`);
    expect(traces()).toContain(join(root, "scripts", "deploy-deferred.sh"));

    writeFileSync(trace, "");
    ok("deploy-deferred", ["0"], {
      ...unrelated,
      YAAT_DEPLOY_RESTART_CMD: 'printf "%s\\n" "fake restart" >> "$TRACE"',
    });
    expect(traces()).toBe(`nvm-npm\nrun\nbuild\n${nvm.node}\n${nvm.pi}\nfake restart\ncurl\n`);
    expect(read(env.YAAT_DEPLOY_LOG!)).toContain("health check ok");
    expect(modeOf(join(root, ".yaat"))).toBe(0o700);
    expect(modeOf(join(root, ".yaat", "deploy.lock"))).toBe(0o600);
    ok("deploy-deferred", ["0"], { YAAT_DEPLOY_LOG: undefined, YAAT_DEPLOY_RESTART_CMD: ":" });
    expect(read(join(base, "logs", "deploy.log"))).toContain("health check ok");
    expect(modeOf(join(base, "logs", "deploy.log"))).toBe(0o600);
  });
});
