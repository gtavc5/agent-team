import { execFile, spawnSync } from "node:child_process";
import { createServer as httpServer } from "node:http";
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
import { inventory, modeOf, read, seedFile } from "./helpers/migrate-instance";
import { deploySocket, executable, runNode, shellQuote, traceArgs } from "./helpers/deploy-sandbox";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";

const scripts = resolve(__dirname, "../../../scripts");
const unixSuite = describe.skipIf(process.platform === "win32");
const takeCheckoutLock =
  process.platform === "darwin"
    ? `/usr/bin/perl -MFcntl=:flock -e 'open(my $fd, ">&=9") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit 1'`
    : "flock -n 9";
const shellTest = { timeout: 20_000 }; // One test can launch several independent shell commands.
const scriptNames =
  "runtime-paths.sh runtime-pins.awk setup-prereqs.sh start-server.sh yaat-service.sh deploy-deferred.sh deploy-controller.mjs deploy-controller.ts yaat-service.ts".split(
    " ",
  );
// Only these host utilities are visible; installers and service managers stay stubbed.
const tools =
  "awk basename bash cat chmod date dirname env grep id mkdir mktemp mv printenv readlink rm sed sleep touch uname".split(
    " ",
  );
if (process.platform === "linux") tools.push("flock");

const configAt = (instance = base) => join(instance, "config.toml");
const traces = () => read(trace);
const traceLines = () => traces().trimEnd().split("\n");
const releasesDir = () => join(root, ".yaat/releases");
const deployArgs = (timeout = "600") => ["deploy-deferred", "--when-idle", "--timeout", timeout];
const installFlags = "install --global=false --location=project --prefix";
const scheduledJob = () => {
  const jobs = join(releasesDir(), "jobs");
  const [id] = readdirSync(jobs);
  return { id, job: join(jobs, id) };
};

function link(target: string, path: string) {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

const alternateRuntime = () => runtime(join(root, "other"), "v28.0.0", "other");
const prependPath = (dir: string) => `${dir}:${bin}`;

function runtime(dir: string, version: string, name: string) {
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
  const pi = executable(dir, "pi", `echo '${name}-pi' >> "$TRACE"; ${traceArgs}`);
  return { node, npm, pi };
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
  cpSync(join(scripts, "ops"), join(root, "scripts/ops"), { recursive: true });
  for (const name of ["layout.ts", "host-paths.ts"])
    seedFile(
      join(root, "service/src/storage", name),
      read(join(scripts, "../service/src/storage", name)),
    );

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
  const entry = join(root, `scripts/${script}.sh`);
  return bash('umask 022; exec /bin/bash "$@"', [entry, ...args], extraEnv, cwd);
}

function bash(code: string, args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}, cwd = root) {
  const options = { cwd, encoding: "utf8" as const, env: { ...env, ...extraEnv }, timeout: 10000 };
  const result = spawnSync("/bin/bash", ["-c", code, "bash", ...args], options);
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

function expectContains(text: string, ...parts: string[]) {
  for (const part of parts) expect(text).toContain(part);
}
function expectAbsent(...paths: string[]) {
  for (const path of paths) expect(existsSync(path), path).toBe(false);
}
const installArgs = ["install", "--no-start", "--no-build", "--no-auth"];
const install = (overrides?: NodeJS.ProcessEnv, cwd?: string) =>
  ok("yaat-service", installArgs, overrides, cwd);

function stubBundle(dir = join(root, "dist")) {
  seedFile(join(dir, "instance-layout-v1"), "");
  seedFile(
    join(dir, "server.js"),
    `const env = process.env;
    console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
      base: env.AGENT_TEAM_BASE_DIR, node: env.YAAT_NODE_BIN, npm: env.YAAT_NPM_BIN,
      pi: env.YAAT_PI_BIN, pins: env.YAAT_RUNTIME_PINS }));`,
  );
}

function expectPins(expected: ReturnType<typeof runtime>) {
  expect(parse(read(configAt())).runtime).toEqual(expected);
  expect(modeOf(configAt())).toBe(0o600);
  expectAbsent(join(base, ".yaat-runtime-paths"));
}

function start(args: string[] = [], extraEnv?: NodeJS.ProcessEnv, cwd?: string): unknown {
  return JSON.parse(ok("start-server", args, extraEnv, cwd));
}

function installMigrationDependencies() {
  for (const file of ["config/pricing.ts", "usage/pricing.ts"])
    seedFile(join(root, "service/src", file), read(join(scripts, "../service/src", file)));
  link(join(scripts, "../node_modules"), join(root, "node_modules"));
}

const darwin = { YAAT_SERVICE_OS: "Darwin" };
unixSuite("deployment scripts", shellTest, () => {
  it.each([0, 1])("records launchd bootstrap result %s without restarting", (exit) => {
    ok("yaat-service", [...deployArgs(), "--dry-run"], darwin);
    expectAbsent(join(releasesDir(), "jobs"));
    executable(bin, "launchctl", `${traceArgs}; exit ${exit}`);
    expect(run("yaat-service", deployArgs(), darwin).status).toBe(exit);
    const { id, job } = scheduledJob();
    const plist = join(job, "controller.plist");
    const log = join(base, "logs/deploy", `${id}.log`);
    expect(traceLines()).toEqual(["bootstrap", "gui/1000", plist]);
    expectContains(read(plist), `com.yaat.deploy.${id}`, log, "--when-idle", base);
    expect([modeOf(dirname(log)), modeOf(log)]).toEqual([0o700, 0o600]);
    expectAbsent(join(job, "controller.log"));
    expect(read(join(job, "status.json"))).toContain(exit ? "launch-failed" : "queued");
  });

  it.skipIf(process.platform !== "linux")("routes systemd logs only to the journal", () => {
    executable(bin, "systemctl", '[ "$*" = "--user show-environment" ]');
    executable(bin, "systemd-run", traceArgs);
    ok("yaat-service", deployArgs());
    const { id } = scheduledJob();
    const flags = [`--unit=yaat-deploy-${id}`, "--setenv=AGENT_TEAM_BASE_DIR"];
    const worker = join(root, "scripts/deploy-deferred.sh");
    expect(traceLines()).toEqual(
      expect.arrayContaining([...flags, worker, "--when-idle", "600", id]),
    );
    expectAbsent(base);
  });

  it("records fake launchd worker failure before bootout", () => {
    executable(bin, "launchctl", `printf '%s\\n' "$@" >> ${shellQuote(trace)}`);
    ok("yaat-service", deployArgs("10"), darwin);
    const { id, job } = scheduledJob();
    const plist = join(job, "controller.plist");
    const xml = read(plist);
    expect(xml).toContain("<key>ProcessType</key><string>Interactive</string>");
    // Read the generated plist's argv and env without invoking a real launchd.
    const args = Array.from(
      xml
        .match(/<key>ProgramArguments<\/key><array>(.*?)<\/array>/)![1]
        .matchAll(/<string>(.*?)<\/string>/g),
      (m) => m[1],
    );
    const env = Object.fromEntries(
      Array.from(
        xml
          .match(/<key>EnvironmentVariables<\/key><dict>(.*?)<\/dict>/)![1]
          .matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/g),
        (m) => [m[1], m[2]],
      ),
    );
    const [cmd, ...argv] = args;
    mkdirSync(join(base, "pi-agent-home"), { recursive: true });
    expect(spawnSync(cmd, argv, { env: { HOME: home, ...env } }).status).toBe(0);
    expect(traces()).toContain(`bootout\ngui/1000/com.yaat.deploy.${id}`);
    expect(traces()).not.toContain("kickstart");
    expect(read(join(job, "status.json"))).toContain("controller-failed");
  });

  it("checks required tools and strict Pi auth without invoking installers or leaking auth", () => {
    executable(bin, "node", "echo v24.1.0");
    expect(ok("setup-prereqs", ["--check"])).toContain(nvm.node);
    expect(run("setup-prereqs", ["--check", "--strict"]).status).toBe(1);
    const agent = join(home, ".pi/agent");
    const auth = seedFile(join(agent, "auth.json"), '{"test":{"token":"dummy-auth-token"}}');
    for (const extension of ["pi-subagents", "pi-antigravity-acp-provider"])
      seedFile(join(agent, "npm/node_modules", extension, "package.json"), "{}");
    expect(ok("setup-prereqs", ["--check", "--strict"])).not.toContain("dummy-auth-token");
    expect(read(auth)).toContain("dummy-auth-token");

    rmSync(nvm.npm);
    const missing = run("setup-prereqs", ["--check"]);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("[missing] npm");
    expectAbsent(trace, base);
  });

  it.each(["Linux", "Darwin"])("registers and launches the %s service with private paths", (os) => {
    const linux = os === "Linux";
    const instance = linux ? join(home, ".yaat") : base;
    const opts = linux ? { AGENT_TEAM_BASE_DIR: undefined } : darwin;
    const file = configAt(instance);
    ok("yaat-service", ["init-config", "--dry-run"], opts);
    expectAbsent(instance, trace);
    ok("yaat-service", ["init-config"], opts);
    const cfg = parse(read(file));
    expect(cfg.auth).toHaveProperty("session_secret");
    install(opts);
    expect(parse(read(file))).toEqual({ ...cfg, runtime: nvm });
    expect([modeOf(instance), modeOf(file)]).toEqual([0o700, 0o600]);
    const registration = linux ? "units/agent-team-server.service" : "plists/com.yaat.server.plist";
    const service = read(join(scratch, registration));
    expectContains(service, instance, "scripts/start-server.sh");
    if (linux) expectAbsent(join(instance, "logs"));
    else {
      expect(service).toContain("<key>ProcessType</key><string>Interactive</string>");
      for (const name of ["server.out.log", "server.err.log"]) {
        const log = join(instance, "logs", name);
        expect(service).toContain(log);
        expect([modeOf(dirname(log)), modeOf(log)]).toEqual([0o700, 0o600]);
      }
    }
    expect(traceLines()).toEqual(["nvm-pi", "--version"]);
    stubBundle();
    expect(start([], { ...opts, YAAT_NODE_BIN: "/bad/node" })).toMatchObject({
      ...nvm,
      base: instance,
    });
  });

  it("runs the real typed migration before checking stale pins or legacy state", () => {
    const args = ["--base-dir", base, "--repo-dir", root];
    const override = { PATH: prependPath(dirname(nvm.node)), YAAT_NODE_BIN: "/invalid/pin" };
    cpSync(join(scripts, "migrate-layout.ts"), join(root, "scripts/migrate-layout.ts"));
    const migration = [...args, "migrate-layout", "--check"];
    expectFailure(run("yaat-service", migration, override), "Run npm ci with Node.js 26+");
    installMigrationDependencies();
    seedFile(join(base, "config.toml"), '[auth]\nsession_secret = "keep-private"\n');
    seedFile(join(base, ".yaat-runtime-paths"), "/invalid/node\n/invalid/npm\n/invalid/pi\n");
    seedFile(join(base, "push-vapid.json"), "old VAPID identity");
    const before = inventory(base, "preflight");
    const plan = ok("yaat-service", migration, override);
    expectContains(plan, "state/push/vapid.json", "runtime.node");
    expect(plan).not.toContain("keep-private");
    expect(inventory(base, "preflight")).toEqual(before);
    rmSync(nvm.node);
    executable(bin, "node", "echo v24.1.0");
    expectFailure(
      run("yaat-service", ["migrate-layout", "--check", ...args]),
      "requires Node.js >= 26",
    );
    expectAbsent(trace, join(root, ".yaat"));
  });

  it.skipIf(process.platform !== "linux")("applies the offline migration via yaat-service", () => {
    cpSync(join(scripts, "migrate-layout.ts"), join(root, "scripts/migrate-layout.ts"));
    installMigrationDependencies();
    const legacy = seedFile(join(base, "push-vapid.json"), "old VAPID identity");
    const flags = ["--base-dir", base, "--repo-dir", root];
    expect(ok("yaat-service", ["migrate-layout", "--apply", ...flags])).toContain(
      "state/push/vapid.json",
    );
    expect(read(join(base, "state/push/vapid.json"))).toBe("old VAPID identity");
    expectAbsent(legacy, trace);
    expect(ok("yaat-service", ["migrate-layout", "--check", ...flags])).toBe(
      "No layout changes needed.\n",
    );
  });

  it("keeps bootstrap install safe without either standard TOML parser", () => {
    const config = '[auth]\npassword = "keep-private"\n[user]\nlanguage = "English"\n';
    const cfg = seedFile(configAt(), config);
    const args = ["install", "--no-build", "--no-start"];
    const output = ok("yaat-service", args, { YAAT_DISABLE_TOMLLIB: "1" });
    expectContains(
      output,
      "binding to 127.0.0.1",
      "Cannot verify [server].restart_command",
      "Cannot verify [user].language",
    );
    expect(output).not.toMatch(/keep-private|language is not set/);
    expect(read(cfg).startsWith(config)).toBe(true);
    expect(parse(read(cfg)).auth).toEqual({ password: "keep-private" });
    expect(read(join(scratch, "units/agent-team-server.service"))).toContain(
      "AGENT_TEAM_HOST=127.0.0.1",
    );
  });

  it("reports missing language and authentication when a standard parser confirms both", () => {
    link(join(scripts, "../node_modules"), join(root, "node_modules"));
    seedFile(configAt(), "[server]\n");
    const args = ["install", "--dry-run", "--no-build", "--no-start"];
    expectContains(ok("yaat-service", args), "No [auth] section", "[user].language is not set");
    seedFile(configAt(), '[user]\nlanguage = "English"\n');
    expect(ok("yaat-service", args)).not.toMatch(
      /language is not set|Cannot verify \[user\]\.language/,
    );
  });

  it("gates mutating service commands on migration, but allows status and stop", () => {
    const legacy = join(base, "pi-agent-home");
    mkdirSync(legacy, { recursive: true });
    for (const args of [installArgs, ["init-config", "--force"], ["doctor"], ["deploy"], ["start"]])
      expectFailure(run("yaat-service", args), `legacy YAAT data at ${legacy}`);
    expectFailure(run("start-server", ["--doctor"]), legacy);
    expectFailure(run("deploy-deferred", ["0"]), legacy);
    expect(readdirSync(base)).toEqual(["pi-agent-home"]);
    expectAbsent(join(root, ".yaat"), trace);
    executable(bin, "systemctl", traceArgs);
    ok("yaat-service", ["status"]);
    ok("yaat-service", ["stop"]);
    expect(traces()).toContain("stop");
  });

  it("keeps the service launcher bounded and accepts pinned-only Node", () => {
    expect(read(join(scripts, "yaat-service.sh")).trimEnd().split("\n").length).toBeLessThanOrEqual(
      150,
    );
    const selected = runtime(join(root, "pinned"), "v26.13.1", "pinned");
    seedFile(
      configAt(),
      `[runtime]\n${Object.entries(selected)
        .map(([name, value]) => `${name} = ${JSON.stringify(value)}`)
        .join("\n")}\n`,
    );
    rmSync(nvm.node);
    ok("yaat-service", ["install-deps"]);
    expect(traceLines()).toEqual([
      "pinned-npm",
      ...installFlags.split(" "),
      root,
      selected.node,
      selected.pi,
    ]);
  });

  it.each(["Linux", "Darwin"])("allows only bounded %s recovery with no Node", (os) => {
    mkdirSync(join(base, "pi-agent-home"), { recursive: true });
    rmSync(nvm.node);
    executable(bin, "node", "echo v24.1.0");
    executable(bin, "systemctl", traceArgs);
    executable(bin, "launchctl", traceArgs);
    const overrides = { YAAT_SERVICE_OS: os };
    const label = os === "Linux" ? "custom.service" : "custom.plist";
    ok("yaat-service", ["--label", label, "status", "--base-dir", base], overrides);
    ok("yaat-service", ["stop", "--label", label], overrides);
    expect(traceLines()).toEqual(
      os === "Linux"
        ? ["--user", "status", label, "--user", "stop", label]
        : ["print", "gui/1000/custom", "print", "gui/1000/custom", "bootout", "gui/1000/custom"],
    );
    const before = traces();
    expect(ok("yaat-service", ["stop", "--dry-run"], overrides)).toContain("[dry-run]");
    expectFailure(
      run("yaat-service", ["stop", "--label", "../unsafe"], overrides),
      "invalid --label",
    );
    expectFailure(run("yaat-service", ["deploy", "--offline"], overrides), "Node.js >= 26");
    expect(traces()).toBe(before);
    expectAbsent(join(root, ".yaat"));
  });

  it.each(["symlinked foreground", "separate installed"])(
    "rejects the %s legacy layout",
    (mode) => {
      const foreground = mode.startsWith("symlinked");
      const args = ["doctor"];
      let legacy = join(root, ".agent-team/releases");
      if (foreground) {
        const alias = join(scratch, "checkout link");
        symlinkSync(root, alias);
        legacy = seedFile(join(root, "config.toml"), "# keep");
        args.splice(0, 1, "init-config", "--base-dir", join(alias, ".yaat"));
      } else mkdirSync(legacy, { recursive: true });
      expectFailure(run("yaat-service", args), legacy, "migrate-layout --check");
      if (foreground) expect(read(legacy)).toBe("# keep");
      expectAbsent(base, trace);
    },
  );

  it("routes offline doctor without config or Pi to a compatible build", () => {
    rmSync(nvm.pi);
    stubBundle();
    const args = ["--doctor", "--json"];
    const report = { args, base, cwd: root, node: nvm.node };
    expect(JSON.parse(ok("yaat-service", ["doctor", "--json"]))).toEqual(report);
    const staged = join(releasesDir(), "gen-fixture");
    stubBundle(staged);
    link("gen-fixture", join(releasesDir(), "current"));
    expect(start(args)).toEqual(report);
    rmSync(join(staged, "instance-layout-v1"));
    expectFailure(run("start-server", args), staged);
    expectAbsent(trace, base);
  });

  it("re-pins TOML without evaluating malformed paths or using dev Pi", () => {
    const old = runtime(join(root, 'résumé\\#" old'), "v26.3.0", "old");
    const pins = (paths: typeof nvm) =>
      Object.entries(paths)
        .map(([key, value]) => `  ${key} = ${JSON.stringify(value)} # keep`)
        .join("\n");
    const toml = (paths: typeof nvm) =>
      `[user]\nname = """\n[runtime]\n"""\n  [ "runtime" ] # comment\n${pins(paths)}\n`;
    const file = seedFile(configAt(), toml(old));
    stubBundle();
    expect(start()).toMatchObject(old);
    install();
    expect(read(file)).toBe(toml(nvm));
    expectPins(nvm);
    const devBin = join(root, "node_modules/.bin");
    link(old.pi, join(devBin, "pi"));
    const dev = { PATH: prependPath(`${devBin}:${dirname(old.node)}`) };
    rmSync(nvm.pi);
    expect(start(["--doctor"], dev)).toMatchObject(nvm);
    expect(run("setup-prereqs", ["--check"], dev).status).toBe(1);
    rmSync(nvm.node);
    expectFailure(run("start-server", ["--doctor"], dev), nvm.node);
    const before = traces();
    seedFile(file, toml({ ...nvm, node: '$(printf evaluated >> "$TRACE")' }));
    expectFailure(run("start-server", ["--doctor"], dev), "invalid runtime pins");
    expect(traces()).toBe(before);
  });

  it("pins fnm before its transient bin disappears", () => {
    const installation = join(home, ".local/share/fnm/node-versions/v26.3.0/installation");
    const fnm = runtime(join(installation, "bin"), "v26.3.0", "fnm");
    const multishell = join(root, "fnm_multishells/transient");
    link(installation, multishell);
    install({ PATH: prependPath(join(multishell, "bin")), FNM_MULTISHELL_PATH: multishell });
    expectPins(fnm);
    rmSync(multishell);
    stubBundle();
    expect(start()).toMatchObject(fnm);
  });

  it("pins a resolved mise shim, not the transient shim itself", () => {
    const data = join(home, "mise data");
    const shim = executable(join(data, "shims"), "node", "exit 19");
    const mise = runtime(join(data, "installs/node/26.3.0/bin"), "v26.3.0", "mise");
    const active = { PATH: prependPath(dirname(shim)), MISE_DATA_DIR: data };
    for (const [target, pins] of [
      [dirname(shim), nvm],
      [dirname(mise.node), mise],
    ] as const) {
      executable(
        bin,
        "mise",
        `[[ $1 = which && "$PWD" == ${shellQuote(root)} ]] || exit 2
printf '%s/%s\\n' ${shellQuote(target)} "$2"`,
      );
      install(active, home);
      expectPins(pins);
    }
  });

  it("uses the selected instance pins without changing instance data", () => {
    const instance = join(home, "selected");
    const args = ["--base-dir", instance];
    const deps = ["install-deps", ...args];
    expect(ok("yaat-service", [...deps, "--dry-run"])).toContain(installFlags);
    expectAbsent(trace, instance);
    ok("yaat-service", [...installArgs, ...args]);
    const before = inventory(instance, "preflight");
    const other = alternateRuntime();
    rmSync(nvm.pi);
    writeFileSync(trace, "");
    const caller = { PATH: prependPath(dirname(other.node)), YAAT_NODE_BIN: other.node };
    ok("yaat-service", deps, caller, home);
    expect(traceLines()).toEqual(["nvm-npm", ...installFlags.split(" "), root, nvm.node, nvm.pi]);
    expect(inventory(instance, "preflight")).toEqual(before);
    expectAbsent(base);
  });

  const legacyCommands = [
    ["yaat-service", ["deploy"]],
    ["yaat-service", ["deploy-deferred", "0"]],
    ["deploy-deferred", ["0"]],
  ] as const;

  it("previews without writes and rejects conflicting options before any actions", () => {
    const preview = ok("yaat-service", ["deploy", "--offline", "--dry-run", "--verify"]);
    expectContains(preview, "npm test before staging", "stop, switch, start");
    for (const command of ["start", "deploy-deferred", "deploy-gc"])
      expectFailure(run("yaat-service", ["--offline", command]), "only supported with deploy");
    expectFailure(run("yaat-service", ["deploy", "--offline", "--no-build"]), "--no-build");
    expectAbsent(trace, base, join(root, ".yaat"));
  });

  it("holds the checkout lock against offline and staged workers", () => {
    const release = (name: string) => join(releasesDir(), name);
    link("gen-keep", release("current"));
    chmodSync(releasesDir(), 0o700);

    const locked = (args: string[]) =>
      bash(
        `chmod 700 .yaat; exec 9>>.yaat/deploy.lock; ${takeCheckoutLock} || exit 9; "$@"; result=$?; exit "$result"`,
        args,
      );
    expectFailure(
      locked(["scripts/yaat-service.sh", "deploy", "--offline"]),
      "Another deploy holds",
    );
    expectAbsent(release("jobs"));
    const controller = join(root, "scripts/deploy-controller.mjs");
    expect(runNode([controller, "prepare", root, "two"]).status).toBe(0);
    for (const args of [
      ["offline", root, "direct"],
      ["gc", root],
    ])
      expectFailure(locked([nvm.node, controller, ...args]), "Another deploy holds");
    expectAbsent(release("jobs/direct"));
    const worker = ["scripts/deploy-deferred.sh", "--when-idle", "--timeout", "1", "--job", "two"];
    expect(locked(worker).status).toBe(1);
    expect(JSON.parse(read(release("jobs/two/status.json")))).toMatchObject({
      error: "lock-failed",
    });
    expect(readlinkSync(release("current"))).toBe("gen-keep");
    expectAbsent(trace, base, release("previous"), release("transaction.json"));
  });

  it("fails closed on corrupt or orphaned transactions", () => {
    const journal = join(releasesDir(), "transaction.json");
    link("gen-keep", join(releasesDir(), "current"));
    for (const [script, args] of legacyCommands)
      expectFailure(run(script, [...args]), "deploy-deferred --when-idle", "deploy --offline");
    seedFile(join(releasesDir(), "jobs/lost/status.json"), '{"id":"lost","phase":"restarting"}');
    const lost = {
      id: "lost",
      candidate: "gen-lost",
      prior: "gen-keep",
      controllerPid: process.pid,
    };
    const commands = [
      ...legacyCommands,
      ["yaat-service", ["deploy", "--offline", "--verify"]],
    ] as const;
    for (const record of ["{", JSON.stringify(lost)]) {
      writeFileSync(journal, record);
      const before = inventory(releasesDir(), "preflight");
      for (const [script, args] of commands) {
        const result = run(script, [...args]);
        expectFailure(result, "manually inspect transaction.json, current, and the target unit");
        expect(result.stderr).not.toMatch(/deploy --offline|deploy-deferred|deploy-status/);
      }
      expect(inventory(releasesDir(), "preflight")).toEqual(before);
      expectAbsent(trace, base);
    }
  });

  it.each(["succeeded", "rolled_back"])("verifies stopped offline deploy: %s", async (phase) => {
    const rollback = phase === "rolled_back";
    const manifest = '{"icons":[{"src":"/icons/test.png"}]}';
    // Short private socket path also works under macOS's Unix socket length limit.
    const instance = realpathSync(mkdtempSync("/tmp/yaat-maint-"));
    onTestFinished(() => rmSync(instance, { recursive: true, force: true }));
    const prior = join(releasesDir(), "gen-old");
    mkdirSync(prior, { recursive: true, mode: 0o700 });
    stubBundle(prior);
    seedFile(join(prior, "history-worker.js"), "old");
    seedFile(join(prior, "webview/index.html"), "old");
    seedFile(join(prior, "webview/manifest.webmanifest"), manifest);
    seedFile(join(prior, "webview/icons/test.png"), "icon");
    link("gen-old", join(releasesDir(), "current"));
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
  cd "$YAAT_BUILD_OUT_DIR"; mkdir -p webview/icons; touch instance-layout-v1 history-worker.js pi-extension.mjs pi-bash-timeout.mjs webview/index.html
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
    # A new offline caller must be denied throughout cutover, not just during staging.
    if scripts/yaat-service.sh deploy --offline >> "$TRACE" 2>&1; then exit 90; fi
    for entry in 'yaat-service.sh deploy' 'deploy-deferred.sh 0'; do
      if scripts/$entry >> "$TRACE" 2>&1; then exit 91; fi
    done ;;
  *' start '*)
    if [[ "\${ROLLBACK:-}" = 1 && $(readlink .yaat/releases/current) != gen-old ]]; then exit 93; fi
    touch ${shellQuote(running)} ;;
  *) exit 92 ;;
esac`,
    );
    const hits: string[] = [];
    const locksDuringVerification: Array<number | null> = [];
    const tryCheckoutLock = () => bash(`exec 9>>.yaat/deploy.lock; ${takeCheckoutLock}`).status;
    const http = httpServer((req, res) => {
      hits.push(req.url!);
      locksDuringVerification.push(tryCheckoutLock());
      res.end(req.url === "/manifest.webmanifest" ? manifest : "icon");
    });
    const port = await listenOnLoopback(http);
    onTestFinished(() => closeLoopback(http));
    const calls = await deploySocket(instance, () =>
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
    );
    const target = ["--base-dir", instance, "--label", "maintenance-test", "--port", String(port)];
    const args = ["deploy", "--offline", "--verify", ...target];
    const run = promisify(execFile)(join(root, "scripts/yaat-service.sh"), args, {
      cwd: root,
      env: { ...env, ROLLBACK: rollback ? "1" : "" },
      timeout: 12_000,
    });
    if (rollback)
      await expect(run).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("rolled_back") as unknown,
      });
    const result = rollback ? undefined : await run;
    const { id, job } = scheduledJob();
    if (result) expect(result.stdout).toContain(`Offline deploy ${id}: succeeded`);
    expect(JSON.parse(read(join(job, "status.json")))).toMatchObject({
      id,
      mode: "offline",
      phase,
    });
    expect(traceLines().filter((line) => line.includes(`deploy-status ${id}`))).toHaveLength(
      rollback ? 6 : 3,
    );
    const serviceActions = traceLines().filter((line) => /--user (stop|start) /.test(line));
    expect(serviceActions.map((line) => line.split(" ")[1])).toEqual(
      rollback ? ["stop", "start", "stop", "start"] : ["stop", "start"],
    );
    expect(traces()).toMatch(/run check\ntest\nrun build -w webview/);
    expect(readlinkSync(join(releasesDir(), "current"))).toBe(rollback ? "gen-old" : `gen-${id}`);
    expect(readlinkSync(join(releasesDir(), "previous"))).toBe("gen-old");
    expect(calls).toEqual(["status", "status"]);
    expect(hits).toEqual(["/manifest.webmanifest", "/icons/test.png"]);
    expect(locksDuringVerification).toEqual([1, 1]);
    expect(tryCheckoutLock()).toBe(0);
    expectAbsent(join(releasesDir(), "transaction.json"));
  });

  it("uses installed pins for a fixed-delay deploy", () => {
    install();
    rmSync(nvm.pi);
    const other = alternateRuntime();
    writeFileSync(trace, "");
    ok("deploy-deferred", ["0"], {
      PATH: prependPath(dirname(other.node)),
      YAAT_DEPLOY_LOG: undefined,
      YAAT_DEPLOY_RESTART_CMD: 'echo "fake restart" >> "$TRACE"',
    });
    expect(traces()).toBe(`nvm-npm\nrun\nbuild\n${nvm.node}\n${nvm.pi}\nfake restart\ncurl\n`);
    const log = join(base, "logs/deploy.log");
    expect(read(log)).toContain("health check ok");
    expect(modeOf(log)).toBe(0o600);
    expect(modeOf(join(root, ".yaat/deploy.lock"))).toBe(0o600);
  });
});
