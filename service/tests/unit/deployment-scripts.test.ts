import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "@iarna/toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const scripts = resolve(__dirname, "../../../scripts");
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
const tools = [
  "awk",
  "basename",
  "cat",
  "chmod",
  "date",
  "dirname",
  "env",
  ...(process.platform === "linux" ? ["flock"] : []),
  "grep",
  "id",
  "mkdir",
  "mktemp",
  "mv",
  "printenv",
  "readlink",
  "rm",
  "sed",
  "sleep",
  "touch",
  "uname",
];
const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

function executable(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
  return path;
}

function runtime(dir: string, version: string, name: string) {
  mkdirSync(dir, { recursive: true });
  const node = executable(
    dir,
    "node",
    `if [[ \${1:-} = --version ]]; then echo ${version}; exit 0; fi
exec ${shellQuote(process.execPath)} "$@"`,
  );
  const npm = executable(
    dir,
    "npm",
    `printf '%s\\n' '${name}-npm' "$@" "$(command -v node)" "$YAAT_PI_BIN" >> "$TRACE"`,
  );
  const pi = executable(dir, "pi", `printf '%s\\n' '${name}-pi' "$@" >> "$TRACE"`);
  return { node, npm, pi };
}

let scratch: string;
let root: string;
let home: string;
let bin: string;
let base: string;
let trace: string;
let env: NodeJS.ProcessEnv;
let nvm: ReturnType<typeof runtime>;

beforeEach(() => {
  if (process.platform === "win32") return;
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "yaat deployment ")));
  root = join(scratch, "checkout");
  home = join(scratch, "home");
  bin = join(scratch, "bin");
  base = join(home, "service base");
  trace = join(scratch, "trace");
  for (const dir of [bin, home, join(root, "scripts")]) mkdirSync(dir, { recursive: true });
  for (const name of scriptNames) cpSync(join(scripts, name), join(root, "scripts", name));
  cpSync(join(scripts, "../config.example.toml"), join(root, "config.example.toml"));
  for (const tool of ["bash", ...tools]) {
    const source = ["/bin", "/usr/bin"].map((dir) => join(dir, tool)).find(existsSync);
    if (!source) throw new Error(`test requires ${tool}`);
    symlinkSync(source, join(bin, tool));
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

afterEach(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

function run(script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd = root) {
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      'umask 022; exec /bin/bash "$@"',
      "bash",
      join(root, "scripts", `${script}.sh`),
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...env, ...extraEnv },
      timeout: 10000,
    },
  );
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function ok(script: string, args: string[], extraEnv?: NodeJS.ProcessEnv, cwd?: string): string {
  const result = run(script, args, extraEnv, cwd);
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout;
}

it.skipIf(process.platform === "win32").each([true, false])(
  "schedules a separate launchd controller (bootstrap succeeds: %s)",
  (success) => {
    const darwin = { YAAT_SERVICE_OS: "Darwin" };
    const args = ["deploy-deferred", "--when-idle", "--timeout", "600"];
    ok("yaat-service", [...args, "--dry-run"], darwin);
    const jobs = join(root, ".yaat/releases/jobs");
    expect(existsSync(jobs)).toBe(false);
    executable(bin, "launchctl", `printf '%s\\n' "$@" > "$TRACE"; exit ${success ? 0 : 1}`);
    const result = run("yaat-service", args, darwin);
    expect(result.status, result.stderr).toBe(success ? 0 : 1);
    const [id] = readdirSync(jobs);
    const job = join(jobs, id);
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([
      "bootstrap",
      "gui/1000",
      join(job, "controller.plist"),
    ]);
    const plist = readFileSync(join(job, "controller.plist"), "utf8");
    for (const field of [
      `com.yaat.deploy.${id}`,
      join(base, "logs", "deploy", `${id}.log`),
      join(bin, "launchctl"),
      "--when-idle",
      base,
    ])
      expect(plist).toContain(field);
    expect(modeOf(join(base, "logs", "deploy", `${id}.log`))).toBe(0o600);
    expect(modeOf(join(base, "logs", "deploy"))).toBe(0o700);
    expect(existsSync(join(job, "controller.log"))).toBe(false);
    expect(readFileSync(join(job, "status.json"), "utf8")).toContain(
      success ? "queued" : "launch-failed",
    );
  },
);

it.skipIf(process.platform !== "linux")(
  "schedules staged deploy logging only in the systemd journal",
  () => {
    executable(bin, "systemctl", '[ "$*" = "--user show-environment" ]');
    executable(bin, "systemd-run", 'printf "%s\\n" "$@" > "$TRACE"');
    const args = ["deploy-deferred", "--when-idle", "--timeout", "600"];
    expect(ok("yaat-service", args)).toContain("Scheduled safe deploy");
    const [id] = readdirSync(join(root, ".yaat", "releases", "jobs"));
    expect(traces().trimEnd().split("\n")).toEqual(
      expect.arrayContaining([
        `--unit=yaat-deploy-${id}`,
        "--setenv=AGENT_TEAM_BASE_DIR",
        join(root, "scripts", "deploy-deferred.sh"),
        "--when-idle",
        "600",
        id,
      ]),
    );
    expect(existsSync(base)).toBe(false);
  },
);

it.skipIf(process.platform !== "darwin")(
  "records an early controller failure before unloading the LaunchAgent",
  () => {
    executable(bin, "launchctl", `printf '%s\\n' "$@" >> ${shellQuote(trace)}`);
    ok("yaat-service", ["deploy-deferred", "--when-idle", "--timeout", "10"], {
      YAAT_SERVICE_OS: "Darwin",
    });
    const jobs = join(root, ".yaat/releases/jobs");
    const [id] = readdirSync(jobs);
    const job = join(jobs, id);
    const plist = spawnSync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", join(job, "controller.plist")],
      { encoding: "utf8" },
    );
    const {
      ProgramArguments: [cmd, ...args],
      EnvironmentVariables,
    } = JSON.parse(plist.stdout) as {
      ProgramArguments: [string, ...string[]];
      EnvironmentVariables: Record<string, string>;
    };
    mkdirSync(join(base, "pi-agent-home")); // Force an early worker failure before the controller runs.
    const result = spawnSync(cmd, args, {
      env: { HOME: home, ...EnvironmentVariables },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(trace, "utf8");
    expect(calls).toContain(`bootout\ngui/1000/com.yaat.deploy.${id}`);
    expect(calls).not.toContain("kickstart");
    expect(JSON.parse(readFileSync(join(job, "status.json"), "utf8"))).toMatchObject({
      phase: "failed",
      error: "controller-failed",
    });
  },
);

const englishForArtifacts =
  "default to English unless you explicitly request another language for that content";
const modeOf = (path: string) => statSync(path).mode & 0o777;
function expectAbsent(...paths: string[]) {
  for (const path of paths) expect(existsSync(path), path).toBe(false);
}
const installArgs = ["install", "--no-start", "--no-build", "--no-auth"];

function install(os = "Linux") {
  ok("yaat-service", installArgs, { YAAT_SERVICE_OS: os });
}

function stubBundle(dir = join(root, "dist")) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "instance-layout-v1"), "");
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
  const config = join(base, "config.toml");
  expect(readFileSync(config, "utf8")).toContain(
    `[runtime]\nnode = ${JSON.stringify(node)}\nnpm = ${JSON.stringify(npm)}\npi = ${JSON.stringify(pi)}\n`,
  );
  expect(modeOf(config)).toBe(0o600);
  expect(existsSync(join(base, ".yaat-runtime-paths"))).toBe(false);
}

function start(args: string[] = [], extraEnv?: NodeJS.ProcessEnv, cwd?: string): unknown {
  return JSON.parse(ok("start-server", args, extraEnv, cwd));
}

function traces() {
  return readFileSync(trace, "utf8");
}

describe.skipIf(process.platform === "win32")("setup-prereqs.sh", () => {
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
    expect(output).toContain(nvm.node);
    expect(output).toContain(nvm.npm);
    expect(output).toContain(nvm.pi);
    expect(output).not.toContain("dummy-auth-token");
    expect(readFileSync(join(agentDir, "auth.json"), "utf8")).toBe(auth);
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
    expect(existsSync(trace)).toBe(false);
  });

  it("does not install optional tooling when required macOS tools are available", () => {
    const output = ok("setup-prereqs", ["--install", "--dry-run"]);
    expect(output).not.toMatch(/brew|openssl|python/i);
    expect(output).toContain("npm:pi-subagents");
    expectAbsent(trace, base);
  });
});

describe.skipIf(process.platform === "win32")("yaat-service.sh and start-server.sh", () => {
  it.each(["Linux", "Darwin"])(
    "pins the verified runtime for %s without starting a service",
    (os) => {
      install(os);
      expect(traces()).toBe("nvm-pi\n--version\n");
      const pins = join(base, "config.toml");
      expectPins(nvm);
      expect(readdirSync(base)).not.toContainEqual(expect.stringMatching(/^config\.toml\./));
      const service =
        os === "Linux" ? "units/agent-team-server.service" : "plists/com.yaat.server.plist";
      const registration = readFileSync(join(scratch, service), "utf8");
      expect(registration).toContain(base);
      expect(registration).toContain("scripts/start-server.sh");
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

      const other = runtime(join(root, "other"), "v28.0.0", "other");
      const unrelated = { PATH: `${join(root, "other")}:${bin}`, YAAT_PI_BIN: other.pi };
      expect(ok("setup-prereqs", ["--check"], unrelated)).toContain(nvm.pi);
      stubBundle();
      expect(start([], unrelated)).toEqual({
        args: [],
        base,
        cwd: root,
        ...nvm,
        pins,
      });
      install(os);
      expectPins(nvm);
      ok("yaat-service", ["install", "--no-start", "--no-build"], {
        ...unrelated,
        YAAT_SERVICE_OS: os,
      });
      expectPins(other);
    },
  );

  it("preserves existing config comments and sections when re-pinning and tightens permissions", () => {
    const oldRuntime = runtime(join(root, 'résumé\\#" old'), "v26.3.0", "old");
    mkdirSync(join(base, "logs"), { recursive: true, mode: 0o755 });
    const config = join(base, "config.toml");
    const prefix =
      '[user]\nname = """\n[runtime]\nnode = a decoy\n"""\n  [ "runtime" ] # operator note\n';
    const suffix = "\n[workspace]\narchive_after_days = 4 # keep me\n";
    const withPins = ({ node, npm, pi }: ReturnType<typeof runtime>) =>
      prefix +
      `  node = ${JSON.stringify(node)} # node note\n  npm = ${JSON.stringify(npm)}\n  pi = ${JSON.stringify(pi)}\n` +
      suffix;
    writeFileSync(config, withPins(oldRuntime), { mode: 0o644 });
    stubBundle();
    expect(start()).toMatchObject({
      node: oldRuntime.node,
      pi: oldRuntime.pi,
    });
    install("Darwin");
    expect(readFileSync(config, "utf8")).toBe(withPins(nvm));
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
      expect(existsSync(instance)).toBe(false);
      const output = service(["init-config"]);
      const configFile = join(instance, "config.toml");
      const generated = readFileSync(configFile, "utf8");
      const parsed = parse(generated);
      expect(parsed.auth).toHaveProperty("password");
      const auth = parsed.auth as { password: string; session_secret: string };
      expect(auth.password).toMatch(/^[a-f0-9]{24}$/);
      expect(auth.session_secret).toMatch(/^[a-f0-9]{64}$/);
      expect(parsed.usage).toHaveProperty("pricing");
      expect(parsed).not.toHaveProperty("runtime");
      expect(generated).toContain('[user]\nlanguage = "简体中文"\n');
      expect(generated.split("[usage.pricing]")[1]).toBe(
        readFileSync(join(root, "config.example.toml"), "utf8").split("[usage.pricing]")[1],
      );
      for (const reminder of [
        `[note] [user].language is set to "简体中文" in ${configFile}`,
        "user-facing chat language only",
        englishForArtifacts,
      ])
        expect(output).toContain(reminder);

      const config = `# operator comment\n${generated}`;
      writeFileSync(configFile, config);
      service(["init-config"]);
      expect(readFileSync(configFile, "utf8")).toBe(config);
      const args = ["install", "--no-start", "--no-build"];
      service([...args, "--dry-run"]);
      expect(readFileSync(configFile, "utf8")).toBe(config);
      expect(existsSync(join(scratch, "units"))).toBe(false);
      service(args);
      const installed = readFileSync(configFile, "utf8");
      expect(installed).toContain("# operator comment\n");
      const { runtime: pins, ...remaining } = parse(installed);
      expect(remaining).toEqual(parsed);
      expect(pins).toEqual(configRuntime);
      expect(readdirSync(instance)).toEqual(["config.toml"]);
      expect(modeOf(instance)).toBe(0o700);
      expect(modeOf(configFile)).toBe(0o600);
      expect(readdirSync(root).sort()).toEqual(["config.example.toml", "scripts"]);
      expect(readdirSync(home)).toEqual(explicit ? [] : [".yaat"]);
      expect(readFileSync(join(scratch, "units/agent-team-server.service"), "utf8")).toContain(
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
      expect(readFileSync(configFile, "utf8")).toBe(installed);
    },
  );

  it("installs and launches the unauthenticated service in ~/.yaat without a base override", () => {
    const defaultEnv = { AGENT_TEAM_BASE_DIR: undefined };
    const instance = join(home, ".yaat");
    ok("yaat-service", installArgs, defaultEnv);
    stubBundle();
    expect(start([], defaultEnv)).toMatchObject({
      base: instance,
      pins: join(instance, "config.toml"),
    });
    expect(readdirSync(instance)).toEqual(["config.toml"]);
  });

  it("dispatches migration using Node 26 before pin and layout checks, with flags in either position", () => {
    const options = ["--base-dir", base, "--repo-dir", root];
    rmSync(join(root, "scripts/deploy-lock.sh"));
    mkdirSync(join(root, ".agent-team/releases"), { recursive: true });
    executable(bin, "python3", "exit 99");
    const migrator = join(root, "scripts/migrate-layout.mjs");
    writeFileSync(migrator, "console.log(JSON.stringify(process.argv.slice(1)));\n");
    for (const [args, forwarded] of [
      [
        ["migrate-layout", "--check", ...options],
        ["--check", ...options],
      ],
      [
        [...options, "migrate-layout", "--apply"],
        [...options, "--apply"],
      ],
    ]) {
      const output = ok("yaat-service", args, {
        PATH: `${dirname(nvm.node)}:${bin}`,
        YAAT_NODE_BIN: "/invalid/service-pin",
      });
      expect(JSON.parse(output)).toEqual([migrator, ...forwarded]);
    }
    rmSync(nvm.node);
    executable(bin, "node", "echo v24.1.0");
    const unsupported = run("yaat-service", ["migrate-layout", "--check", ...options]);
    expect(unsupported.status).toBe(1);
    expect(unsupported.stderr).toContain("migrate-layout requires Node.js >= 26");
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
        const result = run("yaat-service", args, osEnv);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`legacy YAAT data at ${legacy}`);
        expect(result.stderr).toContain("migrate-layout --check");
      }
      expect(readdirSync(base)).toEqual(["pi-agent-home"]);
      expectAbsent(join(root, ".yaat"), trace);
      const launcher = run("start-server", ["--doctor"], osEnv);
      expect(launcher.stderr).toContain(legacy);

      executable(
        bin,
        os === "Linux" ? "systemctl" : "launchctl",
        'printf "%s\\n" "$@" >> "$TRACE"',
      );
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
    expect(result.status, result.stdout).toBe(1);
    expect(result.stderr).toContain(legacy);
    expect(result.stderr).toContain("migrate-layout --check");
    expect(result.stderr).toContain("./scripts/yaat-service.sh migrate-layout --apply");
    expect(readFileSync(legacy, "utf8")).toBe(original);
    expectAbsent(join(root, ".yaat"), trace);
  });

  it("guards old checkout deployment state when the instance is separate", () => {
    mkdirSync(join(root, ".agent-team", "releases"), { recursive: true });
    const result = run("yaat-service", ["doctor"]);
    expect(result.stderr).toContain(join(root, ".agent-team", "releases"));
    expect(existsSync(base)).toBe(false);
  });

  it("checks only the selected build's marker, including for offline doctor", () => {
    stubBundle();
    rmSync(join(root, "dist", "instance-layout-v1"));
    expect(run("start-server", ["--doctor"]).stderr).toContain("npm run build");
    const releases = join(root, ".yaat", "releases");
    const current = join(releases, "gen-fixture");
    stubBundle(current);
    symlinkSync("gen-fixture", join(releases, "current"));
    expect(start(["--doctor"])).toMatchObject({ args: ["--doctor"] });
    rmSync(join(current, "instance-layout-v1"));
    expect(run("start-server", ["--doctor"]).stderr).toContain(current);
  });

  it("does not run Pi or write pins in a service install dry-run", () => {
    const output = ok("yaat-service", ["install", "--dry-run", "--no-start"]);
    expect(output).toContain("pin runtime");
    expect(output).toContain(nvm.node);
    expect(output).toContain("run build");
    expectAbsent(base, trace);
  });

  const missingLanguage = (name: string, toml: string) => ({ name, toml, expectReminder: true });
  const configuredLanguage = (name: string, toml: string) => ({
    name,
    toml,
    expectReminder: false,
  });
  it.each([
    missingLanguage("missing [user] section", "[server]\n[workspace]\narchive_after_days = 14\n"),
    missingLanguage(
      "commented out language and [user] header",
      '# [user]\n# language = "简体中文"\n[user]\n# language = "English"\nname = "You"\n',
    ),
    missingLanguage("whitespace-only language", '[user]\nlanguage = "   " # blank\n'),
    missingLanguage(
      "language in a separate section or subtable",
      '[other]\nlanguage = "English"\n[user]\nname = "You"\n[user.profile]\nlanguage = "English"\n',
    ),
    missingLanguage(
      "multiline string containing [user] and language",
      '[workspace]\ndescription = """\n[user]\nlanguage = "English"\n"""\n',
    ),
    missingLanguage(
      "escaped Unicode BOM whitespace-only language",
      '[user]\nlanguage = "\\uFEFF"\n',
    ),
    configuredLanguage(
      "language configured in [user] with inline comment and whitespace",
      '  [ user ] # user settings\n  language = "English" # chat language\n',
    ),
    configuredLanguage("language configured via inline table", 'user = { language = "English" }\n'),
    configuredLanguage(
      "language configured via multiline string",
      '[user]\nlanguage = """English"""\n',
    ),
    configuredLanguage(
      "language configured as top-level dotted key",
      "user.language = '简体中文' # chat language\n",
    ),
  ])(
    "reminds about missing [user].language on existing config during install ($name)",
    ({ toml, expectReminder }) => {
      mkdirSync(base, { recursive: true });
      const configPath = join(base, "config.toml");
      writeFileSync(configPath, toml);
      function checkReminder(output: string) {
        if (expectReminder)
          expect(output).toContain(`[note] [user].language is not set in ${configPath}`);
        else expect(output).not.toContain("[user].language");
      }
      const bashFallbackOutput = ok("yaat-service", installArgs);
      checkReminder(bashFallbackOutput);
      if (expectReminder) {
        expect(bashFallbackOutput).toContain("defaults to model choice");
        expect(bashFallbackOutput).toContain(englishForArtifacts);
      }

      // Exercise the python3 tomllib inspection path when available.
      const systemPython = ["/usr/bin/python3", "/usr/local/bin/python3"].find((p) =>
        existsSync(p),
      );
      if (
        systemPython &&
        spawnSync(systemPython, ["-c", "import tomllib"], { encoding: "utf8" }).status === 0
      ) {
        const pyDir = join(root, "pybin");
        mkdirSync(pyDir, { recursive: true });
        symlinkSync(systemPython, join(pyDir, "python3"));
        checkReminder(ok("yaat-service", installArgs, { PATH: `${pyDir}:${bin}` }));
      }

      // Exercise the @iarna/toml inspection path too.
      const tomlModule = resolve(__dirname, "../../../node_modules/@iarna/toml");
      if (existsSync(tomlModule)) {
        mkdirSync(join(root, "node_modules/@iarna"), { recursive: true });
        symlinkSync(tomlModule, join(root, "node_modules/@iarna/toml"));
        checkReminder(ok("yaat-service", installArgs));
      }
    },
  );

  it("forwards --doctor --json even if config and Pi are missing and does not write", () => {
    const brokenBundle = run("start-server", ["--doctor"]);
    expect(brokenBundle.status).toBe(1);
    expect(brokenBundle.stderr).toContain("dist/server.js not found");
    rmSync(nvm.pi);
    stubBundle();
    const diagnostic: unknown = start(["--doctor", "--json"]);
    expect(diagnostic).toEqual({ args: ["--doctor", "--json"], base, cwd: root, node: nvm.node });
    expect(JSON.parse(ok("yaat-service", ["doctor", "--json", "--base-dir", base]))).toEqual(
      diagnostic,
    );
    const regular = run("start-server", []);
    expect(regular.status).toBe(1);
    expect(regular.stderr).toContain("config.toml not found");
    expectAbsent(trace, base);
  });

  it("does not fall back to unrelated Pi or Node if a service pin disappears", () => {
    install();
    stubBundle();
    const other = runtime(join(root, "other"), "v28.0.0", "other");
    const unrelated = { PATH: `${join(root, "other")}:${bin}` };
    rmSync(nvm.pi);
    const expected = { pi: nvm.pi, pins: join(base, "config.toml") };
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
    const pins = join(base, "config.toml");
    writeFileSync(
      pins,
      `[runtime]\nnode = '$(printf evaluated >> "$TRACE")'\nnpm = '${nvm.npm}'\npi = '${nvm.pi}'\n`,
    );
    const previousTrace = traces();
    const result = run("start-server", ["--doctor"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`invalid runtime pins in ${pins}`);
    expect(traces()).toBe(previousTrace);
  });
});

describe.skipIf(process.platform === "win32")("runtime-paths.sh version managers", () => {
  it.each(["directory", "files"])(
    "pins fnm's version bin instead of multishell %s links",
    (links) => {
      const installation = join(home, ".local/share/fnm/node-versions/v26.3.0/installation");
      const fnm = runtime(join(installation, "bin"), "v26.3.0", "fnm");
      const multishell = join(root, "fnm_multishells", "transient");
      const shellBin = join(multishell, "bin");
      mkdirSync(join(root, "fnm_multishells"));
      if (links === "directory") {
        symlinkSync(installation, multishell);
      } else {
        mkdirSync(shellBin, { recursive: true });
        for (const [name, target] of Object.entries(fnm)) symlinkSync(target, join(shellBin, name));
      }

      const active = { PATH: `${shellBin}:${bin}`, FNM_MULTISHELL_PATH: multishell };
      ok(
        "yaat-service",
        installArgs,
        links === "files" ? { ...active, YAAT_NODE_BIN: join(shellBin, "node") } : active,
      );
      expectPins(fnm);
      rmSync(multishell, { recursive: true });
      stubBundle();
      const actual: unknown = start([], undefined, home);
      expect(actual).toMatchObject({ node: fnm.node, pi: fnm.pi });
    },
  );

  it("resolves only discovered mise shims in the install repo and pins their physical bins", () => {
    const data = join(home, "custom mise data");
    const shims = join(data, "shims");
    mkdirSync(shims, { recursive: true });
    const mise = runtime(join(data, "installs/node/26.3.0/bin"), "v26.3.0", "mise");
    rmSync(mise.npm);
    rmSync(mise.pi);
    const npmDir = join(data, "npm", "bin");
    const piDir = join(data, "pi", "bin");
    mkdirSync(npmDir, { recursive: true });
    mkdirSync(piDir, { recursive: true });
    executable(npmDir, "npm-cli.js", 'printf "%s\\n" "$PWD" "$(command -v node)" "$@" >> "$TRACE"');
    const npm = join(npmDir, "npm");
    symlinkSync("npm-cli.js", npm);
    const pi = executable(piDir, "pi", 'printf "%s\\n" "$@" >> "$TRACE"');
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
    const active = { PATH: `${shims}:${bin}`, MISE_DATA_DIR: data };
    const checked = ok("setup-prereqs", ["--check"], active, home);
    for (const binary of [mise.node, npm, pi]) expect(checked).toContain(binary);
    expect(traces()).toBe(`${root}:node\n${root}:npm\n${root}:pi\n`);
    writeFileSync(trace, "");

    ok("yaat-service", ["install-deps"], active, home);
    expect(traces().trimEnd().split("\n")).toEqual([
      `${root}:node`,
      `${root}:npm`,
      root,
      mise.node,
      "install",
      "--global=false",
      "--location=project",
      "--prefix",
      root,
    ]);
    expectAbsent(base, join(scratch, "units"), join(scratch, "plists"));
    writeFileSync(trace, "");

    ok("yaat-service", installArgs, active, home);
    expectPins({ node: mise.node, npm, pi });
    const installTrace = `${root}:node\n${root}:npm\n${root}:pi\n--version\n`;
    expect(traces()).toBe(installTrace);
    stubBundle();
    const actual: unknown = start([], active, home);
    expect(actual).toMatchObject({ node: mise.node, pi });
    expect(traces()).toBe(installTrace);
  });

  it("does not pin a mise response that still points to a shim", () => {
    const shims = join(home, ".local/share/mise/shims");
    mkdirSync(shims, { recursive: true });
    const shim = executable(shims, "node", 'printf "%s\\n" shim >> "$TRACE"; echo v26.9.0');
    executable(bin, "mise", `echo ${shellQuote(shim)}`);
    ok("yaat-service", installArgs, { PATH: `${shims}:${bin}` });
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
    expect(existsSync(trace)).toBe(false);
    ok("yaat-service", installArgs);
    expectPins(installed);
  });
});

describe.skipIf(process.platform === "win32")("yaat-service.sh install-deps", () => {
  it("uses the requested instance pins instead of the caller's runtime without changing the instance", () => {
    const instance = join(home, "installed instance");
    ok("yaat-service", [...installArgs, "--base-dir", instance]);
    const configPath = join(instance, "config.toml");
    const config = readFileSync(configPath, "utf8");
    const other = join(root, "other");
    const otherRuntime = runtime(other, "v28.0.0", "other");
    rmSync(nvm.pi);
    writeFileSync(trace, "");

    ok(
      "yaat-service",
      ["install-deps", "--base-dir", instance],
      {
        PATH: `${other}:${bin}`,
        YAAT_NODE_BIN: otherRuntime.node,
        YAAT_NPM_BIN: otherRuntime.npm,
      },
      home,
    );
    expect(traces().trimEnd().split("\n")).toEqual([
      "nvm-npm",
      "install",
      "--global=false",
      "--location=project",
      "--prefix",
      root,
      nvm.node,
      nvm.pi,
    ]);
    expect(readFileSync(configPath, "utf8")).toBe(config);
    expect(existsSync(join(instance, ".yaat-runtime-paths"))).toBe(false);
    expect(existsSync(base)).toBe(false);
  });

  it("prints the local install command without invoking npm or creating instance files in dry-run", () => {
    const output = ok("yaat-service", ["install-deps", "--dry-run"], undefined, home);
    expect(output).toContain("[dry-run]");
    expect(output.replaceAll("\\ ", " ")).toContain(nvm.npm);
    expect(output).toContain("install --global=false --location=project --prefix");
    expectAbsent(trace, base, join(scratch, "units"));
  });
});

describe.skipIf(process.platform === "win32")("deploy-deferred.sh", () => {
  it("uses the installed runtime for deploys from a different PATH", () => {
    install();
    const otherDir = join(root, "other");
    runtime(otherDir, "v28.0.0", "other");
    const unrelated = { PATH: `${otherDir}:${bin}` };
    executable(bin, "systemctl", 'printf "%s\\n" "systemctl $*" >> "$TRACE"');
    executable(bin, "systemd-run", 'printf "%s\\n" "$@" >> "$TRACE"');
    ok("yaat-service", ["deploy", "--verify", "--wait", "0"], unrelated);
    expect(traces()).toContain(`nvm-npm\nrun\ncheck\n${nvm.node}\n${nvm.pi}\n`);
    expect(traces()).toContain("systemctl --user restart agent-team-server.service");
    rmSync(nvm.pi);
    ok("yaat-service", ["deploy-deferred", "0"], unrelated);
    expect(traces()).toContain("--setenv=AGENT_TEAM_BASE_DIR");
    expect(traces()).toContain("--setenv=YAAT_NODE_BIN");
    expect(traces()).toContain("--setenv=YAAT_PI_BIN");
    expect(traces()).toContain(join(root, "scripts", "deploy-deferred.sh"));

    writeFileSync(trace, "");
    ok("deploy-deferred", ["0"], {
      ...unrelated,
      YAAT_DEPLOY_RESTART_CMD: 'printf "%s\\n" "fake restart" >> "$TRACE"',
    });
    expect(traces()).toBe(`nvm-npm\nrun\nbuild\n${nvm.node}\n${nvm.pi}\nfake restart\ncurl\n`);
    expect(readFileSync(env.YAAT_DEPLOY_LOG!, "utf8")).toContain("health check ok");
    expect(modeOf(join(root, ".yaat"))).toBe(0o700);
    expect(modeOf(join(root, ".yaat", "deploy.lock"))).toBe(0o600);
    ok("deploy-deferred", ["0"], { YAAT_DEPLOY_LOG: undefined, YAAT_DEPLOY_RESTART_CMD: ":" });
    expect(readFileSync(join(base, "logs", "deploy.log"), "utf8")).toContain("health check ok");
    expect(modeOf(join(base, "logs", "deploy.log"))).toBe(0o600);
  });
});
