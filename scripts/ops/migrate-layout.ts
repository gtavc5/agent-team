// Offline only: plan all filesystem moves before opening any database for apply.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { UsagePricingConfig } from "../../service/src/config/pricing.ts";
import type { YaatLayout } from "../../service/src/storage/layout.ts";
import { emit, errorCode, errorMessage, isRecord } from "./values.ts";

type PathStat = fs.Stats | undefined;
type ExecStdio = ("ignore" | "pipe" | number)[];
type Pricing = {
  schedules: Map<string, UsagePricingConfig["schedules"][number]>;
  receipts: UsagePricingConfig["receipts"];
};
type PricingRows = Pick<UsagePricingConfig, "schedules"> &
  Partial<Pick<UsagePricingConfig, "receipts">>;
interface DispatchRow {
  body: string;
  session: SQLInputValue;
  id: SQLInputValue;
  newBody: string;
  hash: string;
}

const toolRepo = fileURLToPath(new URL("../../", import.meta.url));
const windows = process.platform === "win32";
// Load the checkout's existing validation dependencies only after argument
// validation, so help and malformed invocations still work before npm ci.
let TOML: typeof import("@iarna/toml");
let yaatLayout: typeof import("../../service/src/storage/layout.ts").yaatLayout;
let resolveInstanceDir: typeof import("../../service/src/storage/layout.ts").resolveInstanceDir;
let modelFamily: typeof import("../../service/src/usage/pricing.ts").modelFamily;
let usagePricingSchema: typeof import("../../service/src/config/pricing.ts").usagePricingSchema;
function loadCheckout() {
  const require = createRequire(new URL("../../service/package.json", import.meta.url));
  try {
    TOML = require("@iarna/toml") as typeof TOML;
    ({ yaatLayout, resolveInstanceDir } =
      require("./src/storage/layout.ts") as typeof import("../../service/src/storage/layout.ts"));
    ({ modelFamily } =
      require("./src/usage/pricing.ts") as typeof import("../../service/src/usage/pricing.ts"));
    const pricing =
      require("./src/config/pricing.ts") as typeof import("../../service/src/config/pricing.ts");
    usagePricingSchema = pricing.usagePricingSchema;
  } catch (error) {
    if (errorCode(error) !== "MODULE_NOT_FOUND") throw error;
    fail(`Run npm ci with Node.js 26+ in ${toolRepo}, then retry migration from that checkout.`);
  }
}
function fail(message: string): never {
  throw new Error(message);
}
const stat = (path: string) => fs.lstatSync(path, { throwIfNoEntry: false });
const children = (path: string) =>
  fs
    .readdirSync(path)
    .sort()
    .map((name) => join(path, name));
const conflict = (...paths: string[]) => fail(`Conflicting paths: ${paths.join(" and ")}`);
const read = (path: string) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(path));
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const same = (a: string, b: string) => relative(a, b) === "";
const owned = (entry: fs.Stats) => windows || entry.uid === process.getuid?.();
const identity = (a: PathStat, b: fs.Stats) => a && a.dev === b.dev && a.ino === b.ino;

function kind(path: string, type: "isDirectory" | "isFile" | "isSymbolicLink" | "isSocket") {
  const entry = stat(path);
  if (entry && !entry[type]()) fail(`Unexpected file type: ${path}`);
  return entry;
}
const dir = (path: string) => kind(path, "isDirectory");
const file = (path: string) => kind(path, "isFile");
function real(path: string): string {
  if (stat(path)) return fs.realpathSync.native(path);
  return join(real(dirname(path)), relative(dirname(path), path));
}
function directoryChain(path: string) {
  if (path !== dirname(path)) directoryChain(dirname(path));
  return dir(path);
}
function ancestor(path: string): string {
  return dir(path) ? path : ancestor(dirname(path));
}
function privateEntry(path: string, entry: fs.Stats) {
  if (!owned(entry)) fail(`Cannot secure foreign-owned path: ${path}`);
  if (entry.isFile() && entry.nlink !== 1) fail(`Refusing a hard-linked private file: ${path}`);
}

function readJson(text: string, path: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text, (_key, item: unknown) => {
      if (
        typeof item === "number" &&
        (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item)))
      )
        fail(`Unsupported JSON number in ${path}`);
      return item;
    });
  } catch (error) {
    if (error instanceof SyntaxError) fail(`Invalid JSON in ${path}`);
    throw error;
  }
  const keys: Set<string>[] = [];
  // JSON.parse validates syntax but keeps only the last occurrence of a key.
  for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")[\t\r\n ]*:|"(?:[^"\\]|\\.)*"|[{}]/gs)) {
    if (match[0] === "{") keys.push(new Set());
    else if (match[0] === "}") keys.pop();
    else if (match[1]) {
      const key: unknown = JSON.parse(match[1]);
      const current = keys.at(-1);
      if (typeof key !== "string" || !current) fail(`Invalid JSON in ${path}`);
      if (current.has(key)) fail(`Duplicate JSON keys in ${path}`);
      current.add(key);
    }
  }
  return value;
}
const table = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && Object.getPrototypeOf(value) === Object.prototype;
const property = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;
function parseToml(text: string, path: string): Record<string, unknown> {
  try {
    return TOML.parse(text);
  } catch (error) {
    const line =
      isRecord(error) && typeof error.line === "number" && Number.isInteger(error.line)
        ? ` at line ${error.line + 1}`
        : "";
    fail(`Invalid TOML in ${path}${line}`);
  }
}
function prices(data: unknown, path: string): Pricing {
  const result = usagePricingSchema.safeParse(data);
  if (!result.success)
    fail(
      `Invalid usage pricing in ${path}; use the fields and quoted ISO dates in config.example.toml`,
    );
  const schedules: Pricing["schedules"] = new Map();
  for (const row of result.data.schedules) {
    const family = modelFamily(row.model?.trim() ?? "").toLowerCase();
    const key = JSON.stringify([row.channel, family, row.effective]);
    if (schedules.has(key)) fail(`Duplicate schedules key in ${path}: ${key}`);
    schedules.set(key, row);
  }
  return { schedules, receipts: result.data.receipts };
}

function pricingToml(pricing: PricingRows) {
  // @iarna/toml emits `1e-7.0` for a finite rate such as 1e-7. Render only
  // schema-validated numeric fields ourselves; let TOML quote every string.
  const tables = [];
  for (const [group, rows] of Object.entries(pricing)) {
    for (const row of rows) {
      let text = `[[usage.pricing.${group}]]\n`;
      for (const [key, value] of Object.entries(row))
        text +=
          typeof value === "number" ? `${key} = ${value}\n` : TOML.stringify({ [key]: value });
      tables.push(text);
    }
  }
  return tables.join("\n");
}
type ConfigAddition =
  | { name: "runtime"; values: Record<string, string> }
  | { name: "usage.pricing"; values: PricingRows };
function mergeToml(text: string, expected: Record<string, unknown>, addition: ConfigAddition) {
  const { name, values } = addition;
  const snippet = name === "runtime" ? TOML.stringify({ runtime: values }) : pricingToml(values);
  const candidates = [`${text}\n\n${snippet}`];
  if (name === "runtime") {
    const runtimeLines = TOML.stringify(values);
    // A candidate may occur inside a multiline string. Only accept an edit
    // that reparses to the original configuration plus exactly the new keys.
    for (const match of text.matchAll(
      /^[ \t]*\[[ \t]*(?:runtime|"runtime"|'runtime')[ \t]*\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gm,
    )) {
      const at = match.index + match[0].length;
      candidates.push(`${text.slice(0, at)}\n${runtimeLines}${text.slice(at)}`);
    }
  }
  for (const candidate of candidates) {
    if (!candidate.isWellFormed()) continue;
    let actual;
    try {
      actual = TOML.parse(candidate);
    } catch {
      continue;
    }
    if (isDeepStrictEqual(actual, expected)) return candidate;
  }
  fail(
    `Cannot safely merge ${name} in config.toml; use an explicit table and supported TOML values`,
  );
}
function migrateConfig(
  text: string,
  pins: Record<string, string> | undefined,
  legacy: Pricing | undefined,
  details: string[],
) {
  const parsed = parseToml(text, "config.toml");
  const runtime = parsed.runtime ?? {},
    usage = parsed.usage ?? {};
  if (!table(runtime) || !table(usage)) fail("runtime and usage must be TOML tables");
  const newPins: Record<string, string> = {};
  for (const [key, value] of Object.entries(pins ?? {})) {
    if (!Object.hasOwn(runtime, key)) newPins[key] = value;
    else if (runtime[key] !== value)
      fail(`Conflicting config.toml runtime.${key} and .yaat-runtime-paths`);
  }
  const keys = Object.keys(newPins).sort();
  if (keys.length) {
    parsed.runtime = { ...runtime, ...newPins };
    text = mergeToml(text, parsed, { name: "runtime", values: newPins });
    details.push(`add ${keys.map((key) => `runtime.${key}`).join(", ")}`);
  }
  const hasPricing = Object.hasOwn(usage, "pricing");
  if (hasPricing && !legacy) return text;
  const existing = hasPricing ? prices(usage.pricing, "config.toml") : undefined;
  if (existing && isDeepStrictEqual(existing, legacy)) return text;
  const example = join(toolRepo, "config.example.toml");
  const defaults = prices(
    property(parseToml(read(example), example).usage, "pricing") ?? {},
    example,
  );
  if (!defaults.schedules.size) fail(`Missing default usage pricing schedules: ${example}`);
  const merged = {
    schedules: new Map([...defaults.schedules, ...(legacy?.schedules ?? [])]),
    receipts: [...defaults.receipts, ...(legacy?.receipts ?? [])],
  };
  if (existing) {
    if (!isDeepStrictEqual(existing, merged))
      fail("Conflicting config.toml usage.pricing and usage-pricing.json");
    return text;
  }
  details.push(
    `seed usage.pricing (${merged.schedules.size} schedules, ${merged.receipts.length} receipts) from ${example}`,
  );
  const pricing: PricingRows = { schedules: [...merged.schedules.values()] };
  if (merged.receipts.length) pricing.receipts = merged.receipts;
  parsed.usage = { ...usage, pricing };
  return mergeToml(text, parsed, { name: "usage.pricing", values: pricing });
}

function osCommand(command: string, args: string[], stdio?: ExecStdio, failure?: string) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio,
    });
  } catch {
    fail(failure ?? `Cannot verify offline layout using ${command}`);
  }
}
async function locks(repo: string, paths: string[]): Promise<() => void> {
  if (windows) {
    // Windows has no staged-deploy flock. The OS removes the pipe even on a crash.
    const key = createHash("sha256").update(repo.toLowerCase()).digest("hex");
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen({ path: `\\\\.\\pipe\\yaat-layout-${key}`, exclusive: true }, done);
    }).catch(() => fail(`Layout migration already in progress, or cannot lock ${repo}`));
    return () => {
      server.close();
    };
  }
  const fds: number[] = [];
  const close = () => fds.forEach((fd) => fs.closeSync(fd));
  const flock = stat("/usr/bin/flock") ? "/usr/bin/flock" : "/bin/flock";
  const linux = process.platform === "linux";
  const perlFlock = 'open(my $fd, "<&=3") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit 1';
  const command = linux ? flock : "/usr/bin/perl";
  const args = linux ? ["-n", "3"] : ["-MFcntl=:flock", "-e", perlFlock];
  try {
    for (const path of [repo, ...paths]) {
      const entry = path === repo ? dir(path) : file(path);
      if (!entry) continue;
      if (path !== repo) privateEntry(path, entry);
      const fd = fs.openSync(
        path,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      fds.push(fd);
      if (!identity(entry, fs.fstatSync(fd))) fail(`Lock changed during preflight: ${path}`);
      // A child locks the same open file description retained by this process.
      osCommand(
        command,
        args,
        ["ignore", "ignore", "pipe", fd],
        `Layout migration or deployment already in progress, or cannot verify lock: ${path}`,
      );
    }
  } catch (error) {
    close();
    throw error;
  }
  return close;
}
const scriptNames = /(?:^|[/\\])(?:start-server\.sh|deploy-deferred\.sh|deploy-controller\.mjs)$/;
const serverArg =
  /^(?:server\.js|ccpa-proxy\.js)$|(?:^|[/\\])dist[/\\](?:server|ccpa-proxy)\.js$|(?:^|[/\\])(?:\.agent-team|\.yaat)[/\\]releases[/\\][^/\\]+[/\\](?:server|ccpa-proxy)\.js$/;
const typedService = /(?:^|[/\\])yaat-service\.ts$/;
const deployActions = new Set([
  "__worker",
  "__launchd-worker",
  "deploy",
  "deploy-deferred",
  "rollback",
]);
// The flattened process listings cannot distinguish all quoted options. Treat
// any deploy action after this entry as potentially live on Darwin/Windows.
const typedDeployLine = new RegExp(
  String.raw`(?:^|[ /\\"])yaat-service\.ts"?[ \t]+(?:.*[ \t])?(?:${[...deployActions].join("|")})(?=$|[ \t"])`,
);
const flatArg =
  /(?:^|[ /\\"])(?:server\.js|ccpa-proxy\.js|start-server\.sh|deploy-deferred\.sh|deploy-controller\.mjs)(?=$|[ \t"])/;
function refuseRunning(roots: string[], repo: string, movingReleases: boolean) {
  function live(pid: string | number): never {
    fail(`YAAT process ${pid} may be using this layout; stop the service and deploy jobs first`);
  }
  if (process.platform === "darwin") {
    // ps flattens argv and does not reliably expose cwd/env. Do not guess a target.
    const lines = osCommand("/bin/ps", ["-Aww", "-o", "pid=,command="]).trim().split("\n");
    for (const line of lines) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) fail("Cannot verify macOS process list");
      if (flatArg.test(match[2]) || typedDeployLine.test(match[2])) live(match[1]);
    }
    return;
  }
  if (windows) {
    const powerShell = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    );
    const output = osCommand(powerShell, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine)",
    ]);
    const list: unknown = JSON.parse(output);
    if (!Array.isArray(list) || !list.length) fail("Cannot verify Windows process list");
    for (const item of list as unknown[]) {
      if (!isRecord(item)) fail("Cannot verify Windows process list");
      const { Name, CommandLine, ProcessId } = item;
      if (
        typeof ProcessId !== "number" ||
        typeof Name !== "string" ||
        (CommandLine !== null && typeof CommandLine !== "string")
      )
        fail("Cannot verify Windows process list");
      if (
        (CommandLine && (flatArg.test(CommandLine) || typedDeployLine.test(CommandLine))) ||
        (!CommandLine && /^(node|bash|sh|wsl|cmd)\.exe$/i.test(Name))
      )
        live(ProcessId);
    }
    return;
  }
  const gone = (error: unknown, pid: string) =>
    (errorCode(error) === "ENOENT" || errorCode(error) === "ESRCH") && !stat(join("/proc", pid));
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const proc = join("/proc", pid);
    let argv, cwd, env;
    try {
      argv = fs.readFileSync(join(proc, "cmdline"), "utf8").split("\0").filter(Boolean);
    } catch (error) {
      if (gone(error, pid)) continue;
      fail(`Cannot verify process ${pid}: ${String(errorCode(error))}`);
    }
    const typedDeploy = argv.find(
      (arg, i) =>
        typedService.test(arg) && argv.slice(i + 1).some((option) => deployActions.has(option)),
    );
    const entries = argv.filter(
      (arg) => arg === typedDeploy || serverArg.test(arg) || scriptNames.test(arg),
    );
    if (!entries.length || argv.includes("--doctor")) continue;
    try {
      cwd = fs.realpathSync(join(proc, "cwd"));
      env = fs.readFileSync(join(proc, "environ"), "utf8").split("\0");
    } catch (error) {
      if (gone(error, pid)) continue;
      live(pid);
    }
    const get = (key: string) =>
      env.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);
    let value = get("AGENT_TEAM_BASE_DIR");
    if (entries.some((arg) => arg.endsWith("ccpa-proxy.js"))) {
      for (const [i, arg] of argv.entries()) {
        if (arg === "--base-dir") value = argv[i + 1];
        if (arg.startsWith("--base-dir=")) value = arg.slice(11);
      }
    }
    const bases = value ? [resolve(cwd, value)] : [cwd, join(cwd, ".yaat")];
    const launcher = entries.some((arg) => arg.endsWith("start-server.sh"));
    if (launcher && !value) {
      const home = get("HOME");
      if (!home) live(pid);
      bases.push(resolve(cwd, home, ".yaat"));
    }
    const installed = get("AGENT_TEAM_INSTALLED_REPO");
    const paths = entries.map((arg) => real(resolve(cwd, arg)));
    const fromRepo =
      same(cwd, repo) ||
      (installed && same(real(resolve(cwd, installed)), repo)) ||
      paths.some((path) => within(repo, path));
    const release = paths.some((path) => within(join(repo, ".agent-team/releases"), path));
    const deploy =
      typedDeploy !== undefined ||
      entries.some((arg) => /deploy-(?:controller\.mjs|deferred\.sh)$/.test(arg));
    if (
      bases.some((path) => roots.some((root) => same(real(path), root))) ||
      (fromRepo &&
        (deploy || (launcher && (!value || movingReleases)) || (release && movingReleases)))
    )
      live(pid);
  }
}
async function staleSocket(path: string) {
  const entry = kind(path, "isSocket");
  if (!entry) return;
  if (
    windows ||
    !owned(entry) ||
    Buffer.byteLength(path) > (process.platform === "linux" ? 107 : 103)
  )
    fail(`Cannot verify deployment socket: ${path}`);
  await new Promise<void>((done, reject) => {
    const cannot = (detail: string) =>
      reject(new Error(`Cannot verify deployment socket ${path}: ${detail}`));
    const client = createConnection(path);
    client.setTimeout(500, () => {
      client.destroy();
      cannot("timed out");
    });
    client.once("connect", () => {
      client.destroy();
      reject(new Error(`Live deployment socket: ${path}; stop the service first`));
    });
    client.once("error", (error) =>
      errorCode(error) === "ECONNREFUSED" ? done() : cannot(errorMessage(error)),
    );
  });
  if (!identity(stat(path), entry)) fail(`Deployment socket changed during preflight: ${path}`);
  return entry;
}

const artifactRoutes = [
  [".agent-team/projects", "projectsDir", "directory"],
  [".agent-team/usage-pending", "usagePendingDir", "directory"],
  [".agent-team/lifecycle-overflow", "lifecyclePendingDir", "directory"],
  ["uploads", "uploadsDir", "directory"],
  ["pi-agent-home", "piHomeDir", "directory"],
  ["pi-sessions", "piSessionsDir", "directory"],
  [".agent-team/logs", "workspaceLogsDir", "directory"],
  [".agent-team/debug", "debugDir", "directory"],
  ["avatars", "avatars", "directory"],
  [".agent-team/cache/workspaces", "workspaceCacheDir", "directory"],
  ["push-vapid.json", "vapidFile"],
  ["push-subscriptions.json", "subscriptionsFile"],
  [".agent-team/ccpa-proxy-metrics.jsonl", "proxyMetricsFile"],
  [".agent-team/ccpa-proxy-metrics.jsonl.1", "proxyMetricsRotatedFile"],
  [".agent-team/cache/settings.json", "commandsFile"],
  [".agent-team/cache/index.json", "workspaceIndexFile"],
  [".agent-team/usage.sqlite", "usageFile", "database"],
  [".agent-team/lifecycle.sqlite", "lifecycleFile", "database"],
  ["telemetry.db", "telemetryFile", "database"],
  [".agent-team/cache/history.db", "historyFile", "database"],
  [".agent-team/cache/history-index.db", "historyIndexFile", "database"],
] as const satisfies readonly (readonly [
  string,
  keyof YaatLayout | "avatars",
  ("database" | "directory")?,
])[];
const sidecars = (path: string) =>
  ["-wal", "-shm", "-journal"].map((suffix) => path + suffix).filter(file);
function database<T>(path: string, readOnly: boolean, use: (db: DatabaseSync) => T): T {
  const url = pathToFileURL(path);
  url.searchParams.set("mode", readOnly ? "ro" : "rw");
  const db = new DatabaseSync(url, { readOnly });
  try {
    return use(db);
  } finally {
    db.close();
  }
}
function checkpoint(path: string) {
  database(path, false, (db) => {
    if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0)
      fail(`SQLite checkpoint is busy: ${path}`);
    const integrity = db.prepare("PRAGMA quick_check").all();
    if (integrity.length !== 1 || integrity[0].quick_check !== "ok")
      fail(`SQLite integrity check failed: ${path}`);
  });
  if (sidecars(path).length) fail(`SQLite left sidecars after checkpoint: ${path}`);
}
function writeAtomic(path: string, content: string) {
  const temp = join(dirname(path), `.migrate-layout-${randomUUID()}`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, path);
  } finally {
    if (stat(temp)) fs.unlinkSync(temp);
  }
}

class Migration {
  readonly moves = new Map<string, string>();
  readonly modes = new Map<string, number>();
  readonly checkpoints = new Set<string>();
  readonly sockets: string[] = [];
  readonly pointers: [string, string][] = [];
  readonly writes = new Map<string, { content: string; notes: string[] }>();
  readonly consume: string[] = [];
  readonly prune: string[] = [];
  readonly leftovers: string[] = [];
  readonly sessions = new Map<string, fs.Stats>();
  readonly base: string;
  readonly repo: string;
  readonly layout: YaatLayout;
  readonly control: YaatLayout;
  readonly foreground: boolean;
  readonly roots: string[];
  readonly sessionRoots: Map<string, string>;
  readonly oldRelease: string;
  readonly lockPaths: [string, string];

  constructor(base: string, repo: string, baseArg: string, repoArg: string) {
    this.base = base;
    this.repo = repo;
    this.layout = yaatLayout(base);
    this.control = yaatLayout(resolveInstanceDir(undefined, repo));
    this.foreground = same(base, this.control.root);
    this.roots = this.foreground ? [base, repo] : [base];
    // Metadata can contain the supplied root's spelling (e.g. /var vs /private/var).
    // Only translate these verified roots; never resolve an external session's symlinks.
    this.sessionRoots = new Map([
      [base, base],
      [baseArg, base],
    ]);
    if (this.foreground) {
      for (const checkout of [repo, repoArg, dirname(baseArg)]) {
        this.sessionRoots.set(checkout, repo);
        this.sessionRoots.set(resolveInstanceDir(undefined, checkout), base);
      }
    }
    this.oldRelease = join(repo, ".agent-team/releases");
    this.lockPaths = [join(repo, ".agent-team/deploy.lock"), this.control.deployLockFile];
  }

  mode(path: string, entry: fs.Stats, mode: number) {
    privateEntry(path, entry);
    if (!windows && (entry.mode & 0o7777) !== mode) this.modes.set(path, mode);
  }
  parents(path: string) {
    directoryChain(path);
    for (; within(this.base, path) || same(path, this.control.root); path = dirname(path)) {
      const entry = dir(path);
      if (entry) this.mode(path, entry, 0o700);
    }
  }
  secure(dest: string, src: string, executable: boolean) {
    const entry = stat(src);
    if (!entry) fail(`Missing source: ${src}`);
    if (entry.isSymbolicLink()) return; // Managed Pi homes can link to host resources.
    if (entry.isDirectory()) {
      this.mode(dest, entry, 0o700);
      for (const child of children(src))
        this.secure(join(dest, relative(src, child)), child, executable);
    } else if (entry.isFile()) {
      this.mode(dest, entry, executable && entry.mode & 0o111 ? 0o700 : 0o600);
    } else fail(`Unexpected file type in private data: ${src}`);
  }
  source(dest: string) {
    return this.moves.get(dest) ?? dest;
  }
  move(src: string, dest: string, inspect = file, secure = true) {
    directoryChain(dirname(src));
    directoryChain(dirname(dest));
    const entry = inspect(src),
      current = inspect(dest);
    if (entry) {
      if (current || this.moves.has(dest) || within(src, dest)) conflict(src, this.source(dest));
      if (entry.dev !== dir(ancestor(dirname(dest)))?.dev)
        fail(`Cannot move across filesystems: ${src} -> ${dest}`);
      this.moves.set(dest, src);
    }
    if (entry || current) {
      this.parents(dirname(dest));
      if (secure) this.secure(dest, entry ? src : dest, dest === this.layout.piHomeDir);
    }
  }
  config() {
    const target = this.layout.configFile;
    const original = this.foreground ? join(this.repo, "config.toml") : target;
    const existing = file(target),
      old = file(original);
    const oneFile = (name: string): string | undefined => {
      const paths = this.roots.map((root) => join(root, name)).filter(file);
      if (paths.length > 1) conflict(...paths);
      if (paths[0]) {
        const entry = file(paths[0]);
        if (!entry) fail(`Missing source: ${paths[0]}`);
        privateEntry(paths[0], entry);
      }
      return paths[0];
    };
    const pinsPath = oneFile(".yaat-runtime-paths"),
      pricePath = oneFile("usage-pricing.json");
    if (!(old || existing || pinsPath || pricePath)) return;
    let pins: Record<string, string> | undefined;
    if (pinsPath) {
      const values = read(pinsPath).split("\n");
      const pathOK = (path: string) =>
        (isAbsolute(path) || path.startsWith("/")) &&
        !/[:\x00-\x1f\x7f]/.test(windows ? path.replace(/^[A-Za-z]:/, "") : path);
      if (values.length !== 4 || values.pop() || !values.every(pathOK))
        fail(`Invalid runtime pins: ${pinsPath}`);
      pins = Object.fromEntries(["node", "npm", "pi"].map((key, i) => [key, values[i]]));
    }
    const legacy = pricePath ? prices(readJson(read(pricePath), pricePath), pricePath) : undefined;
    if (old) privateEntry(original, old);
    const current = existing ? read(target) : undefined;
    const notes: string[] = [];
    const output = migrateConfig(old ? read(original) : (current ?? ""), pins, legacy, notes);
    if (old && original !== target) {
      if (existing && current !== output) conflict(original, target);
      this.consume.push(original);
      notes.unshift(`carry forward ${original}`);
    }
    if (output !== current) this.writes.set(target, { content: output, notes });
    if (existing) this.mode(target, existing, 0o600);
    if (pinsPath) this.consume.push(pinsPath);
    if (pricePath) this.consume.push(pricePath);
    this.parents(dirname(target));
  }
  releases() {
    this.checkTransactions();
    const release = dir(this.oldRelease);
    if (!release) return;
    const { releasesDir } = this.control;
    const jobs = join(this.oldRelease, "jobs");
    const jobsEntry = dir(jobs);
    if (jobsEntry) {
      this.mode(join(releasesDir, "jobs"), jobsEntry, 0o700);
      for (const job of children(jobs)) {
        const name = relative(jobs, job);
        if (/^[a-zA-Z0-9-]{1,80}$/.test(name) && stat(job)?.isDirectory())
          this.move(
            join(job, "controller.log"),
            join(this.layout.logsDir, "deploy", `${name}.log`),
          );
      }
    }
    this.move(this.oldRelease, releasesDir, dir, false);
    this.mode(releasesDir, release, 0o700);
    for (const name of ["current", "previous"]) {
      const pointer = join(this.oldRelease, name);
      if (!kind(pointer, "isSymbolicLink")) continue;
      const generation = fs.readlinkSync(pointer);
      if (!/^gen-[a-zA-Z0-9-]+$/.test(generation) || !dir(join(this.oldRelease, generation)))
        fail(`Invalid release pointer: ${pointer}`);
      const archive = join(this.oldRelease, `pre-layout-${name}`);
      if (stat(archive)) conflict(pointer, archive);
      this.pointers.push([pointer, archive]);
    }
  }
  checkTransactions() {
    for (const journal of [
      join(this.oldRelease, "transaction.json"),
      this.control.releaseTransactionFile,
    ]) {
      directoryChain(dirname(journal));
      if (stat(journal)) fail(`Unfinished deployment transaction: ${journal}`);
    }
  }
  sessionPath(path: unknown, origin: string): unknown {
    if (typeof path !== "string" || !isAbsolute(path)) return path;
    const { piSessionsDir } = this.layout;
    const normalized = windows ? path.replaceAll("/", "\\").toLowerCase() : path;
    for (const [spelling, root] of this.sessionRoots) {
      const old = join(spelling, "pi-sessions");
      const prefix = (windows ? old.toLowerCase() : old) + sep;
      if (normalized.startsWith(prefix) && normalized.split(sep).includes(".."))
        fail(`Cannot verify migrated Pi session for ${origin}`);
      if (!within(old, path)) continue;
      const rel = relative(old, path);
      const dest = join(piSessionsDir, rel);
      const source = this.source(piSessionsDir);
      const filePath = join(source, rel);
      const entry = stat(filePath);
      if (
        !entry?.isFile() ||
        !same(real(filePath), filePath) ||
        (source !== piSessionsDir && source !== join(root, "pi-sessions"))
      )
        fail(`Cannot verify migrated Pi session for ${origin}: ${dest}`);
      this.sessions.set(dest, entry);
      return dest;
    }
    return path;
  }
  redirect(record: unknown, key: string, path: string) {
    if (!isRecord(record)) return false;
    const old = record[key];
    const next = this.sessionPath(old, path);
    if (old === next) return false;
    record[key] = next;
    return true;
  }
  workspaces() {
    const target = this.layout.workspaceCacheDir;
    const source = this.source(target);
    if (!dir(source)) return;
    for (const path of children(source).filter((p) => p.endsWith(".json"))) {
      file(path);
      const data = readJson(read(path), path);
      const agents = table(data) && (Object.hasOwn(data, "agents") ? data.agents : []);
      if (!Array.isArray(agents)) fail(`Invalid workspace metadata: ${path}`);
      let changed = false;
      for (const agent of agents as unknown[]) {
        const session = property(agent, "session");
        for (const record of [session, property(session, "persistedSessionAnchor")]) {
          if (table(record) && this.redirect(record, "sessionFile", path)) changed = true;
        }
      }
      if (changed)
        this.writes.set(join(target, relative(source, path)), {
          content: `${JSON.stringify(data)}\n`,
          notes: ["update managed Pi session paths"],
        });
    }
  }
  dispatchRows(path: string): DispatchRow[] {
    if (!file(path)) return [];
    return database(path, true, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get())
        return [];
      const pending = db.prepare(
        "SELECT session, id, body FROM messages WHERE status = 'dispatching'",
      );
      const rows: DispatchRow[] = [];
      for (const row of pending.iterate()) {
        if (typeof row.body !== "string") fail(`Invalid history message body: ${path}`);
        const data = readJson(row.body, path);
        if (!this.redirect(property(property(data, "dispatchAttempt"), "piSession"), "file", path))
          continue;
        const newBody = JSON.stringify(data);
        rows.push({
          body: row.body,
          session: row.session,
          id: row.id,
          newBody,
          hash: createHash("sha1").update(newBody).digest("base64"),
        });
      }
      return rows;
    });
  }
  updateDispatch(path: string, rows: DispatchRow[]) {
    if (!rows.length) return;
    database(path, false, (db) => {
      db.exec("BEGIN IMMEDIATE");
      const update = db.prepare(
        "UPDATE messages SET body = ?, hash = ? WHERE session = ? AND id = ? AND status = 'dispatching' AND body = ?",
      );
      for (const { newBody, hash, session, id, body } of rows) {
        if (update.run(newBody, hash, session, id, body).changes !== 1)
          fail(`Dispatch record changed during migration: ${path}`);
      }
      db.exec("COMMIT");
    });
  }
  cleanup() {
    const removed = new Set([...this.moves.values(), ...this.consume, ...this.sockets]);
    for (const db of this.checkpoints) for (const path of sidecars(db)) removed.add(path);
    const paths = this.roots.flatMap((root) =>
      ["deploy-control", ".agent-team/cache", ".agent-team"].map((name) => join(root, name)),
    );
    const owned = new Set(paths);
    if (!this.foreground) paths.push(join(this.repo, ".agent-team"));
    for (const path of paths) {
      if (!dir(path)) continue;
      const remaining = children(path).filter((p) => !removed.has(p));
      if (!remaining.length) {
        this.prune.push(path);
        removed.add(path);
      } else if (owned.has(path)) this.leftovers.push(...remaining.filter((p) => !owned.has(p)));
    }
  }
  plan() {
    if (!this.foreground && stat(join(this.repo, ".yaat-runtime-paths")))
      fail(
        `Move legacy checkout pins ${join(this.repo, ".yaat-runtime-paths")} aside or migrate the old foreground layout with --base-dir ${this.control.root}`,
      );
    this.parents(this.layout.runDir);
    const { deploySocketFile, logsDir } = this.layout;
    kind(deploySocketFile, "isSocket");
    this.releases();
    this.move(...this.lockPaths);
    for (const root of this.roots) {
      for (const name of [".agent-team", ".agent-team/cache", "deploy-control"])
        directoryChain(join(root, name));
      const socket = join(root, "deploy-control/control.sock");
      if (kind(socket, "isSocket")) {
        if (stat(deploySocketFile)) fail("Both legacy and current deployment socket paths exist");
        this.sockets.push(socket);
      }
      for (const [from, to, type] of artifactRoutes) {
        const source = join(root, from);
        const target = to === "avatars" ? join(this.base, to) : this.layout[to];
        if (!same(source, target)) this.move(source, target, type === "directory" ? dir : file);
        if (type !== "database") continue;
        for (const db of [source, target]) {
          const companions = sidecars(db);
          if (companions.length && (!file(db) || (db === target && this.moves.has(target))))
            fail(`Orphan or conflicting SQLite sidecars: ${db}`);
          for (const sidecar of companions) {
            const entry = file(sidecar);
            if (!entry || !owned(entry) || entry.nlink !== 1)
              fail(`Untrusted SQLite sidecar: ${sidecar}`);
          }
        }
        if (file(source)) this.checkpoints.add(source);
      }
      for (const name of ["server.out.log", "server.err.log"]) {
        const target = join(logsDir, name);
        if (root !== this.base) this.move(join(root, "logs", name), target);
        else if (directoryChain(dirname(target)) && file(target)) {
          this.parents(dirname(target));
          this.secure(target, target, false);
        }
      }
    }
    this.config();
    this.workspaces();
    this.cleanup();
  }
  *inventory() {
    for (const path of this.checkpoints) yield `checkpoint ${path}`;
    for (const [src, dest] of this.pointers)
      yield `archive inactive release pointer ${src} -> ${dest}`;
    for (const [dest, src] of this.moves) yield `move ${src} -> ${dest}`;
    for (const [path, { notes }] of this.writes)
      yield `write ${path}${notes.length ? `: ${notes.join("; ")}` : ""}`;
    const history = this.layout.historyFile;
    if (
      (this.moves.has(history) || this.moves.has(this.layout.piSessionsDir) || this.writes.size) &&
      file(this.source(history))
    )
      yield `verify and update any pending Pi dispatch paths in ${history} once offline`;
    for (const path of this.consume) yield `remove after merging ${path}`;
    for (const path of this.sockets)
      yield `remove old socket once offline ${path} (new service binds ${this.layout.deploySocketFile})`;
    for (const path of this.prune) yield `remove empty legacy directory ${path}`;
    for (const path of this.leftovers)
      yield `blocked by unknown legacy entry ${path}; move it outside the legacy directory and retry`;
    for (const [path, mode] of this.modes)
      yield `chmod ${mode.toString(8).padStart(4, "0")} ${path}`;
  }
  async apply(quiet = false) {
    const movingReleases = this.moves.has(this.control.releasesDir);
    refuseRunning(this.roots, this.repo, movingReleases);
    await staleSocket(this.layout.deploySocketFile);
    const sockets: [string, PathStat][] = [];
    for (const path of this.sockets) sockets.push([path, await staleSocket(path)]);
    this.checkTransactions();
    const historySource = this.source(this.layout.historyFile);
    const dispatch = this.dispatchRows(historySource);
    if (!windows) refuseRunning(this.roots, this.repo, movingReleases);
    // Publish the references first. An interrupted run still has the legacy
    // session directory, so startup refuses until the next run moves it.
    // Do not change the history body until all source databases pass integrity checks.
    for (const path of this.checkpoints) checkpoint(path);
    this.updateDispatch(historySource, dispatch);
    if (dispatch.length && this.checkpoints.has(historySource)) checkpoint(historySource);
    for (const [path, mode] of this.modes)
      if (mode === 0o700 && stat(path)?.isDirectory()) fs.chmodSync(path, mode);
    const rename = (src: string, dest: string) => {
      if (stat(dest)) conflict(src, dest);
      fs.renameSync(src, dest);
    };
    for (const [src, dest] of this.pointers) rename(src, dest);
    for (const [dest, src] of this.moves) {
      fs.mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      rename(src, dest);
    }
    for (const [path, entry] of this.sessions) {
      if (!identity(file(path), entry) || !same(real(path), path))
        fail(`Migrated Pi session did not arrive at ${path}`);
    }
    for (const [path, { content }] of this.writes) {
      fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeAtomic(path, content);
    }
    for (const path of this.consume) fs.unlinkSync(path);
    for (const [path, entry] of sockets) {
      if (!entry) continue;
      if (!identity(await staleSocket(path), entry))
        fail(`Deployment socket changed during migration: ${path}`);
      fs.unlinkSync(path);
    }
    for (const path of this.prune) {
      try {
        fs.rmdirSync(path);
      } catch (error) {
        if (errorCode(error) !== "ENOTEMPTY") throw error;
        if (!quiet) console.log(`leave nonempty legacy directory untouched: ${path}`);
      }
    }
    for (const [path, mode] of this.modes) fs.chmodSync(path, mode);
  }
}

async function main(args: string[]) {
  if (+process.versions.node.split(".")[0] < 26) fail("Node.js 26+ is required");
  if (!["linux", "darwin", "win32"].includes(process.platform))
    fail(`Unsupported platform: ${process.platform}`);
  const {
    values: { help, check, apply, json, "base-dir": baseDir, "repo-dir": repoDir },
  } = parseArgs({
    args,
    options: {
      help: { type: "boolean", short: "h" },
      check: { type: "boolean" },
      apply: { type: "boolean" },
      json: { type: "boolean" },
      "base-dir": { type: "string" },
      "repo-dir": { type: "string" },
    },
  });
  const usage =
    "Usage: node scripts/ops/migrate-layout.mjs --check|--apply [--base-dir DIR] [--repo-dir DIR] [--json]";
  if (help) {
    console.log(
      `${usage}\nStop the service manager, foreground processes and deploy jobs before applying.\nDefaults: AGENT_TEAM_BASE_DIR or ~/.yaat; this script's checkout for --repo-dir.`,
    );
    return;
  }
  if (Boolean(check) === Boolean(apply) || baseDir === "" || repoDir === "") fail(usage);
  loadCheckout();
  const repoArg = resolve(repoDir ?? toolRepo);
  const repo = real(repoArg);
  if (!dir(repo)) fail(`Missing installed checkout: ${repo}`);
  const baseArg = resolve(baseDir ?? (process.env.AGENT_TEAM_BASE_DIR || join(homedir(), ".yaat")));
  dir(baseArg);
  const base = real(baseArg);
  if (
    [repo, real(homedir()), parse(base).root].some((path) => same(path, base)) ||
    within(join(repo, ".agent-team"), base) ||
    within(join(repo, ".yaat/releases"), base) ||
    stat(join(base, ".git"))
  )
    fail(
      `Choose a dedicated instance directory, e.g. --base-dir ${join(repo, ".yaat")} --repo-dir ${repo}`,
    );
  if (!windows) process.umask(0o077);
  directoryChain(join(repo, ".agent-team"));
  directoryChain(join(repo, ".yaat"));
  const plan = new Migration(base, repo, baseArg, repoArg);
  const release = apply ? await locks(repo, plan.lockPaths) : undefined;
  try {
    plan.plan();
    const changes = [...plan.inventory()];
    if (!json) console.log(changes.join("\n") || "No layout changes needed.");
    if (plan.leftovers.length)
      fail(`Move unknown legacy entry ${plan.leftovers[0]} aside before applying the migration`);
    let notice: string | undefined;
    if (
      !plan.foreground &&
      ["config.toml", ".agent-team/cache", ".agent-team/projects", "pi-sessions"].some((name) =>
        stat(join(repo, name)),
      )
    ) {
      notice = `Legacy foreground data under ${repo} is not included; use --base-dir ${plan.control.root} to migrate it.`;
      if (!json) console.log(notice);
    }
    if (apply) await plan.apply(Boolean(json));
    if (json) {
      emit(
        true,
        {
          ok: true,
          command: "migrate-layout",
          applied: Boolean(apply),
          changes,
          ...(notice ? { notice } : {}),
        },
        "",
      );
    }
  } finally {
    release?.();
  }
}

export async function runMigration(args = process.argv.slice(2)): Promise<void> {
  const json = args.includes("--json");
  try {
    await main(args);
  } catch (error) {
    const msg = errorMessage(error);
    if (json) emit(true, { ok: false, command: "migrate-layout", error: msg }, "", "stdout");
    else console.error(`migrate-layout: ${msg}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await runMigration();
