import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, openSync, closeSync, rmSync, writeFileSync } from "node:fs";
import {
  ensurePrivateDir,
  restrictPrivateFile,
  type YaatLayout,
} from "../../service/src/storage/layout.ts";
import { absolutePath, pathEntry } from "./paths.ts";

export type Platform = "Linux" | "Darwin";
export interface Unit {
  os: Platform;
  repo: string;
  instance: YaatLayout;
  label: string;
  uid: string;
  port: string;
  host: string;
  unitDir: string;
  plistDir: string;
  systemctl: string;
  systemdRun: string;
  launchctl: string;
  dryRun: boolean;
}

export const jsonQuote = (s: string) => JSON.stringify(s);
export const shellQuote = (s: string) =>
  !s ? "''" : /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
export const xmlEscape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!,
  );
const xmlString = (s: string) => `<string>${xmlEscape(s)}</string>`;
const encodeSpecifiers = (s: string) => s.replaceAll("%", "%%");
const systemdQuote = (s: string) => jsonQuote(encodeSpecifiers(s));
export const gui = (u: Unit) => `gui/${u.uid}`;
export const target = (u: Unit) => `${gui(u)}/${u.label}`;
export const serviceName = (u: Unit) => `${u.label}.service`;
export const plistPath = (u: Unit) => join(u.plistDir, `${u.label}.plist`);
const unitPath = (u: Unit) => join(u.unitDir, serviceName(u));
const logs = (u: Unit) =>
  ["server.out.log", "server.err.log"].map((name) => join(u.instance.logsDir, name));

export function command(
  bin: string,
  args: string[],
  dryRun = false,
  options: SpawnSyncOptions = {},
): void {
  if (dryRun) {
    console.log(`[dry-run] ${[bin, ...args].map(shellQuote).join(" ")}`);
    return;
  }
  const result = spawnSync(bin, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new CommandExit(result.status ?? 1, `${bin} ${args.join(" ")} failed`);
}
export class CommandExit extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export const succeeds = (bin: string, args: string[], options: SpawnSyncOptions = {}) =>
  spawnSync(bin, args, { stdio: "ignore", ...options }).status === 0;

export function renderPlist(
  label: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  properties: string,
): string {
  const variables = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${xmlString(label)}
  <key>ProgramArguments</key><array>${args.map(xmlString).join("")}</array>
  <key>EnvironmentVariables</key><dict>${variables.map(([k, v]) => `<key>${xmlEscape(k)}</key>${xmlString(v)}`).join("")}</dict>
${properties}
</dict>
</plist>
`;
}

export const plistLogs = (
  out: string,
  err: string,
) => `  <key>StandardOutPath</key>${xmlString(out)}
  <key>StandardErrorPath</key>${xmlString(err)}`;

function serviceEnv(u: Unit): Record<string, string> {
  return {
    AGENT_TEAM_HOST: u.host,
    AGENT_TEAM_PORT: u.port,
    AGENT_TEAM_BASE_DIR: u.instance.root,
    YAAT_SERVICE_LABEL: u.label,
    ...(u.os === "Linux" ? { YAAT_UNIT_DIR: u.unitDir } : { YAAT_PLIST_DIR: u.plistDir }),
  };
}

export function renderLinuxUnit(u: Unit): string {
  return `[Unit]
Description=YAAT Agent Team Server
After=network.target

[Service]
Type=simple
WorkingDirectory=${encodeSpecifiers(u.repo)}
${Object.entries(serviceEnv(u))
  .map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`)
  .join("\n")}
ExecStart=${systemdQuote(join(u.repo, "scripts/start-server.sh"))}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function ensureLog(file: string, root = join(file, ".."), exclusive = false): void {
  const stat = pathEntry(file);
  if (stat && !stat.isFile()) throw new Error(`expected a regular file at ${file}`);
  restrictPrivateFile(file, root);
  closeSync(openSync(file, exclusive ? "ax" : "a", 0o600));
  restrictPrivateFile(file, root);
}

export function register(u: Unit, noStart: boolean): void {
  const isMac = u.os === "Darwin";
  const dir = isMac ? u.plistDir : u.unitDir;
  const file = isMac ? plistPath(u) : unitPath(u);
  const content = isMac
    ? renderPlist(
        u.label,
        ["/bin/bash", join(u.repo, "scripts/start-server.sh")],
        serviceEnv(u),
        // Without Interactive, launchd clamps the server and every spawned agent/test
        // child to Utility QoS (E-cores + throttled I/O), which children cannot lift.
        `  <key>WorkingDirectory</key>${xmlString(u.repo)}
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
${plistLogs(...(logs(u) as [string, string]))}`,
      )
    : renderLinuxUnit(u);
  if (u.dryRun)
    console.log(`[dry-run] mkdir -p ${shellQuote(dir)} && write ${file}\n${content.trimEnd()}`);
  else {
    if (isMac) {
      ensurePrivateDir(u.instance.logsDir, u.instance.root);
      for (const log of logs(u)) ensureLog(log, u.instance.root);
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, content);
    // A Linux host can generate Darwin units in offline tooling/tests.
    if (isMac && process.platform === "darwin")
      command("/usr/bin/plutil", ["-lint", file], false, {
        stdio: ["ignore", "ignore", "inherit"],
      });
    console.log(`Wrote ${file}`);
  }
  if (noStart) return;
  if (isMac) {
    bestEffort(u, u.launchctl, ["bootout", target(u)]);
    command(u.launchctl, ["bootstrap", gui(u), file], u.dryRun);
  } else {
    const defaultDir = absolutePath(join(homedir(), ".config/systemd/user"));
    command(u.systemctl, ["--user", "daemon-reload"], u.dryRun);
    command(
      u.systemctl,
      ["--user", "enable", "--now", u.unitDir === defaultDir ? serviceName(u) : file],
      u.dryRun,
    );
  }
}

function bestEffort(u: Unit, bin: string, args: string[]): void {
  if (u.dryRun) console.log(`[dry-run] ${[bin, ...args].map(shellQuote).join(" ")} || true`);
  else succeeds(bin, args);
}

export function manage(
  u: Unit,
  action: "start" | "stop" | "restart" | "status",
  options: SpawnSyncOptions = {},
): void {
  const run = (bin: string, args: string[]) => command(bin, args, u.dryRun, options);
  if (u.os === "Linux") return run(u.systemctl, ["--user", action, serviceName(u)]);
  const name = target(u);
  if (action === "status") return run(u.launchctl, ["print", name]);
  if (action === "stop") {
    if (u.dryRun || succeeds(u.launchctl, ["print", name], { env: options.env }))
      return run(u.launchctl, ["bootout", name]);
    console.log(`Service ${name} is not loaded.`);
    return;
  }
  if (u.dryRun && action === "start") {
    console.log(`[dry-run] ${u.launchctl} kickstart/bootstrap ${name}`);
    return;
  }
  if (u.dryRun || succeeds(u.launchctl, ["print", name], { env: options.env }))
    return run(u.launchctl, ["kickstart", ...(action === "restart" ? ["-k"] : []), name]);
  if (!existsSync(plistPath(u)))
    throw new Error(
      `service plist not found at ${plistPath(u)} (run 'scripts/yaat-service.sh install' first)`,
    );
  run(u.launchctl, ["bootstrap", gui(u), plistPath(u)]);
}

export function uninstall(u: Unit): void {
  const isMac = u.os === "Darwin";
  if (isMac) bestEffort(u, u.launchctl, ["bootout", target(u)]);
  else bestEffort(u, u.systemctl, ["--user", "disable", "--now", serviceName(u)]);
  const file = isMac ? plistPath(u) : unitPath(u);
  if (u.dryRun) command("rm", ["-f", file], true);
  else rmSync(file, { force: true });
  if (!isMac) bestEffort(u, u.systemctl, ["--user", "daemon-reload"]);
  console.log(`Service ${u.label} removed. Data under ${u.instance.root} was preserved.`);
}

export function showLogs(u: Unit, lines: string, follow: boolean): void {
  if (u.os === "Linux")
    return command(
      "journalctl",
      ["--user", "-u", serviceName(u), "-n", lines, follow ? "-f" : "--no-pager"],
      u.dryRun,
    );
  const files = logs(u).filter((file) => existsSync(file));
  if (!files.length) throw new Error(`no log files found at ${logs(u).join(" or ")}`);
  command("tail", ["-n", lines, ...(follow ? ["-f"] : []), ...files], u.dryRun);
}
