import { fork, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { entryHint, isCI, rerunCommand, useNativeReporter } from "./test-reporter.mjs";
import { browserWorkers, jobPreload, workerSlots, withTestLock } from "./test-resources.mjs";

const [workspace, tier, ...args] = process.argv.slice(2);
const script = fileURLToPath(import.meta.url);
const repo = dirname(dirname(script));

function runAsync(args, cwd, env = process.env) {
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

function buildPiExtensions() {
  return runAsync(["esbuild.mjs", "--pi-extensions-only"], join(repo, "service"), {
    ...process.env,
    YAAT_BUILD_OUT_DIR: join(repo, "dist"),
  });
}

async function timed(label, run) {
  const start = performance.now();
  const status = await run();
  console.log(`[${label}] ${((performance.now() - start) / 1000).toFixed(2)}s`);
  return status;
}

async function runRoot() {
  const workspaceRun = (workspace, suite, flags = []) =>
    runWorkspace(workspace, suite, flags, join(repo, workspace), tier === "ci" || tier === "slow");
  const parallel = async (...runs) => (await Promise.all(runs)).find(Boolean) ?? 0;
  const workers = !(tier === "ci" && isCI(process.env))
    ? Math.max(1, Math.min(4, Math.floor(workerSlots() / 2)))
    : Math.max(1, Math.min(4, Math.ceil(availableParallelism() / 3)));
  const pools = async (...jobs) => {
    if (isCI(process.env) || workerSlots() > 1) return parallel(...jobs.map((run) => run()));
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
        "scripts/capture-tooling.test.ts",
        "scripts/test-loc-ratio.test.mjs",
        "scripts/test-resources.test.mjs",
      ],
      repo,
    );
  const chromiumWorkers = tier === "ci" && isCI(process.env) ? workers : browserWorkers();
  const browser = () =>
    workspaceRun("webview", "browser", ["--from-suite", `--maxWorkers=${chromiumWorkers}`]);
  const browserE2e = (files) =>
    workspaceRun("service", "e2e", [
      "--from-suite",
      "--fileParallelism",
      `--maxWorkers=${Math.min(2, chromiumWorkers)}`,
      ...files,
    ]);
  switch (tier) {
    case "unit":
      return (
        (await workspaceRun("service", tier, args)) ||
        (await workspaceRun("webview", tier, args)) ||
        (args.length ? 0 : tooling())
      );
    case "fast": {
      const guard = async () => {
        const { assessTestLoc, measureTestLoc } = await import("./test-loc-ratio.mjs");
        const { level, message } = assessTestLoc(measureTestLoc(repo));
        if (message) console.error(message);
        return level === "error" ? 1 : 0;
      };
      if (args.length)
        return (
          (await guard()) ||
          (await workspaceRun("service", tier, args)) ||
          workspaceRun("webview", tier, args)
        );
      return timed("fast", () =>
        parallel(
          pools(
            () => workspaceRun("service", tier),
            () => workspaceRun("webview", tier),
          ),
          guard(),
        ),
      );
    }
    case "browser":
      return workspaceRun("webview", tier, args);
    case "e2e":
      return workspaceRun("service", tier, args);
    case "slow": {
      const npm = process.env.npm_execpath;
      if (!npm || args.length) throw new Error("Use npm run test:slow without filters.");
      const stabilityE2e = async () =>
        // Build once before either worker can read dist/webview.
        (await runAsync(
          [npm, "run", "--silent", "build", "-w", "webview", "--", "--logLevel", "error"],
          repo,
        )) ||
        browserE2e([
          "demo-browser.test.ts",
          "journey-markdown-images.test.ts",
          "journey-mermaid.test.ts",
          "journey-pilot-subagent.test.ts",
        ]);
      const units = () =>
        pools(
          () =>
            workspaceRun("service", "unit", [
              workerFlag,
              "--exclude",
              "**/{deterministic-process-exit,export-anon-corpus,git-env,test-output-governance}.test.*",
            ]),
          () =>
            workspaceRun("webview", "unit", [
              workerFlag,
              "--exclude",
              "**/{queue-journey,telemetry,pwa,browser-server,events,format,textKeys}.test.*",
            ]),
          tooling,
        );
      const check = () => runAsync([npm, "run", "check"], repo);
      return timed("slow", async () => {
        const built = await buildPiExtensions();
        if (built) return built;
        if (
          totalmem() <= 24 * 2 ** 30 ||
          workerSlots() < 2 * workers + chromiumWorkers + Math.min(2, chromiumWorkers)
        )
          return (await check()) || (await units()) || (await browser()) || stabilityE2e();
        return parallel(check(), units(), browser(), stabilityE2e());
      });
    }
    case "ci": {
      const npm = process.env.npm_execpath;
      if (!npm || args.length) throw new Error("Use npm run test:ci without filters.");
      return timed("ci", async () => {
        // Overlap Playwright's slow Windows Server Media Foundation install with
        // build and unit suites that do not launch Chromium.
        const chromiumReady =
          process.env.YAAT_CI_INSTALL_CHROMIUM === "1"
            ? (() => {
                const require = createRequire(join(repo, "package.json"));
                const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
                return timed("playwright-install", () =>
                  runAsync([cli, "install", "--with-deps", "chromium"], repo),
                );
              })()
            : Promise.resolve(0);
        const build = await runAsync([npm, "run", "build"], repo);
        if (build) {
          await chromiumReady;
          return build;
        }
        const windows = process.platform === "win32";
        const tags = windows ? "!shutdown-stress and !offline-migration" : "!shutdown-stress";
        const units = () =>
          pools(
            () => workspaceRun("service", "unit", [workerFlag, `--tagsFilter=${tags}`]),
            () => workspaceRun("webview", "unit", [workerFlag]),
          );
        const journeys = () =>
          browserE2e(["demo-browser.test.ts", "journey-", "telemetry-browser.test.ts"]);
        const common = await (async () => {
          if (!isCI(process.env))
            return (
              (await chromiumReady) ||
              (await units()) ||
              (await tooling()) ||
              (await browser()) ||
              journeys()
            );
          const runningUnits = units();
          const browserReliability = async () =>
            (await chromiumReady) ||
            (await browser()) ||
            (windows && (await runningUnits)) ||
            journeys();
          return parallel(runningUnits, browserReliability(), tooling());
        })();
        if (common) return common;
        // The Windows migrator must refuse ANY running YAAT process; the host is now idle.
        if (windows)
          return workspaceRun("service", "unit", [
            "--maxWorkers=1",
            "--tagsFilter=offline-migration",
            "pi-session.test.ts",
            "web-push.test.ts",
          ]);
        if (process.platform !== "linux") return 0;
        // Pi takes a host-level port baseline. Run it after all other test listeners close.
        return workspaceRun("service", "e2e", [
          "--from-suite",
          "pi-deterministic.test.ts",
          "pi-recovery-context.test.ts",
        ]);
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
  if (tier === "browser" && !fromSuite && !args.some((arg) => /^--maxWorkers(?:=|$)/.test(arg)))
    args.unshift(`--maxWorkers=${browserWorkers()}`);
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
    `--reporter=${join(repo, "scripts/test-reporter.mjs").replaceAll("\\", "/")}`,
  ]);
  const child = fork(cli, ["run", ...flags], {
    execArgv: jobPreload(),
    cwd,
    env: {
      ...process.env,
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

process.exitCode = await withTestLock(tier, () =>
  workspace === "root" ? runRoot() : runWorkspace(workspace, tier, args),
);
