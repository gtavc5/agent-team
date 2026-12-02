import { homedir, platform } from "node:os";
import { join } from "node:path";
import { yaatLayout } from "../../service/src/storage/layout.ts";
import type { ConfigOptions } from "./config.ts";
import type { Unit } from "./unit.ts";
import { absolutePath } from "./paths.ts";

type ValueOption =
  | "base-dir"
  | "port"
  | "host"
  | "label"
  | "plist-dir"
  | "unit-dir"
  | "model"
  | "effort"
  | "username"
  | "password"
  | "timeout"
  | "wait"
  | "n";
type Flag =
  | "no-auth"
  | "no-build"
  | "offline"
  | "no-start"
  | "verify"
  | "json"
  | "force"
  | "dry-run"
  | "when-idle"
  | "no-follow";
const valueOptions = new Set<string>([
  "base-dir",
  "port",
  "host",
  "label",
  "plist-dir",
  "unit-dir",
  "model",
  "effort",
  "username",
  "password",
  "timeout",
  "wait",
  "n",
] satisfies ValueOption[]);
const flagOptions = new Set<string>([
  "no-auth",
  "no-build",
  "offline",
  "no-start",
  "verify",
  "json",
  "force",
  "dry-run",
  "when-idle",
  "no-follow",
] satisfies Flag[]);
const labelPattern = /^(?!-)(?!\.$)(?!.*\.\.)[A-Za-z0-9._@-]+$/;
export const uint = (text: string) => /^[0-9]+$/.test(text);
const safeUint = (text: string) => uint(text) && Number.isSafeInteger(Number(text));

export function parseCli(repo: string, args: string[]) {
  const values: Partial<Record<ValueOption, string>> = {};
  const flags = new Set<Flag>();
  let command = "",
    extra = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") return { help: true as const, command };
    const key = arg === "-n" ? "n" : arg.startsWith("--") && arg !== "--n" ? arg.slice(2) : "";
    if (valueOptions.has(key)) {
      if (++i >= args.length) throw new Error(`option ${arg} requires an argument`);
      values[key as ValueOption] = args[i];
    } else if (flagOptions.has(key)) flags.add(key as Flag);
    else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else if (!command) command = arg;
    else if (!extra) extra = arg;
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (!command) return { help: true as const, command };
  const flag = (name: Flag) => flags.has(name);
  const wait = values.wait ?? "",
    timeout = values.timeout ?? "",
    lines = values.n ?? "50";
  if (flag("offline")) {
    if (command !== "deploy") throw new Error("--offline is only supported with deploy");
    if (flag("no-build")) throw new Error("--offline cannot be combined with --no-build");
    if (extra || wait) throw new Error("deploy --offline takes no delay or --wait");
  }
  if (flag("json") && command !== "doctor") throw new Error("--json is only supported with doctor");
  if (
    (flag("when-idle") || timeout) &&
    (command !== "deploy-deferred" || !flag("when-idle") || !timeout)
  )
    throw new Error("--when-idle and --timeout must be used together with deploy-deferred");
  const env = process.env;
  const os =
    env.YAAT_SERVICE_OS ||
    (platform() === "darwin" ? "Darwin" : platform() === "linux" ? "Linux" : platform());
  if (os !== "Darwin" && os !== "Linux")
    throw new Error(`unsupported OS '${os}' (expected Darwin or Linux)`);
  const label =
    values.label ??
    (env.YAAT_SERVICE_LABEL || (os === "Darwin" ? "com.yaat.server" : "agent-team-server"));
  const stripped = label.replace(os === "Darwin" ? /\.plist$/ : /\.service$/, "");
  if (!labelPattern.test(label) || !labelPattern.test(stripped))
    throw new Error(
      `invalid --label '${label}': must match [A-Za-z0-9._@-]+, not start with '-', and not contain '..'`,
    );
  const port = values.port ?? (env.AGENT_TEAM_PORT || "9800");
  if (!uint(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error(`--port must be an integer between 1 and 65535 (got '${port}')`);
  if (wait && !safeUint(wait))
    throw new Error(`--wait must be a non-negative integer (got '${wait}')`);
  if (!uint(lines)) throw new Error(`-n must be a non-negative integer (got '${lines}')`);
  const home = homedir();
  const hostExplicit = values.host !== undefined || Boolean(env.AGENT_TEAM_HOST);
  const noAuth = flag("no-auth");
  const host = values.host ?? (env.AGENT_TEAM_HOST || (noAuth ? "127.0.0.1" : "0.0.0.0"));
  const base = values["base-dir"] ?? (env.AGENT_TEAM_BASE_DIR || join(home, ".yaat"));
  const plistDir =
    values["plist-dir"] ?? (env.YAAT_PLIST_DIR || join(home, "Library/LaunchAgents"));
  const unitDir = values["unit-dir"] ?? (env.YAAT_UNIT_DIR || join(home, ".config/systemd/user"));
  const model = values.model ?? "",
    effort = values.effort ?? "",
    username = values.username ?? "agent",
    password = values.password ?? "";
  for (const [name, value] of Object.entries({
    "base-dir": base,
    host,
    "plist-dir": plistDir,
    "unit-dir": unitDir,
    model,
    effort,
    username,
    password,
    label,
  })) {
    if (/\p{Cc}/u.test(value))
      throw new Error(`--${name} must not contain newlines or control characters`);
  }
  const uid = env.YAAT_UID || String(process.getuid?.());
  if (!uint(uid)) throw new Error("invalid GUI UID");
  const unit: Unit = {
    os,
    repo,
    instance: yaatLayout(absolutePath(base)),
    label: stripped,
    uid,
    host,
    port,
    unitDir: absolutePath(unitDir),
    plistDir: absolutePath(plistDir),
    systemctl: env.YAAT_SYSTEMCTL_BIN || "systemctl",
    launchctl: env.YAAT_LAUNCHCTL_BIN || "launchctl",
    systemdRun: env.YAAT_SYSTEMD_RUN_BIN || "systemd-run",
    dryRun: flag("dry-run"),
  };
  const config: ConfigOptions = {
    noAuth,
    hostExplicit,
    force: flag("force"),
    username,
    password,
    model,
    effort,
  };
  return { help: false as const, unit, config, command, extra, wait, timeout, lines, flag };
}

export type ParsedCli = Extract<ReturnType<typeof parseCli>, { help: false }>;
