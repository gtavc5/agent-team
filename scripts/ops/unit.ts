import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ensurePrivateDir,
  restrictPrivateFile,
  type YaatLayout,
} from "../../service/src/storage/layout.ts";
import { samePathOrId } from "../../service/src/storage/path-identity.ts";
import { absolutePath, pathEntry } from "./paths.ts";
import { emit, isRecord } from "./values.ts";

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
  returnStatus = false,
): number {
  if (dryRun) {
    if (options.stdio !== "ignore")
      console.log(`[dry-run] ${[bin, ...args].map(shellQuote).join(" ")}`);
    return 0;
  }
  const result = spawnSync(bin, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (returnStatus) return result.status ?? 1;
  if (result.status !== 0)
    throw new CommandExit(result.status ?? 1, `${bin} ${args.join(" ")} failed`);
  return 0;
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
  const vars = Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${xmlString(label)}
  <key>ProgramArguments</key><array>${args.map(xmlString).join("")}</array>
  <key>EnvironmentVariables</key><dict>${vars.map(([k, v]) => `<key>${xmlEscape(k)}</key>${xmlString(v)}`).join("")}</dict>
${properties}
</dict>
</plist>
`;
}

export const plistLogs = (out: string, err: string) =>
  `  <key>StandardOutPath</key>${xmlString(out)}\n  <key>StandardErrorPath</key>${xmlString(err)}`;

export const serviceEnv = (u: Unit): Record<string, string> => ({
  AGENT_TEAM_HOST: u.host,
  AGENT_TEAM_PORT: u.port,
  AGENT_TEAM_BASE_DIR: u.instance.root,
  YAAT_SERVICE_LABEL: u.label,
  ...(u.os === "Linux" ? { YAAT_UNIT_DIR: u.unitDir } : { YAAT_PLIST_DIR: u.plistDir }),
});

export function renderLinuxUnit(u: Unit): string {
  return `[Unit]
Description=YAAT Agent Team Server
After=network.target

[Service]
Type=simple
WorkingDirectory=${encodeSpecifiers(u.repo)}
${Object.entries(serviceEnv(u))
  .map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`)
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

const managerTimeout = () => Number(process.env.YAAT_SERVICE_CMD_TIMEOUT_MS) || 30_000;

// Identity is read from direct unit directives, not from comments or stale
// assignments shadowed by a later directive in the same registration file.
function systemdWords(value: string): string[] | undefined {
  const word = /(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|((?:[^\s'"\\]|\\.)+))(?=\s|$)\s*/y;
  const words: string[] = [];
  while (word.lastIndex < value.length) {
    const match = word.exec(value);
    if (!match) return;
    const escapes: Record<string, string> = {
      a: "\x07",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      s: " ",
      '"': '"',
      "'": "'",
      "\\": "\\",
    };
    const text = (match[1] ?? match[2] ?? match[3]).replace(
      /\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[0-7]{3}|.)/g,
      (_, code: string) => {
        if (code.length === 1) return escapes[code] ?? "\0";
        const numeric = /[xuU]/.test(code[0]) ? parseInt(code.slice(1), 16) : parseInt(code, 8);
        return numeric <= 0x10ffff ? String.fromCodePoint(numeric) : "\0";
      },
    );
    if (text.includes("\0")) return;
    words.push(text);
  }
  return words;
}

function literalSystemdValue(value: string | undefined): string | undefined {
  if (value === undefined || value.replaceAll("%%", "").includes("%")) return;
  return value.replaceAll("%%", "%");
}

function linuxRegistration(file: string) {
  const env = new Map<string, string>();
  const starts: string[][] = [];
  const unset: string[] = [];
  let inService = false;
  const text = readFileSync(file, "utf8")
    .replace(/^[\t ]*[#;][^\r\n]*(?:\r?\n|$)/gm, "")
    .replace(/\\\r?\n/g, " ");
  for (const line of text.split(/\r?\n/).map((line) => line.trim())) {
    if (line.startsWith("[")) inService = line === "[Service]";
    if (!inService) continue;
    const match = /^(Environment|ExecStart|UnsetEnvironment)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    const words = systemdWords(value);
    if (!words) return;
    if (key === "ExecStart") {
      if (words.length) starts.push(words);
      else starts.length = 0;
    } else if (key === "UnsetEnvironment") {
      if (words.length) unset.push(...words);
      else unset.length = 0;
    } else if (words.length) {
      for (const word of words) {
        const eq = word.indexOf("=");
        if (eq > 0) env.set(word.slice(0, eq), word.slice(eq + 1));
      }
    } else env.clear();
  }
  for (const entry of unset) {
    const eq = entry.indexOf("=");
    if (eq === -1) env.delete(entry);
    else if (env.get(entry.slice(0, eq)) === entry.slice(eq + 1)) env.delete(entry.slice(0, eq));
  }
  const args = starts.length === 1 && !starts[0]?.includes(";") ? starts[0] : undefined;
  const program = args?.[0]?.replace(/^[-:+!]+/, "");
  const script = args?.[1];
  return {
    launcher: literalSystemdValue(
      program === "/bin/bash" ? (script?.includes("$") ? undefined : script) : program,
    ),
    label: literalSystemdValue(env.get("YAAT_SERVICE_LABEL")),
    baseDir: literalSystemdValue(env.get("AGENT_TEAM_BASE_DIR")),
    port: literalSystemdValue(env.get("AGENT_TEAM_PORT")),
  };
}

function launchdRegistration(file: string) {
  const result = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", file], {
    encoding: "utf8",
    timeout: managerTimeout(),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) return;
  const plist: unknown = JSON.parse(result.stdout);
  if (!isRecord(plist) || !isRecord(plist.EnvironmentVariables)) return;
  const args: unknown[] = Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments : [];
  const program = plist.Program ?? args[0];
  return {
    launcher: program === "/bin/bash" ? args[1] : program,
    label: plist.Label,
    baseDir: plist.EnvironmentVariables.AGENT_TEAM_BASE_DIR,
    port: plist.EnvironmentVariables.AGENT_TEAM_PORT,
  };
}

export function assertRegisteredTarget(u: Unit): void {
  const isMac = u.os === "Darwin";
  const file = isMac ? plistPath(u) : unitPath(u);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat)
    throw new Error(
      `Service registration not found at ${file} (run 'scripts/yaat-service.sh install' first)`,
    );
  if (!stat.isFile()) throw new Error(`Expected a regular service file at ${file}`);
  const registration = isMac ? launchdRegistration(file) : linuxRegistration(file);
  if (
    !registration ||
    registration.label !== u.label ||
    registration.port !== u.port ||
    typeof registration.launcher !== "string" ||
    !samePathOrId(join(u.repo, "scripts/start-server.sh"), registration.launcher) ||
    typeof registration.baseDir !== "string" ||
    !samePathOrId(u.instance.root, registration.baseDir)
  )
    throw new Error(`Service registration at ${file} does not match this checkout and instance`);
}

async function waitLaunchdUnloaded(u: Unit): Promise<void> {
  const timeout = managerTimeout();
  for (const until = Date.now() + Math.min(15_000, timeout); Date.now() < until;) {
    if (!succeeds(u.launchctl, ["print", target(u)], { timeout })) return;
    await sleep(150);
  }
  if (succeeds(u.launchctl, ["print", target(u)], { timeout }))
    throw new Error(`Timed out waiting for ${target(u)} to unload`);
}

async function bootstrapLaunchd(
  u: Unit,
  plist: string,
  env: NodeJS.ProcessEnv = process.env,
  pause: (ms: number) => Promise<void> | void = sleep,
): Promise<void> {
  const timeout = managerTimeout();
  for (let attempt = 0, delay = 150; ; attempt++, delay = Math.min(delay * 2, 1000)) {
    const res = spawnSync(u.launchctl, ["bootstrap", gui(u), plist], {
      env,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error) throw res.error;
    if (res.status === 0) return;
    const retry =
      (res.status === 5 || res.status === 37) &&
      /Operation already in progress|Bootstrap failed: 5/i.test(res.stderr || "");
    if (!retry || attempt >= 10)
      throw new Error((res.stderr || `launchctl bootstrap failed (${String(res.status)})`).trim());
    await pause(delay);
  }
}

export async function restartService(
  u: Unit,
  env: NodeJS.ProcessEnv = process.env,
  pause: (ms: number) => Promise<void> | void = sleep,
  quiet = false,
): Promise<void> {
  const timeout = managerTimeout();
  const opts: SpawnSyncOptions = quiet ? { env, timeout, stdio: "ignore" } : { env, timeout };
  if (u.os === "Linux") {
    command(u.systemctl, ["--user", "restart", serviceName(u)], false, opts);
    return;
  }
  const name = target(u);
  if (succeeds(u.launchctl, ["print", name], { env, timeout })) {
    command(u.launchctl, ["kickstart", "-k", name], false, opts);
    return;
  }
  const plist = plistPath(u);
  if (!existsSync(plist))
    throw new Error(
      `service plist not found at ${plist} (run 'scripts/yaat-service.sh install' first)`,
    );
  await bootstrapLaunchd(u, plist, env, pause);
}

async function unloadLaunchd(
  u: Unit,
  quiet = false,
  options: SpawnSyncOptions = {},
  strict = false,
): Promise<boolean> {
  const name = target(u);
  const timeout = managerTimeout();
  const cmdOpts: SpawnSyncOptions = {
    timeout,
    ...options,
    ...(quiet || (!u.dryRun && !strict) ? { stdio: "ignore" } : {}),
  };
  if (u.dryRun) {
    command(u.launchctl, ["bootout", name], true, cmdOpts);
    return true;
  }
  if (!succeeds(u.launchctl, ["print", name], { timeout, ...options })) return false;
  for (let attempt = 0, delay = 150; ; attempt++, delay = Math.min(delay * 2, 1000)) {
    const status = command(u.launchctl, ["bootout", name], false, cmdOpts, true);
    if (status === 0 || !succeeds(u.launchctl, ["print", name], { timeout, ...options })) break;
    if (attempt >= 4) {
      if (strict) throw new CommandExit(status, `${u.launchctl} bootout ${name} failed`);
      break;
    }
    await sleep(delay);
  }
  await waitLaunchdUnloaded(u);
  return true;
}

function renderRegistration(u: Unit): string {
  return u.os === "Darwin"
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
}

export async function installRegistration(u: Unit, noStart: boolean, quiet = false): Promise<void> {
  const isMac = u.os === "Darwin";
  const dir = isMac ? u.plistDir : u.unitDir;
  const file = isMac ? plistPath(u) : unitPath(u);
  const content = renderRegistration(u);
  if (u.dryRun) {
    if (!quiet) console.log(`[dry-run] mkdir -p ${shellQuote(dir)} && write ${file}`);
  } else {
    if (isMac) {
      ensurePrivateDir(u.instance.logsDir, u.instance.root);
      for (const log of logs(u)) ensureLog(log, u.instance.root);
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, content);
    if (isMac && process.platform === "darwin")
      command("/usr/bin/plutil", ["-lint", file], false, {
        stdio: ["ignore", "ignore", "inherit"],
      });
    if (!quiet) console.log(`Wrote ${file}`);
  }
  if (noStart) return;
  const opts: SpawnSyncOptions = quiet ? { stdio: "ignore" } : {};
  if (isMac) {
    await unloadLaunchd(u, quiet);
    if (u.dryRun) command(u.launchctl, ["bootstrap", gui(u), file], true, opts);
    else await bootstrapLaunchd(u, file);
  } else {
    const defaultDir = absolutePath(join(homedir(), ".config/systemd/user"));
    command(u.systemctl, ["--user", "daemon-reload"], u.dryRun, {
      ...opts,
      timeout: managerTimeout(),
    });
    command(
      u.systemctl,
      ["--user", "enable", "--now", u.unitDir === defaultDir ? serviceName(u) : file],
      u.dryRun,
      opts,
    );
  }
}

function queryService(u: Unit, options: SpawnSyncOptions = {}) {
  const isLinux = u.os === "Linux";
  const res = spawnSync(
    isLinux ? u.systemctl : u.launchctl,
    isLinux
      ? ["--user", "show", "-p", "ActiveState", "-p", "MainPID", serviceName(u)]
      : ["print", target(u)],
    { timeout: managerTimeout(), ...options, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (res.error) throw res.error;
  const out = String(res.stdout ?? "");
  const field = (key: string) =>
    out.match(new RegExp(isLinux ? `^${key}=(.*)$` : `^\\t${key} = (.*)$`, "m"))?.[1]?.trim();
  const loaded = res.status === 0;
  const pid = loaded ? Number(field(isLinux ? "MainPID" : "pid")) || undefined : undefined;
  const running =
    loaded &&
    (isLinux
      ? !out.trim() || field("ActiveState") === "active"
      : Boolean(pid) || field("state") === "running" || !out.trim());
  const spawnType = loaded && !isLinux ? field("spawn type") : undefined;
  return { status: res.status ?? 3, loaded, running, pid, spawnType };
}

export const servicePid = (u: Unit, env?: NodeJS.ProcessEnv): number | undefined =>
  queryService(u, { env }).pid;

function showStatus(u: Unit, json: boolean, options: SpawnSyncOptions): void {
  const isLinux = u.os === "Linux";
  if (u.dryRun) {
    const cmd = isLinux
      ? [u.systemctl, "--user", "status", serviceName(u)]
      : [u.launchctl, "print", target(u)];
    const payload = { ok: true, command: "status", dryRun: true, label: u.label };
    return emit(json, payload, `[dry-run] ${cmd.map(shellQuote).join(" ")}`);
  }
  const s = queryService(u, options);
  const state = s.running
    ? `running (pid ${s.pid ?? "?"})`
    : s.loaded
      ? "loaded (stopped)"
      : "not loaded";
  const payload = {
    ok: s.running,
    command: "status",
    label: u.label,
    ...s,
    port: u.port,
    baseDir: u.instance.root,
  };
  emit(json, payload, [
    `Service ${u.label}: ${state}`,
    `  Port: ${u.port}  Base: ${u.instance.root}`,
    s.spawnType && `  Spawn type: ${s.spawnType}`,
  ]);
  if (!s.loaded) throw new CommandExit(s.status, "");
}

export async function manage(
  u: Unit,
  action: "start" | "stop" | "restart" | "status",
  options: SpawnSyncOptions = {},
  json = false,
): Promise<void> {
  if (action === "status") return showStatus(u, json, options);
  const run = (bin: string, args: string[]) =>
    command(bin, args, u.dryRun, json ? { ...options, stdio: "ignore" } : options);
  if (action === "restart" && !u.dryRun) await restartService(u, options.env, sleep, json);
  else if (u.os === "Linux") run(u.systemctl, ["--user", action, serviceName(u)]);
  else if (action === "stop") {
    if (!(await unloadLaunchd(u, json, options, true)) && !json)
      console.log(`Service ${target(u)} is not loaded.`);
  } else if (u.dryRun && action === "start") {
    if (!json) console.log(`[dry-run] ${u.launchctl} kickstart/bootstrap ${target(u)}`);
  } else if (u.dryRun || succeeds(u.launchctl, ["print", target(u)], { env: options.env }))
    run(u.launchctl, ["kickstart", ...(action === "restart" ? ["-k"] : []), target(u)]);
  else await restartService(u, options.env, sleep, json);
  if (json) emit(true, { ok: true, command: action, label: u.label, dryRun: u.dryRun }, "");
}

export function uninstall(u: Unit, json = false): void {
  const isMac = u.os === "Darwin";
  const silent: SpawnSyncOptions = u.dryRun && !json ? {} : { stdio: "ignore" };
  command(
    isMac ? u.launchctl : u.systemctl,
    isMac ? ["bootout", target(u)] : ["--user", "disable", "--now", serviceName(u)],
    u.dryRun,
    silent,
    true,
  );
  const file = isMac ? plistPath(u) : unitPath(u);
  if (u.dryRun) command("rm", ["-f", file], true, json ? { stdio: "ignore" } : {});
  else rmSync(file, { force: true });
  if (!isMac) command(u.systemctl, ["--user", "daemon-reload"], u.dryRun, silent, true);
  emit(
    json,
    { ok: true, command: "uninstall", label: u.label, dryRun: u.dryRun, baseDir: u.instance.root },
    `Service ${u.label} removed. Data under ${u.instance.root} was preserved.`,
  );
}

export function showLogs(u: Unit, lines: string, follow: boolean): void {
  if (u.os === "Linux") {
    const args = ["--user", "-u", serviceName(u), "-n", lines, follow ? "-f" : "--no-pager"];
    return void command("journalctl", args, u.dryRun);
  }
  const files = logs(u).filter((file) => existsSync(file));
  if (!files.length) throw new Error(`no log files found at ${logs(u).join(" or ")}`);
  command("tail", ["-n", lines, ...(follow ? ["-f"] : []), ...files], u.dryRun);
}
