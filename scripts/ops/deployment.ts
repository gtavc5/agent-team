import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ensurePrivateDir } from "../../service/src/storage/layout.ts";
import { explainTransaction } from "../deploy-controller.ts";
import { parseCli, type ParsedCli, uint } from "./cli-options.ts";
import { health, writeLog } from "./health.ts";
import { DeployLockBusy, withDeployLock } from "./lock.ts";
import { checkoutLayout, pathEntry, requireMigrated } from "./paths.ts";
import { runtime, type Runtime } from "./runtime.ts";
import {
  command,
  ensureLog,
  gui,
  manage,
  plistLogs,
  plistPath,
  renderPlist,
  shellQuote,
  succeeds,
  target,
  type Unit,
} from "./unit.ts";
import { errorMessage } from "./values.ts";

const controller = (repo: string) => join(repo, "scripts/deploy-controller.mjs");
const deferredScript = (repo: string) => join(repo, "scripts/deploy-deferred.sh");
const prepareRuntime = (u: Unit, npm = true) =>
  runtime(u.repo, u.instance.root, { npm, optionalPi: true });
const exportedTarget = (u: Unit, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...env,
  AGENT_TEAM_PORT: u.port,
  AGENT_TEAM_BASE_DIR: u.instance.root,
  YAAT_SERVICE_LABEL: u.label,
  YAAT_SYSTEMCTL_BIN: u.systemctl,
  YAAT_LAUNCHCTL_BIN: u.launchctl,
  YAAT_UID: u.uid,
  YAAT_SERVICE_OS: u.os,
  YAAT_PLIST_DIR: u.plistDir,
  YAAT_UNIT_DIR: u.unitDir,
});

async function checkJournal(repo: string) {
  const { releaseTransactionFile, releasesDir } = checkoutLayout(repo);
  if (pathEntry(releaseTransactionFile)) await explainTransaction(repo, releasesDir);
}

async function checkedLock<T>(u: Unit, action: () => Promise<T>): Promise<T> {
  if (u.dryRun) {
    await checkJournal(u.repo);
    return action();
  }
  try {
    return await withDeployLock(u.repo, async () => {
      await checkJournal(u.repo);
      return action();
    });
  } catch (error) {
    if (error instanceof DeployLockBusy) await checkJournal(u.repo);
    throw error;
  }
}

function unstaged(repo: string) {
  if (pathEntry(join(checkoutLayout(repo).releasesDir, "current"))?.isSymbolicLink())
    throw new Error(
      "For staged releases use deploy-deferred --when-idle --timeout <seconds>, or deploy --offline in an authorized maintenance window",
    );
}

export async function deployCommand(parsed: ParsedCli): Promise<void> {
  const { unit: u, wait, flag } = parsed;
  const verify = flag("verify"),
    build = !flag("no-build");
  if (flag("offline")) {
    if (u.dryRun) {
      await checkJournal(u.repo);
      if (verify) console.log("[dry-run] npm run check && npm test before staging");
      console.log(
        "[dry-run] stage and preflight a fresh generation; stop, switch, start, verify or roll back",
      );
      return;
    }
    await checkJournal(u.repo);
    const selected = prepareRuntime(u);
    command(
      selected.node,
      [controller(u.repo), "offline", u.repo, randomUUID(), ...(verify ? ["verify"] : [])],
      false,
      { env: exportedTarget(u, selected.env) },
    );
    return;
  }
  await checkedLock(u, async () => {
    unstaged(u.repo);
    const selected = prepareRuntime(u, build || verify);
    const options = { cwd: u.repo, env: selected.env };
    if (verify) {
      command(selected.npm, ["run", "check"], u.dryRun, options);
      command(selected.npm, ["test"], u.dryRun, options);
    }
    if (build) command(selected.npm, ["run", "build"], u.dryRun, options);
    manage(u, "restart", options);
    if (!(await health(u, wait || "15", selected.env))) process.exitCode = 1;
  });
}

export function deployJob(u: Unit, action: "gc" | "status" | "cancel", id: string): void {
  if (action !== "gc" && !id) throw new Error("A deploy ID is required");
  const selected = runtime(u.repo, u.instance.root);
  command(
    selected.node,
    [controller(u.repo), action, u.repo, ...(action === "gc" ? [] : [id])],
    u.dryRun,
    { env: exportedTarget(u, selected.env) },
  );
}

const transientEnv = [
  "AGENT_TEAM_PORT",
  "AGENT_TEAM_BASE_DIR",
  "YAAT_SERVICE_LABEL",
  "YAAT_PLIST_DIR",
  "YAAT_UNIT_DIR",
  "YAAT_DEPLOY_SKIP_BUILD",
  "YAAT_DEPLOY_LOG",
  "YAAT_DEPLOY_RESTART_CMD",
  "YAAT_SERVICE_OS",
  "YAAT_UID",
  "YAAT_SYSTEMCTL_BIN",
  "YAAT_LAUNCHCTL_BIN",
  "YAAT_NODE_BIN",
  "YAAT_NPM_BIN",
  "YAAT_PI_BIN",
  "PATH",
];

function enqueueLinux(u: Unit, args: string[], env: NodeJS.ProcessEnv, job: string): boolean {
  if (!succeeds(u.systemctl, ["--user", "show-environment"], { env })) return false;
  return succeeds(
    u.systemdRun,
    [
      "--user",
      "--no-block",
      "--collect",
      `--unit=yaat-deploy-${job}`,
      ...transientEnv.filter((key) => env[key] !== undefined).map((key) => `--setenv=${key}`),
      ...args,
    ],
    { env },
  );
}

function enqueueDarwin(
  u: Unit,
  worker: string[],
  selected: Runtime,
  env: NodeJS.ProcessEnv,
  job: string,
): boolean {
  const logDir = join(u.instance.logsDir, "deploy");
  ensurePrivateDir(logDir, u.instance.root);
  const log = join(logDir, `${job}.log`);
  ensureLog(log, u.instance.root, true);
  const plist = join(checkoutLayout(u.repo).releasesDir, "jobs", job, "controller.plist");
  const label = `com.yaat.deploy.${job}`;
  const plistEnv = Object.fromEntries(
    transientEnv.filter((key) => !key.startsWith("YAAT_DEPLOY_")).map((key) => [key, env[key]]),
  );
  const args = [
    selected.node,
    join(u.repo, "scripts/yaat-service.ts"),
    "__launchd-worker",
    ...worker,
  ];
  const content = renderPlist(
    label,
    args,
    {
      ...plistEnv,
      YAAT_JOB_TARGET: `${gui(u)}/${label}`,
      NODE_OPTIONS: "",
      NODE_V8_COVERAGE: "",
      NODE_DISABLE_COMPILE_CACHE: "1",
    },
    `  <key>ProcessType</key><string>Interactive</string>\n  <key>RunAtLoad</key><true/>\n  <key>LaunchOnlyOnce</key><true/>\n${plistLogs(log, log)}`,
  );
  writeFileSync(plist, content, { mode: 0o600, flag: "wx" });
  return succeeds(u.launchctl, ["bootstrap", gui(u), plist], { env, stdio: "inherit" });
}

export async function schedule(parsed: ParsedCli): Promise<void> {
  const { unit: u, timeout, extra, flag } = parsed;
  const script = deferredScript(u.repo);
  if (flag("when-idle")) {
    if (u.os === "Linux" && (process.platform !== "linux" || !succeeds("flock", ["--version"])))
      throw new Error("Safe deployment requires Linux systemd and flock");
    if (!/^[1-9][0-9]{0,4}$/.test(timeout) || Number(timeout) > 86400)
      throw new Error("Timeout must be 1–86400 seconds");
    if (extra || flag("no-build") || flag("verify"))
      throw new Error("Safe deployment takes no delay, --verify, or --no-build");
    if (u.dryRun) {
      console.log(`[dry-run] schedule safe deploy with ${timeout}s timeout`);
      return;
    }
    await checkJournal(u.repo);
    const selected = prepareRuntime(u);
    const env = exportedTarget(u, selected.env);
    const job = randomUUID();
    const invoke = (action: string) =>
      command(selected.node, [controller(u.repo), action, u.repo, job], false, { env });
    invoke("prepare");
    const worker = ["--when-idle", "--timeout", timeout, "--job", job];
    let enqueued = false;
    try {
      enqueued =
        u.os === "Linux"
          ? enqueueLinux(u, [script, ...worker], env, job)
          : enqueueDarwin(u, worker, selected, env, job);
    } catch (error) {
      console.error(errorMessage(error));
    }
    if (!enqueued) {
      invoke("launch-failed");
      throw new Error(
        `Could not schedule safe deploy ${job} via ${u.os === "Linux" ? "enqueue_linux_deploy" : "enqueue_darwin_deploy"}; no fallback`,
      );
    }
    console.log(`Scheduled safe deploy ${job}. Check with deploy-status ${job}.`);
    return;
  }
  const delay = extra || "10";
  if (!uint(delay)) throw new Error(`delay must be a non-negative integer (got '${delay}')`);
  await checkJournal(u.repo);
  unstaged(u.repo);
  if (!existsSync(script)) throw new Error(`missing ${script}`);
  const selected = prepareRuntime(u, !flag("no-build") || flag("verify"));
  if (u.dryRun) {
    console.log(`[dry-run] detach ${shellQuote(script)} ${delay}`);
    return;
  }
  const env = exportedTarget(u, selected.env);
  if (flag("no-build")) env.YAAT_DEPLOY_SKIP_BUILD = "1";
  if (
    u.os !== "Linux" ||
    !enqueueLinux(u, [script, delay], env, `${Math.floor(Date.now() / 1000)}-${process.pid}`)
  ) {
    if (u.os === "Linux")
      console.error("[warn] systemd-run unavailable; using legacy best-effort nohup fallback.");
    // Node's detached child starts a session/process group without relying on
    // setsid(1), nohup(1), or a Perl script on the host.
    const child = spawn(script, [delay], { detached: true, env, stdio: "ignore" });
    child.unref();
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  }
  console.log(
    `Scheduled deferred deploy in ${delay}s (log: ${env.YAAT_DEPLOY_LOG || join(u.instance.logsDir, "deploy.log")}).`,
  );
}

export async function worker(repo: string, args: string[], launchd: boolean): Promise<void> {
  const parsed = parseCli(repo, ["worker"]);
  if (parsed.help) throw new Error("Invalid worker arguments");
  const u = parsed.unit;
  if (args[0] === "--when-idle") {
    const [, timeoutFlag, timeout, jobFlag, job] = args;
    if (args.length !== 5 || timeoutFlag !== "--timeout" || jobFlag !== "--job" || !job)
      throw new Error("Invalid deploy worker arguments");
    if (!process.env.AGENT_TEAM_BASE_DIR) throw new Error("Missing deploy target base dir");
    try {
      requireMigrated(u.instance.root, repo);
      const selected = prepareRuntime(u);
      command(selected.node, [controller(repo), "run", repo, job, timeout], false, {
        env: exportedTarget(u, selected.env),
      });
    } catch (error) {
      if (!launchd) throw error;
      console.error(errorMessage(error));
      // The failure may itself be the layout guard. Recording status must
      // not let a stale worker mutate releases, but can mark its prepared job.
      command(process.execPath, [controller(repo), "controller-failed", repo, job]);
    } finally {
      if (launchd && process.env.YAAT_JOB_TARGET === `${gui(u)}/com.yaat.deploy.${job}`)
        command(u.launchctl, ["bootout", process.env.YAAT_JOB_TARGET]);
    }
    return;
  }
  if (launchd) throw new Error("Invalid launchd worker arguments");
  const delay = args[0] ?? "10";
  if (args.length > 1 || !uint(delay) || !Number.isSafeInteger(Number(delay)))
    throw new Error("Invalid deploy delay");
  requireMigrated(u.instance.root, repo);
  // Preserve long legacy delays without overflowing Node's timer.
  for (let remaining = Number(delay); remaining > 0; remaining -= 86400)
    await sleep(Math.min(remaining, 86400) * 1000);
  requireMigrated(u.instance.root, repo);
  await checkedLock(u, async () => {
    unstaged(repo);
    const explicit = process.env.YAAT_DEPLOY_LOG;
    const log = explicit || join(u.instance.logsDir, "deploy.log");
    if (explicit) mkdirSync(dirname(explicit), { recursive: true, mode: 0o700 });
    else ensurePrivateDir(u.instance.logsDir, u.instance.root);
    ensureLog(log);
    const fd = openSync(log, "a");
    try {
      const hash = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      });
      writeLog(
        fd,
        `=== ${new Date().toString()} build ${hash.status === 0 ? hash.stdout.trim() : "unknown"}`,
      );
      const skip = process.env.YAAT_DEPLOY_SKIP_BUILD;
      const selected = prepareRuntime(u, !skip || skip === "0");
      const options = {
        cwd: repo,
        env: selected.env,
        stdio: ["ignore", fd, fd] as ["ignore", number, number],
      };
      if (skip && skip !== "0") writeLog(fd, `=== build skipped (YAAT_DEPLOY_SKIP_BUILD=${skip})`);
      else {
        command(selected.npm, ["run", "build"], false, options);
        writeLog(fd, "=== build ok, restarting");
      }
      if (process.env.YAAT_DEPLOY_RESTART_CMD)
        command("/bin/bash", ["-c", process.env.YAAT_DEPLOY_RESTART_CMD], false, options);
      else if (
        u.os === "Linux" &&
        spawnSync(u.systemctl, ["--user", "show", "-p", "LoadState", "--value", u.label], {
          env: selected.env,
          encoding: "utf8",
        }).stdout?.trim() === "loaded"
      )
        manage(u, "restart", options);
      else if (
        u.os === "Darwin" &&
        (succeeds(u.launchctl, ["print", target(u)]) || existsSync(plistPath(u)))
      )
        manage(u, "restart", options);
      else {
        const legacy = join(process.env.HOME || "", ".local/bin/agent-team-service");
        if (pathEntry(legacy)?.isFile()) command(legacy, ["restart"], false, options);
        else throw new Error("no supported service manager found; server was not restarted");
      }
      writeLog(fd, "=== restarted");
      if (await health(u, "15", selected.env, fd)) writeLog(fd, "=== health check ok");
      else writeLog(fd, "=== health check timed out (best-effort probe)");
    } catch (error) {
      writeLog(fd, `=== ${errorMessage(error)}`);
      throw error;
    } finally {
      closeSync(fd);
    }
  });
}
