import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import {
  createDelta,
  main,
  planTransfer,
  planWorkflow,
  preflightBoxEnv,
  readyLeases,
  resolveBox,
  verifySerial,
  workflowScript,
  type Command,
} from "./verify-ci.ts";

const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
const target = "a".repeat(40);
const base = "b".repeat(40);
const testEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: testEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const result = (stdout = "", code = 0, stderr = "") => ({ stdout, code, stderr });

void test("portable box discovery honors overrides, then PATH and the home fallback", () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "yaat-box-resolution-"));
  const stub = (...parts: string[]) => {
    const file = join(tmp.path, ...parts, "box");
    mkdirSync(join(tmp.path, ...parts), { recursive: true });
    writeFileSync(file, "unexpected box invocation\n");
    chmodSync(file, 0o700);
    return file;
  };
  const explicit = stub("explicit");
  const configured = stub("env");
  const onPath = stub("path");
  const fallback = stub(".local", "bin");
  const env = {
    YAAT_BOX_BIN: configured,
    PATH: [join(tmp.path, "missing"), join(tmp.path, "path")].join(delimiter),
  };
  const options = { home: tmp.path, env };
  assert.equal(resolveBox(explicit, options), explicit);
  assert.equal(resolveBox(undefined, options), configured);
  assert.equal(resolveBox(undefined, { ...options, env: { PATH: env.PATH } }), onPath);
  assert.equal(resolveBox(undefined, { ...options, env: {} }), fallback);
});

void test("BOX_NOT_FOUND exits 2, lists the searched paths and instructs agents to ask", () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "yaat-box-missing-"));
  const explicit = join(tmp.path, "explicit");
  const configured = join(tmp.path, "configured");
  const pathEntry = join(tmp.path, "on-path");
  const env = {
    ...testEnv,
    PATH: pathEntry,
    Path: pathEntry,
    YAAT_BOX_BIN: configured,
    HOME: tmp.path,
    USERPROFILE: tmp.path,
  };
  const run = spawnSync(
    process.execPath,
    ["scripts/dev/verify-ci.ts", "--preflight", "--box", explicit],
    { env, encoding: "utf8", timeout: 5000 },
  );
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /BOX_NOT_FOUND/);
  for (const file of [
    explicit,
    configured,
    join(pathEntry, "box"),
    join(tmp.path, ".local", "bin", "box"),
  ])
    assert.ok(run.stderr.includes(file), file);
  assert.match(
    run.stderr,
    /Stop and ask the user whether to install agent-box \(box\), push to run hosted GitHub Actions ci\.yml, or skip CI/,
  );
});

void test("cold CI plans use the real workflow's OS-specific order, inputs and shell environments", () => {
  const install = "Install Playwright Chromium";
  const cache = "Cache Playwright Chromium";
  const resolvePlaywright = "Resolve Playwright version";
  const shared = [
    "actions/checkout@v4",
    "actions/setup-node@v4",
    "npm ci",
    resolvePlaywright,
    cache,
  ];
  const linux = planWorkflow(workflow, "linux");
  const windows = planWorkflow(workflow, "windows");
  assert.deepEqual(
    linux.steps.map((step) => step.name),
    [
      ...shared,
      'pi_binary="$GITHUB_WORKSPACE/node_modules/.bin/pi"',
      "npm run check",
      install,
      "Prove missing Pi fails closed",
      "npm run test:ci",
    ],
  );
  assert.deepEqual(
    windows.steps.map((step) => step.name),
    ["git config --global core.autocrlf false", ...shared, "npm run test:ci"],
  );
  assert.deepEqual(linux.steps.at(-1)?.env, [
    `PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP"'/ms-playwright'`,
    "YAAT_CI_CHECK=''",
    "YAAT_CI_INSTALL_CHROMIUM=''",
  ]);
  assert.deepEqual(windows.steps.at(-1)?.env, [
    `PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP"'/ms-playwright'`,
    "YAAT_CI_CHECK='1'",
    "YAAT_CI_INSTALL_CHROMIUM='1'",
  ]);
  assert.deepEqual(
    linux.warmSteps.map((step) => step.name),
    linux.steps.map((step) =>
      step.name === install ? "Install Playwright Linux system deps" : step.name,
    ),
  );
  assert.deepEqual(windows.warmSteps.at(-1)?.env, [
    `PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP"'/ms-playwright'`,
    "YAAT_CI_CHECK='1'",
    "YAAT_CI_INSTALL_CHROMIUM=''",
  ]);
  const bash = workflowScript(linux, "linux", target);
  const pwsh = workflowScript(windows, "windows", target);
  assert.doesNotMatch(pwsh, /^export PLAYWRIGHT_BROWSERS_PATH=/m, "workflow env is step-scoped");
  for (const script of [bash, pwsh]) {
    assert.match(script, /export CI=true/);
    assert.match(script, /export GITHUB_ENV=.* GITHUB_OUTPUT=/);
    assert.ok(script.indexOf("ci_checkout ||") < script.indexOf("npm ci"));
  }
  assert.match(bash, /bash -eo pipefail -c/);
  assert.match(pwsh, /pwsh -NoProfile -NoLogo -NonInteractive/);
  assert.match(
    pwsh,
    /MSYS2_ENV_CONV_EXCL='TMP;TEMP;RUNNER_TEMP;GITHUB_ENV;GITHUB_OUTPUT;GITHUB_WORKSPACE;PLAYWRIGHT_BROWSERS_PATH'/,
  );
  assert.match(pwsh, /cygpath -aw/);
  assert.doesNotMatch(pwsh, /cygpath -am/);
  assert.match(pwsh, /Expected TMP \(\$env:TMP\) and TEMP \(\$env:TEMP\) to match RUNNER_TEMP/);
  assert.match(pwsh, /Expected Node 26/);
  assert.throws(
    () =>
      planWorkflow(workflow.replace("npm ci", "npm ci\n        continue-on-error: true"), "linux"),
    /Unsupported step property/,
  );
});

void test(
  "warm workflow skips only provisioned dependencies and invalidates changed lock or browser version",
  { skip: process.platform !== "linux" },
  () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "yaat-warm-workflow-"));
    const home = scratch.path;
    const root = join(home, "src");
    const temp = join(home, "runner temp");
    const bin = join(home, "bin");
    const log = join(home, "calls");
    const core = join(root, "node_modules", "playwright-core");
    for (const path of [root, temp, bin, core]) mkdirSync(path, { recursive: true });
    const executable = (name: string, script: string) =>
      writeFileSync(join(bin, name), `#!/bin/bash\nset -e\n${script}\n`, { mode: 0o700 });
    executable(
      "npm",
      `echo "npm $*" >> "$PROBE_LOG"
if [[ $1 == ci ]]; then touch node_modules/.package-lock.json; fi`,
    );
    executable(
      "npx",
      `echo "npx $*" >> "$PROBE_LOG"
if [[ $2 == install ]]; then
  for name in chromium chromium_headless_shell ffmpeg; do
    dir="$PLAYWRIGHT_BROWSERS_PATH/$name-123"
    mkdir -p "$dir"; touch "$dir/INSTALLATION_COMPLETE"
  done
fi`,
    );
    writeFileSync(join(core, "package.json"), '{"version":"1.2.3"}');
    writeFileSync(
      join(core, "browsers.json"),
      JSON.stringify({
        browsers: ["chromium", "chromium-headless-shell", "ffmpeg"].map((name) => ({
          name,
          revision: "123",
        })),
      }),
    );
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    writeFileSync(join(root, "package-lock.json"), "first\n");
    git(root, "init", "-q");
    const commit = () => {
      git(root, "add", ".");
      git(
        root,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "fixture",
      );
      return git(root, "rev-parse", "HEAD");
    };
    let sha = commit();
    const fixture = workflow
      .replace(/          pi_binary=.*?\n      - if:/s, "          true\n      - if:")
      .replace(/          if PI_BINARY=.*?\n      - run:/s, "          true\n      - run:");
    const linux = planWorkflow(fixture, "linux");
    const apply = (reused: boolean) =>
      execFileSync("bash", ["-c", workflowScript(linux, "linux", sha, reused)], {
        cwd: root,
        env: {
          ...testEnv,
          HOME: home,
          RUNNER_TEMP: temp,
          RUNNER_OS: "Linux",
          RUNNER_ARCH: "X64",
          PATH: [bin, process.env.PATH].join(delimiter),
          PROBE_LOG: log,
        },
        encoding: "utf8",
        timeout: 10_000,
      });
    const installCalls = () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => /^(npm ci|npx playwright install )/.test(line));
    apply(false);
    assert.equal(installCalls().length, 2);
    assert.equal(
      readFileSync(join(temp, ".yaat-warm-playwright"), "utf8").trim(),
      "playwright-chromium-full-Linux-X64-1.2.3",
    );
    assert.match(readFileSync(join(temp, ".yaat-warm-npm-lock"), "utf8"), /^[\da-f]{64}\n$/);
    const warm = apply(true);
    assert.match(warm, /Warm reuse: skipping npm ci/);
    assert.match(
      warm,
      /Warm reuse: Playwright Chromium already installed \(playwright-chromium-full-Linux-X64-1\.2\.3\)/,
    );
    assert.match(readFileSync(log, "utf8"), /^npx playwright install-deps chromium$/m);
    assert.deepEqual(installCalls(), ["npm ci", "npx playwright install --with-deps chromium"]);
    writeFileSync(join(root, "package-lock.json"), "second\n");
    sha = commit();
    assert.doesNotMatch(apply(true), /skipping npm ci/);
    assert.deepEqual(installCalls().slice(2), ["npm ci"]);
    mkdirSync(join(root, "service"));
    writeFileSync(join(root, "service", "package.json"), '{"dependencies":{"changed":"1.0.0"}}');
    sha = commit();
    assert.doesNotMatch(
      apply(true),
      /skipping npm ci/,
      "an unchanged lockfile must not mask manifest drift",
    );
    assert.deepEqual(installCalls().slice(2), ["npm ci", "npm ci"]);
    writeFileSync(join(core, "package.json"), '{"version":"1.2.4"}');
    assert.doesNotMatch(apply(true), /Playwright Chromium already installed/);
    assert.match(installCalls().at(-1)!, /^npx playwright install/);
    assert.equal(
      readFileSync(join(temp, ".yaat-warm-playwright"), "utf8").trim(),
      "playwright-chromium-full-Linux-X64-1.2.4",
    );
    unlinkSync(join(temp, "ms-playwright", "chromium-123", "INSTALLATION_COMPLETE"));
    assert.doesNotMatch(apply(true), /Playwright Chromium already installed/);
    assert.equal(installCalls().at(-1), "npx playwright install --with-deps chromium");
  },
);

void test("Windows warm Chromium path keeps workflow flag when cold and suppresses reinstall only after a match", () => {
  const windows = planWorkflow(workflow, "windows");
  const script = workflowScript(windows, "windows", target, true);
  assert.match(
    script,
    /if \[\[ "\$ci_pw_hit" == true \]\]; then[\s\S]*?YAAT_CI_INSTALL_CHROMIUM=''[\s\S]*?else\n[\s\S]*?YAAT_CI_INSTALL_CHROMIUM='1'/,
  );
  assert.match(script, /ci_pw_key='playwright-chromium-full-'/);
  assert.match(script, /INSTALLATION_COMPLETE/);
  assert.match(script, /ci_mark_playwright[^\n]+\n  exit "\$ci_result"/);
});

void test("transfer planning fails closed without a public base unless snapshot is explicitly requested", () => {
  assert.deepEqual(planTransfer("public", target, target, false), { kind: "remote", base: target });
  assert.deepEqual(planTransfer("public", base, target, false), { kind: "delta", base });
  assert.throws(() => planTransfer("private", base, target, false), /PRIVATE_REPO/);
  assert.throws(() => planTransfer("public", undefined, target, false), /NO_PUSHED_BASE/);
  assert.deepEqual(planTransfer("private", undefined, target, true), { kind: "snapshot" });
});

void test("HEAD delta bundle applies onto a depth-one base and leaves source refs untouched", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "yaat-delta-test-"));
  const source = join(root.path, "source");
  const runner = join(root.path, "runner");
  const scratch = join(root.path, "scratch");
  for (const dir of [source, runner, scratch]) mkdirSync(dir);
  git(source, "init", "-q");
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(source, "file.txt"), String(i));
    git(source, "add", "file.txt");
    git(
      source,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      `commit ${i}`,
    );
  }
  const tip = git(source, "rev-parse", "HEAD");
  const previous = git(source, "rev-parse", "HEAD~1");
  const refs = git(source, "show-ref");
  assert.ok(
    (await createDelta(
      (file, args, opts) => {
        assert.equal(file, "git");
        return Promise.resolve(result(git(opts!.cwd!, ...args)));
      },
      source,
      scratch,
      previous,
      tip,
    )) > 0,
  );
  git(runner, "init", "-q");
  git(runner, "fetch", "--depth=1", "--no-tags", source, previous);
  git(runner, "fetch", join(scratch, "delta.bundle"), "HEAD");
  git(runner, "checkout", "-q", "--detach", tip);
  assert.equal(git(runner, "rev-parse", "HEAD"), tip);
  assert.equal(git(runner, "rev-list", "--count", "HEAD"), "2");
  assert.equal(git(runner, "status", "--porcelain"), "");
  assert.equal(git(source, "show-ref"), refs);
});

const candidate = {
  box: "box",
  repo: "owner/repo",
  target,
  top: ".",
  scratch: ".",
  transfer: { kind: "remote", base: target } as const,
};
const plans = new Map([
  ["linux", planWorkflow(workflow, "linux")],
  ["windows", planWorkflow(workflow, "windows")],
] as const);
const lease = "1234567890";
const ghRuns = (visible = true) =>
  result(
    JSON.stringify({
      workflow_runs: visible ? [{ id: 42, display_title: `agent-box ${lease}` }] : [],
    }),
  );
const ghView = (status = "completed") =>
  result(
    JSON.stringify({
      status,
      conclusion: "cancelled",
      url: "https://github.com/owner/repo/actions/runs/42",
    }),
  );

const leaseRow = (
  id = lease,
  repo = "owner/repo",
  os = "linux",
  status = "in_progress",
  host = "ci.trycloudflare.com",
  age = 8,
) =>
  `${id}  ${repo.padEnd(28)} ${os.padEnd(12)}${String(age).padStart(4)} min  ${status.padEnd(14)} ${host}`;
const lockReceipt = (script = "") => /LEASE_LOCKED:[\da-f-]+/.exec(script)?.[0];
const linuxOnly = new Map([["linux", planWorkflow(workflow, "linux")]] as const);

void test("preflight box ls gets disposable status metadata without live tunnel or SSH cleanup authority", () => {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "yaat-lease-preflight-"));
  const hostState = join(tmp.path, "host-state");
  const metadata = {
    id: lease,
    repo: "owner/repo",
    os: "linux",
    created: "2026-12-25T00:00:00Z",
    runId: 42,
    host: "ci.trycloudflare.com",
  };
  const src = join(hostState, "agent-box", "leases", lease);
  mkdirSync(src, { recursive: true });
  writeFileSync(
    join(src, "lease.json"),
    JSON.stringify({ ...metadata, named: { tunnelId: "actual-tunnel" } }),
  );
  writeFileSync(join(src, "ssh_config"), "existing lease SSH state");
  const env = preflightBoxEnv(tmp.path, { XDG_STATE_HOME: hostState });
  const copy = join(env.XDG_STATE_HOME, "agent-box", "leases", lease);
  assert.deepEqual(readdirSync(copy), ["lease.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(copy, "lease.json"), "utf8")), metadata);
  assert.match(readFileSync(join(src, "lease.json"), "utf8"), /actual-tunnel/);
});

void test("box ls recognizes only in-progress leases with a host", () => {
  const valid = leaseRow();
  assert.deepEqual(
    readyLeases(
      [
        valid,
        leaseRow("0000000001", "owner/repo", "windows", "in_progress", "-"),
        leaseRow("0000000002", "owner/repo", "linux", "ended (cancelled), tunnel left"),
        leaseRow("0000000003", "owner/repo", "linux", "queued"),
        leaseRow("0000000004", "owner/repo", "macos"),
        leaseRow("0000000005", "owner/repo", "linux", "in_progress (pending cleanup)"),
      ].join("\r\n"),
    ),
    [{ id: lease, repo: "owner/repo", os: "linux", age: 8, host: "ci.trycloudflare.com" }],
  );
});

void test("a failed or interrupted workflow retains its lease and unlocks only a finished command", async () => {
  for (const behavior of ["failure", "stop", "timeout"] as const) {
    const calls: string[] = [];
    const stop = new AbortController();
    const run: Command = (file, args) => {
      calls.push(`${file} ${args[0]}${file === "gh" && args[0] === "run" ? ` ${args[1]}` : ""}`);
      if (file === "box" && args[0] === "ls") return Promise.resolve(result(leaseRow()));
      if (file === "box" && args[0] === "run") {
        const receipt = lockReceipt(args[2]);
        if (receipt) return Promise.resolve(result(receipt));
        if (args[2].includes("[step]")) {
          if (behavior === "stop") stop.abort();
          return Promise.resolve(
            result("", 7, behavior === "timeout" ? "timed out" : "step failed"),
          );
        }
      }
      if (file === "gh" && args[0] === "api") return Promise.resolve(ghRuns());
      if (file === "gh" && args[1] === "view") return Promise.resolve(ghView());
      return Promise.resolve(result());
    };
    assert.equal(
      await verifySerial(candidate, plans, { minutes: 45, keepGoing: false }, run, stop.signal),
      1,
    );
    assert.deepEqual(
      calls,
      [
        "box ls",
        "box run",
        "box run",
        "box run",
        "box run",
        ...(behavior === "failure" ? ["box run"] : []),
      ],
      behavior,
    );
  }
});

void test("default and explicit reuse select only the matching lease; fresh skips the inventory", async () => {
  for (const mode of ["auto", "explicit", "fresh"] as const) {
    const other = "abcd678901";
    const chosen = mode === "explicit" ? other : lease;
    const calls: string[][] = [];
    const run: Command = (file, args) => {
      calls.push([file, ...args]);
      if (file === "box" && args[0] === "ls")
        return Promise.resolve(
          result(
            [
              leaseRow("0000000001", "owner/other"),
              leaseRow("0000000002", "owner/repo", "windows"),
              leaseRow(other, "owner/repo", "linux", "in_progress", "ci.trycloudflare.com", 40),
              leaseRow(),
            ].join("\n"),
          ),
        );
      if (file === "box" && args[0] === "up") return Promise.resolve(result(lease));
      if (file === "box" && args[0] === "run") return Promise.resolve(result(lockReceipt(args[2])));
      if (file === "gh" && args[0] === "api")
        return Promise.resolve(
          result(
            JSON.stringify({ workflow_runs: [{ id: 42, display_title: `agent-box ${chosen}` }] }),
          ),
        );
      if (file === "gh" && args[1] === "view") return Promise.resolve(ghView());
      return Promise.resolve(result());
    };
    const options = {
      minutes: 45,
      keepGoing: false,
      lease: mode === "explicit" ? other : undefined,
      fresh: mode === "fresh",
    };
    const input = { ...candidate, transfer: { kind: "delta", base } as const };
    assert.equal(
      await verifySerial(input, linuxOnly, options, run, new AbortController().signal),
      0,
    );
    assert.deepEqual(calls[0].slice(0, 2), ["box", mode === "fresh" ? "up" : "ls"]);
    assert.equal(
      calls.some(([file, cmd]) => file === "box" && cmd === (mode === "fresh" ? "ls" : "up")),
      false,
    );
    assert.ok(
      calls.some(
        ([file, cmd, from, to, path]) =>
          file === "box" &&
          cmd === "cp" &&
          from === "." &&
          to === chosen &&
          path === "delta.bundle",
      ),
    );
    const commands = calls
      .filter(([file, cmd]) => file === "box" && cmd === "run")
      .map((call) => call[3])
      .join("\n");
    assert.equal(commands.includes("Expected an empty agent-box workspace"), mode === "fresh");
    assert.equal(commands.includes("cat-file -e"), mode !== "fresh");
    assert.equal(commands.includes("git clean -fdq\nrm -rf -- dist"), mode !== "fresh");
    assert.equal(commands.includes("git clean -fdxq -e node_modules"), mode !== "fresh");
    assert.ok(calls.some(([file, cmd, id]) => file === "box" && cmd === "down" && id === chosen));
  }
});

void test("an explicit lease requires a real match and never falls back to provisioning", async () => {
  for (const row of [
    leaseRow(lease, "owner/other"),
    leaseRow(lease, "owner/repo", "windows"),
    leaseRow(lease, "owner/repo", "linux", "in_progress", "-"),
    leaseRow(lease, "owner/repo", "linux", "ended (cancelled)"),
  ]) {
    const run: Command = (file, args) => {
      assert.deepEqual([file, ...args], ["box", "ls"]);
      return Promise.resolve(result(row));
    };
    await assert.rejects(
      verifySerial(
        candidate,
        linuxOnly,
        { minutes: 45, keepGoing: false, lease },
        run,
        new AbortController().signal,
      ),
      { code: 2, message: /LEASE_NOT_READY/ },
    );
  }
  for (const flags of [
    ["--lease", lease],
    ["--os", "linux", "--lease", lease, "--fresh"],
    ["--os", "linux", "--lease", "bad-id"],
  ]) {
    await assert.rejects(
      main(flags, () => {
        throw Error("must reject flags before commands");
      }),
      { code: 2, message: /--lease requires/ },
    );
  }
});

void test("a busy runner cannot be released by a competing invocation", async () => {
  const run: Command = (file, args) => {
    if (file === "box" && args[0] === "ls") return Promise.resolve(result(leaseRow()));
    assert.equal(file, "box");
    assert.equal(args[0], "run");
    assert.ok(lockReceipt(args[2]));
    return Promise.resolve(result("WARM_LEASE_BUSY: could not claim runner workspace", 73));
  };
  assert.equal(
    await verifySerial(
      candidate,
      linuxOnly,
      { minutes: 45, keepGoing: false },
      run,
      new AbortController().signal,
    ),
    1,
  );
});

void test("transport loss, a failed unlock and lock startup failure retain the lease without advertising reuse", async (t) => {
  for (const failure of ["transport", "unlock", "startup"] as const) {
    const log = t.mock.method(console, "log", () => {});
    const calls: string[] = [];
    const run: Command = (file, args) => {
      calls.push(`${file} ${args[0]}`);
      if (file === "box" && args[0] === "ls") return Promise.resolve(result(leaseRow()));
      if (file === "box" && args[0] === "up") return Promise.resolve(result(lease));
      if (file === "box" && args[0] === "run") {
        const receipt = lockReceipt(args[2]);
        if (receipt) {
          if (failure === "startup") return Promise.resolve(result("", 74, "Missing RUNNER_TEMP"));
          return Promise.resolve(result(receipt));
        }
        if (args[2].includes("[step]"))
          return Promise.resolve(result("", failure === "transport" ? 255 : 7, "failed"));
        if (args[2].includes('rm -- "$ci_owner"'))
          return Promise.resolve(result("", 1, "unlock outcome lost"));
      }
      if (file === "gh" && args[0] === "api") return Promise.resolve(ghRuns());
      if (file === "gh" && args[1] === "view") return Promise.resolve(ghView());
      return Promise.resolve(result());
    };
    assert.equal(
      await verifySerial(
        candidate,
        linuxOnly,
        { minutes: 45, keepGoing: false, fresh: failure === "startup" },
        run,
        new AbortController().signal,
      ),
      1,
    );
    assert.ok(
      calls.every((call) => call === "box ls" || call === "box up" || call === "box run"),
      failure,
    );
    assert.ok(
      !log.mock.calls.some(
        (call) =>
          typeof call.arguments[0] === "string" && call.arguments[0].includes("KEEPING_WARM_LEASE"),
      ),
      failure,
    );
    log.mock.restore();
  }
});

void test("Stop during startup keeps the announced lease without releasing or cancelling it", async () => {
  const stop = new AbortController();
  const calls: string[] = [];
  const run: Command = (file, args, options) => {
    calls.push(`${file} ${args[0]}${args[0] === "run" ? ` ${args[1]}` : ""}`);
    if (file === "box" && args[0] === "up") {
      const dispatch = `box: ${lease}: dispatched on owner/repo, waiting for a runner`;
      assert.ok(!options?.signal?.aborted);
      stop.abort();
      assert.ok(!options?.signal?.aborted, "a muted dispatch leaves no cleanup identity");
      options?.onStderr?.(dispatch);
      assert.ok(options?.signal?.aborted, "provisioning stops as soon as the lease is known");
      return Promise.resolve(result("", 1, dispatch));
    }
    throw Error(`Unexpected command: ${file} ${args.join(" ")}`);
  };
  assert.equal(
    await verifySerial(
      candidate,
      plans,
      { minutes: 45, keepGoing: true, fresh: true },
      run,
      stop.signal,
      () => Promise.resolve(),
    ),
    1,
  );
  assert.deepEqual(calls, ["box up"]);
});

void test("keep-going does not provision another OS when release fails, even with a completed Actions run", async () => {
  const provisioned: string[] = [];
  const run: Command = (file, args) => {
    if (file === "box" && args[0] === "up") {
      provisioned.push(args[3]);
      return Promise.resolve(result(`${lease}\n`));
    }
    if (file === "box" && args[0] === "run") return Promise.resolve(result(lockReceipt(args[2])));
    if (file === "box" && args[0] === "down")
      return Promise.resolve(result("", 1, "tunnel release failed"));
    if (file === "gh" && args[0] === "api") return Promise.resolve(ghRuns());
    if (file === "gh" && args[1] === "view") return Promise.resolve(ghView());
    return Promise.resolve(result());
  };
  assert.equal(
    await verifySerial(
      candidate,
      plans,
      { minutes: 45, keepGoing: true, fresh: true },
      run,
      new AbortController().signal,
    ),
    1,
  );
  assert.deepEqual(provisioned, ["linux"]);
});

void test("preflight refuses dirty default HEAD but explicitly verifies committed content without a lease", async () => {
  const run: Command = (file, args) => {
    const key = `${file} ${args.join(" ")}`;
    const output = new Map([
      ["gh auth status --hostname github.com", ""],
      [`${process.execPath} ls`, leaseRow()],
      ["git rev-parse --verify --end-of-options HEAD^{commit}", target],
      ["git status --porcelain=v1 --untracked-files=all", " M package.json"],
      ["git rev-parse --show-toplevel", process.cwd()],
      ["git remote get-url origin", "git@github.com:owner/repo.git"],
      ["gh api repos/owner/repo", '{"visibility":"public","default_branch":"main"}'],
      ["gh api repos/owner/repo/commits/main --jq .sha", target],
      [`gh api repos/owner/repo/commits/${target} --jq .sha`, target],
      [`git show ${target}:.github/workflows/ci.yml`, workflow],
    ]).get(key);
    assert.notEqual(output, undefined, `Unexpected command: ${key}`);
    return Promise.resolve(result(output));
  };
  const args = ["--box", process.execPath, "--preflight"];
  await assert.rejects(main(args, run), /DIRTY_TREE/);
  assert.equal(await main([...args, "--ref", "HEAD"], run), 0);
});
