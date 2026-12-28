import { fork, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { offlinePiJourneys } from "./test-tiers.mjs";
import { entryHint, isCI, rerunCommand, useNativeReporter } from "./test-reporter.mjs";
import {
  localWorkers,
  hostSlots,
  jobPreload,
  runCiTestPhases,
  runParallelChecks,
  unsignedGitEnv,
  workerSlots,
  withTestLock,
} from "./test-resources.mjs";

const [workspace, tier, ...args] = process.argv.slice(2);
const script = fileURLToPath(import.meta.url);
const repo = dirname(dirname(dirname(script)));

function runAsync(args, cwd, env = unsignedGitEnv()) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...jobPreload(), ...args], {
      cwd,
      env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}

function resolveBin(cwd, pkg, binName = pkg) {
  const require = createRequire(join(cwd, "package.json"));
  const manifestPath = require.resolve(`${pkg}/package.json`);
  // Resolve the package's JS launcher, not the shell-specific .bin shim. The
  // TypeScript and Oxlint launchers select their native platform binaries.
  const { bin } = require(manifestPath);
  const entry = typeof bin === "string" ? bin : bin?.[binName];
  if (!entry) throw new Error(`Missing ${binName} binary in ${manifestPath}`);
  return join(dirname(manifestPath), entry);
}

function buildPiExtensions() {
  return runAsync(["esbuild.mjs", "--pi-extensions-only"], join(repo, "service"), {
    ...process.env,
    YAAT_BUILD_OUT_DIR: join(repo, "dist"),
  });
}

function buildService() {
  return runAsync(["esbuild.mjs"], join(repo, "service"), {
    ...process.env,
    YAAT_BUILD_OUT_DIR: join(repo, "dist"),
  });
}

function buildWebview() {
  const cwd = join(repo, "webview");
  return runAsync([resolveBin(cwd, "vite"), "build", "--logLevel", "error"], cwd);
}

function typecheckTasks() {
  const args = [resolveBin(repo, "typescript", "tsc"), "-p", "tsconfig.json"];
  return ["webview", "service", "root"].map((name) => ({
    name: `typecheck:${name}`,
    args,
    cwd: name === "root" ? repo : join(repo, name),
  }));
}

function runTypecheck() {
  return runParallelChecks(typecheckTasks(), { label: "typecheck" });
}

function runCheck(concurrency = workerSlots()) {
  const [webviewTc, serviceTc, rootTc] = typecheckTasks();
  // Start the longest read-only checks first when the worker pool is bounded.
  return runParallelChecks(
    [
      { name: "fmt:check", args: [resolveBin(repo, "prettier"), "--check", "."], cwd: repo },
      { name: "lint", args: [resolveBin(repo, "oxlint"), "--type-aware"], cwd: repo },
      webviewTc,
      serviceTc,
      rootTc,
      { name: "contracts", args: ["scripts/dev/check-contracts.ts"], cwd: repo },
    ],
    { label: "check", concurrency },
  );
}

async function timed(label, run) {
  const start = performance.now();
  const status = await run();
  console.log(`[${label}] ${((performance.now() - start) / 1000).toFixed(2)}s`);
  return status;
}

const parallel = async (...runs) => (await Promise.all(runs)).find(Boolean) ?? 0;
const journeyFlags = (workers) => ["--fileParallelism", `--maxWorkers=${Math.min(2, workers)}`];

async function runSelected(tier, args) {
  const { impactArgs, isIgnoredDoc } = await import("./test-impact.mjs");
  const slow = tier === "slow";
  const { plan, json, dryRun } = impactArgs(args, slow);
  const { selected, skipped, mode, explicit = [] } = plan;
  const full = mode === "full";
  const fullMessage =
    "Review the impact and explicitly name each required tag with npm run test:slow -- <tags>.";
  if (json) {
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }
  for (const reason of plan.reasons) console.log(reason);
  if (plan.tags) console.log(`[slow] tags: ${plan.tags.join(", ")}`);
  console.log(
    `[${tier}]${slow ? "" : " " + mode} · ${selected.length} selected · ${skipped} skipped`,
  );
  if (dryRun) {
    for (const { file, reasons } of selected) console.log(`${file} — ${reasons.join(", ")}`);
    return 0;
  }
  if (full && !explicit.length) throw Error(fullMessage);
  if (full) console.log(`[impact] Running ${explicit.length} explicit CI-only file(s), not Slow.`);
  if (mode === "targeted" && !selected.length) {
    if (!plan.files.length)
      throw Error(
        "Empty Git diff. To test committed changes, pass a base SHA before the changes or use --files <paths>.",
      );
    if (!plan.files.every(isIgnoredDoc))
      throw Error("No runnable tests selected. Use --files <paths> to specify affected tests.");
    console.log("[impact] Documentation changes only. No tests run.");
    return 0;
  }
  const groups = Object.groupBy(full ? explicit : selected, (test) => test.suite);
  const paths = (name) => (groups[name] ?? []).map((test) => test.file);
  const workers = localWorkers();
  const run = (name, workspace, suite, flags) => {
    const files = paths(name);
    if (!files.length) return Promise.resolve(0);
    const filters = files.map((file) => file.slice(workspace.length + 1));
    return runWorkspace(workspace, suite, [...flags, ...filters], join(repo, workspace), true);
  };
  const workerFlag = `--maxWorkers=${workers}`;
  const units = (name) =>
    run(name, name, "unit", [workerFlag, ...(slow ? ["--tagsFilter=!mixed-tier or !fast"] : [])]);
  const tooling = () =>
    paths("tooling").length
      ? runAsync(["--test", `--test-concurrency=${workers}`, ...paths("tooling")], repo)
      : Promise.resolve(0);
  const service = () => units("service");
  const web = () =>
    workers === 1
      ? units("webview").then((status) => status || tooling())
      : parallel(units("webview"), tooling());
  const browser = () => run("browser", "webview", "browser", ["--from-suite", workerFlag]);
  const e2e = async () => {
    if (!paths("e2e").length) return 0;
    const offline = paths("e2e").some((file) =>
      offlinePiJourneys.includes(file.slice("service/".length)),
    );
    return (
      (await buildWebview()) ||
      run("e2e", "service", "e2e", ["--from-suite", ...(offline ? [] : journeyFlags(workers))])
    );
  };
  const execute = async () => {
    if ((paths("service").length || paths("e2e").length) && (await buildPiExtensions())) return 1;
    if (workers === 1) return (await service()) || (await web()) || (await browser()) || e2e();
    if (totalmem() > 24 * 2 ** 30 && hostSlots() > 4 * workers)
      return parallel(service(), web(), browser(), e2e());
    // On smaller hosts share Chromium only after jsdom exits. Keep full-stack journeys exclusive.
    const frontend = web();
    if (hostSlots() >= 3 * workers + 1)
      return (
        (await parallel(
          service(),
          frontend.then((status) => status || browser()),
        )) || e2e()
      );
    return (await parallel(service(), frontend)) || (await browser()) || e2e();
  };
  const lock = slow
    ? "slow"
    : paths("browser").length
      ? "browser"
      : paths("e2e").length
        ? "e2e"
        : "unit";
  const result = await withTestLock(lock, () => timed(tier, execute));
  if (full) {
    console.error(fullMessage);
    return result || 1;
  }
  return result;
}

async function runRoot(tier, args) {
  const workspaceRun = (workspace, suite, flags = []) =>
    runWorkspace(workspace, suite, flags, join(repo, workspace), tier === "ci");
  const workers = !(tier === "ci" && isCI(process.env))
    ? localWorkers()
    : workerSlots(Math.min(4, hostSlots(), Math.ceil(availableParallelism() / 3)));
  const pools = async (...jobs) => {
    if (workers > 1) return parallel(...jobs.map((run) => run()));
    for (const run of jobs) {
      const failure = await run();
      if (failure) return failure;
    }
    return 0;
  };
  const workerFlag = `--maxWorkers=${workers}`;
  const tooling = () =>
    runAsync(
      [
        "--test",
        ...(tier === "ci" ? [] : [`--test-concurrency=${workers}`]),
        "scripts/dev/*.test.{ts,mjs}",
      ],
      repo,
    );
  const browser = () =>
    workspaceRun("webview", "browser", ["--from-suite", `--maxWorkers=${workers}`]);
  // Shared CI suites intentionally do not use the selective planner or its ciOnlyFiles
  // exclusion. Only Linux-offline Pi journeys have a separate execution phase.
  const localJourneys = () =>
    workspaceRun("service", "e2e", [
      "--from-suite",
      ...journeyFlags(workers),
      ...offlinePiJourneys.map((file) => `--exclude=${file}`),
    ]);
  switch (tier) {
    case "typecheck":
      if (args.length) throw new Error("Use npm run typecheck without filters.");
      return runTypecheck();
    case "check":
      if (args.length) throw new Error("Use npm run check without filters.");
      return runCheck();
    case "unit":
      return pools(
        () => workspaceRun("service", tier, args),
        () => workspaceRun("webview", tier, args),
        ...(args.length ? [] : [tooling]),
      );
    case "fast":
      if (args.length)
        return (await workspaceRun("service", tier, args)) || workspaceRun("webview", tier, args);
      return timed("fast", () =>
        pools(
          () => workspaceRun("service", tier),
          () => workspaceRun("webview", tier),
        ),
      );
    case "browser":
      return workspaceRun("webview", tier, args);
    case "e2e":
      return workspaceRun("service", tier, args);
    case "ci": {
      if (args.length) throw new Error("Use npm run test:ci without filters.");
      const check = process.env.YAAT_CI_CHECK === "1";
      const installChromium = process.env.YAAT_CI_INSTALL_CHROMIUM === "1";
      return timed("ci", async () => {
        // Download Chromium (including extension support) alongside checks and build when the CI cache misses.
        // All browser suites run headless; omit --with-deps outside Linux so Windows Server
        // skips the ~3m DISM Server-Media-Foundation feature install.
        let chromiumActive = installChromium;
        const chromiumReady = installChromium
          ? (() => {
              const require = createRequire(join(repo, "package.json"));
              const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
              const installArgs =
                process.platform === "linux"
                  ? [cli, "install", "--with-deps", "chromium"]
                  : [cli, "install", "chromium"];
              return timed("playwright-install", () => runAsync(installArgs, repo)).finally(() => {
                chromiumActive = false;
              });
            })()
          : Promise.resolve(0);
        // Reserve one slot while the Chromium installer runs so check does not
        // oversubscribe a 4-vCPU runner.
        const checkConcurrency = Math.max(1, workerSlots() - (chromiumActive ? 1 : 0));
        // Build the service bundle (including standalone Pi extensions) before units
        // start so service tests never race esbuild writing dist/pi-extension.mjs.
        const preparation =
          (check && (await timed("check", () => runCheck(checkConcurrency)))) ||
          (await timed("build:service", buildService));
        if (preparation) {
          await chromiumReady;
          return preparation;
        }
        if (!chromiumActive) {
          const installed = await chromiumReady;
          if (installed) return installed;
        }
        const build = () => timed("build:webview", buildWebview);
        const unitJobs = [
          {
            name: "service:unit",
            slots: workers,
            run: () => workspaceRun("service", "unit", [workerFlag]),
          },
          {
            name: "webview:unit",
            slots: workers,
            run: () => workspaceRun("webview", "unit", [workerFlag]),
          },
        ];
        const common = await runCiTestPhases({
          chromiumReady,
          chromiumActive,
          build,
          unitJobs,
          tooling,
          browser,
          journeys: localJourneys,
        });
        if (common) return common;
        if (process.platform !== "linux") return 0;
        // Pi takes a host-level port baseline. Run it after all other test listeners close.
        return workspaceRun("service", "e2e", ["--from-suite", ...offlinePiJourneys]);
      });
    }
  }
  throw new Error(`Unknown test tier: ${tier}`);
}

async function runWorkspace(workspace, tier, input, cwd = process.cwd(), built = false) {
  const args = [...input];
  const require = createRequire(join(cwd, "package.json"));
  const vitest = dirname(require.resolve("vitest/package.json"));
  const cli = join(vitest, "vitest.mjs");
  const config = {
    fast: "vitest.fast.config.mjs",
    browser: "vitest.browser.config.ts",
    e2e: "vitest.e2e.config.mjs",
  }[tier];
  const fromSuite = args[0] === "--from-suite";
  if (fromSuite) args.shift();
  if (tier !== "e2e" && !fromSuite && !args.some((arg) => /^--maxWorkers(?:=|$)/.test(arg)))
    args.unshift(`--maxWorkers=${localWorkers()}`);
  const flags = [...(config ? ["--config", config] : []), ...args];
  const delimiter = flags.indexOf("--");
  const cliFlags = flags.slice(0, delimiter < 0 ? undefined : delimiter);
  if (cliFlags.some((arg) => arg === "-h" || arg === "--help"))
    return runAsync([cli, "run", ...flags], cwd);
  // Vitest 5 handles --version only on the root command, not `vitest run`.
  if (cliFlags.some((arg) => arg === "-v" || arg === "--version"))
    return runAsync([cli, "--version"], cwd);
  if (!built && workspace === "service" && (tier === "unit" || tier === "e2e")) {
    const result = await buildPiExtensions();
    if (result) return result;
  }
  const { filter, options } = args.length
    ? (await import(pathToFileURL(require.resolve("vitest/node")).href)).parseCLI([
        "vitest",
        "run",
        ...flags,
      ])
    : { filter: [], options: {} };
  const hint = entryHint(tier, filter, options, process.env, fromSuite);
  // Keep machine-readable native stdout intact.
  if (hint) (options.reporter ? console.error : console.log)(hint);
  const insert = (extra) => flags.splice(delimiter < 0 ? flags.length : delimiter, 0, ...extra);
  if (
    useNativeReporter(options, process.env) ||
    ["watch", "ui", "standalone"].some((option) => options[option])
  ) {
    if (!options.reporter && process.env.VERBOSE === "1") insert(["--reporter=verbose"]);
    return runAsync([cli, "run", ...flags], cwd);
  }

  // Run the real CLI, not startVitest directly: the CLI validates arguments and normalizes options.
  insert([
    "--no-color",
    "--includeTaskLocation",
    "--silent=passed-only",
    `--reporter=${join(repo, "scripts/dev/test-reporter.mjs").replaceAll("\\", "/")}`,
  ]);
  const child = fork(cli, ["run", ...flags], {
    execArgv: jobPreload(),
    cwd,
    env: {
      ...unsignedGitEnv(),
      NO_COLOR: "1",
      YAAT_TEST_REPORTER_CONTEXT: JSON.stringify({ workspace, tier, args, cwd }),
    },
  });
  let reported = false;
  child.on("message", (message) => {
    if (message === "yaat:test-run-reported") reported = true;
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code && !reported) console.error(`Rerun: ${rerunCommand(workspace, tier, args)}`);
      resolve(code ?? 1);
    });
  });
}

if (workspace === "root" && ["impact", "slow"].includes(tier)) {
  try {
    process.exitCode = await runSelected(tier, args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  process.exitCode = await withTestLock(tier, () =>
    workspace === "root" ? runRoot(tier, args) : runWorkspace(workspace, tier, args),
  );
}
