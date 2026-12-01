import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensurePrivateDir } from "../service/src/storage/layout.ts";
import { parseCli } from "./ops/cli-options.ts";
import { initConfig, inspectInstallConfig } from "./ops/config.ts";
import { deployCommand, deployJob, schedule, worker } from "./ops/deployment.ts";
import { health } from "./ops/health.ts";
import { pathEntry, requireMigrated } from "./ops/paths.ts";
import { runtime, writePins } from "./ops/runtime.ts";
import {
  CommandExit,
  command,
  manage,
  register,
  showLogs,
  succeeds,
  uninstall,
} from "./ops/unit.ts";
import { usage } from "./ops/usage.ts";
import { errorMessage } from "./ops/values.ts";

async function main(args: string[]) {
  const repo = realpathSync(dirname(import.meta.dirname));
  if (args[0] === "__worker" || args[0] === "__launchd-worker")
    return worker(repo, args.slice(1), args[0] === "__launchd-worker");
  const parsed = parseCli(repo, args);
  if (parsed.help) {
    process.stdout.write(usage);
    if (!parsed.command && !args.some((arg) => arg === "--help" || arg === "-h"))
      process.exitCode = 1;
    return;
  }
  const { unit: u, config, flag, extra, wait, lines } = parsed;
  const { root: base, configFile } = u.instance;
  const action = parsed.command;
  if (action !== "stop" && action !== "status") requireMigrated(base, repo);
  switch (action) {
    case "init-config":
      return initConfig(u, config);
    case "install-deps": {
      const tools = runtime(repo, base, { npm: true });
      return command(
        tools.npm,
        ["install", "--global=false", "--location=project", "--prefix", repo],
        u.dryRun,
        { cwd: repo, env: tools.env },
      );
    }
    case "install": {
      const tools = runtime(repo, base, { pins: false, npm: true, pi: true });
      if (
        !u.dryRun &&
        !succeeds(tools.pi, ["--version"], { env: { ...tools.env, PI_OFFLINE: "1" } })
      )
        throw new Error(`could not run Pi at ${tools.pi}`);
      if (pathEntry(configFile)) {
        inspectInstallConfig(u, config);
        if (!u.dryRun) ensurePrivateDir(base);
      } else initConfig(u, config);
      if (!flag("no-build"))
        command(tools.npm, ["run", "build"], u.dryRun, { cwd: repo, env: tools.env });
      if (u.dryRun)
        console.log(
          `[dry-run] pin runtime in [runtime] in ${configFile}:\n  node: ${tools.node}\n  npm: ${tools.npm}\n  pi: ${tools.pi}`,
        );
      else writePins(repo, base, tools);
      return register(u, flag("no-start"));
    }
    case "start":
    case "stop":
    case "restart":
    case "status":
      return manage(u, action);
    case "doctor": {
      if (extra) throw new Error("doctor takes no positional argument");
      return command(
        join(repo, "scripts/start-server.sh"),
        ["--doctor", ...(flag("json") ? ["--json"] : [])],
        u.dryRun,
        { env: { ...process.env, AGENT_TEAM_BASE_DIR: base } },
      );
    }
    case "logs":
      return showLogs(u, lines, !flag("no-follow"));
    case "health":
      if (!(await health(u, wait || "0"))) process.exitCode = 1;
      return;
    case "deploy":
      return deployCommand(parsed);
    case "deploy-deferred":
      return schedule(parsed);
    case "deploy-gc":
      return deployJob(u, "gc", extra);
    case "deploy-status":
      return deployJob(u, "status", extra);
    case "deploy-cancel":
      return deployJob(u, "cancel", extra);
    case "uninstall":
      return uninstall(u);
    default:
      throw new Error(`unknown command: ${action} (run with --help for usage)`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  // Child commands already own their stderr/status.
  if (!(error instanceof CommandExit)) console.error(`error: ${errorMessage(error)}`);
  process.exitCode = error instanceof CommandExit ? error.status : 1;
});
