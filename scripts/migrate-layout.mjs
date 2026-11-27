#!/usr/bin/env node
// Offline only: plan all filesystem moves before opening any database for apply.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const toolRepo = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
let TOML, yaatLayout, resolveInstanceDir, usagePricingSchema, modelFamily;
function loadCheckout() {
  const require = createRequire(new URL("../service/package.json", import.meta.url));
  try {
    TOML = require("@iarna/toml");
    ({ yaatLayout, resolveInstanceDir } = require("./src/storage/layout.ts"));
    ({ usagePricingSchema } = require("./src/config/pricing.ts"));
    ({ modelFamily } = require("./src/usage/pricing.ts"));
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    fail(`Run npm ci with Node.js 26+ in ${toolRepo}, then retry migration from that checkout.`);
  }
}
const fail = (message) => {
  throw new Error(message);
};
const stat = (path) => fs.lstatSync(path, { throwIfNoEntry: false });
const children = (path) =>
  fs
    .readdirSync(path)
    .sort()
    .map((name) => join(path, name));
const read = (path) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(path));
const within = (root, path) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const same = (a, b) => relative(a, b) === "";
const owned = (entry) => windows || entry.uid === process.getuid();
const identity = (a, b) => a && a.dev === b.dev && a.ino === b.ino;

function kind(path, type) {
  const entry = stat(path);
  if (entry && !entry[type]()) fail(`Unexpected file type: ${path}`);
  return entry;
}
const dir = (path) => kind(path, "isDirectory");
const file = (path) => kind(path, "isFile");
function real(path) {
  if (stat(path)) return fs.realpathSync.native(path);
  return join(real(dirname(path)), relative(dirname(path), path));
}
function directoryChain(path) {
  if (path !== dirname(path)) directoryChain(dirname(path));
  return dir(path);
}
function ancestor(path) {
  return dir(path) ? path : ancestor(dirname(path));
}
function privateEntry(path, entry) {
  if (!owned(entry)) fail(`Cannot secure foreign-owned path: ${path}`);
  if (entry.isFile() && entry.nlink !== 1) fail(`Refusing a hard-linked private file: ${path}`);
}

function readJson(text, path) {
  let value;
  try {
    value = JSON.parse(text, (_key, item) => {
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
  const keys = [];
  // JSON.parse validates syntax but keeps only the last occurrence of a key.
  for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")[\t\r\n ]*:|"(?:[^"\\]|\\.)*"|[{}]/gs)) {
    if (match[0] === "{") keys.push(new Set());
    else if (match[0] === "}") keys.pop();
    else if (match[1]) {
      const key = JSON.parse(match[1]);
      if (keys.at(-1).has(key)) fail(`Duplicate JSON keys in ${path}`);
      keys.at(-1).add(key);
    }
  }
  return value;
}
const table = (value) => value != null && Object.getPrototypeOf(value) === Object.prototype;
function parseToml(text, path) {
  try {
    return TOML.parse(text);
  } catch (error) {
    fail(
      "Invalid TOML in " +
        path +
        (Number.isInteger(error.line) ? " at line " + (error.line + 1) : ""),
    );
  }
}
function prices(data, path) {
  const result = usagePricingSchema.safeParse(data);
  if (!result.success)
    fail(
      "Invalid usage pricing in " +
        path +
        "; use the fields and quoted ISO dates in config.example.toml",
    );
  const schedules = new Map();
  for (const row of result.data.schedules) {
    const family = modelFamily(row.model?.trim() ?? "").toLowerCase();
    const key = JSON.stringify([row.channel, family, row.effective]);
    if (schedules.has(key)) fail("Duplicate schedules key in " + path + ": " + key);
    schedules.set(key, row);
  }
  return { schedules, receipts: result.data.receipts };
}

function addTable(text, name, expected, newSettings) {
  // @iarna/toml emits `1e-7.0` for a finite rate such as 1e-7. Render only
  // schema-validated numeric fields ourselves; let TOML quote every string.
  const snippet =
    name !== "usage.pricing"
      ? TOML.stringify(newSettings)
      : Object.entries(newSettings.usage.pricing)
          .flatMap(([group, rows]) =>
            rows.map(
              (row) =>
                `[[usage.pricing.${group}]]\n` +
                Object.entries(row)
                  .map(([key, value]) =>
                    typeof value === "number"
                      ? `${key} = ${value}\n`
                      : TOML.stringify({ [key]: value }),
                  )
                  .join(""),
            ),
          )
          .join("\n");
  const candidates = [`${text}\n\n${snippet}`];
  if (name === "runtime") {
    const lines = TOML.stringify(newSettings.runtime);
    // A candidate may occur inside a multiline string. Only accept an edit
    // that reparses to the original configuration plus exactly the new keys.
    for (const match of text.matchAll(
      /^[ \t]*\[[ \t]*(?:runtime|"runtime"|'runtime')[ \t]*\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/gm,
    )) {
      const at = match.index + match[0].length;
      candidates.push(text.slice(0, at) + "\n" + lines + text.slice(at));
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
function migrateConfig(text, pins, legacy, details) {
  const parsed = parseToml(text, "config.toml");
  const runtime = parsed.runtime ?? {},
    usage = parsed.usage ?? {};
  if (!table(runtime) || !table(usage)) fail("runtime and usage must be TOML tables");
  const newPins = {};
  for (const [key, value] of Object.entries(pins ?? {})) {
    if (!Object.hasOwn(runtime, key)) newPins[key] = value;
    else if (runtime[key] !== value)
      fail("Conflicting config.toml runtime." + key + " and .yaat-runtime-paths");
  }
  if (Object.keys(newPins).length) {
    parsed.runtime = { ...runtime, ...newPins };
    text = addTable(text, "runtime", parsed, { runtime: newPins });
    details.push(
      "add " +
        Object.keys(newPins)
          .sort()
          .map((k) => "runtime." + k)
          .join(", "),
    );
  }
  if (Object.hasOwn(usage, "pricing") && !legacy) return text;
  const existing = Object.hasOwn(usage, "pricing")
    ? prices(usage.pricing, "config.toml")
    : undefined;
  if (existing && isDeepStrictEqual(existing, legacy)) return text;
  const example = join(toolRepo, "config.example.toml");
  const defaults = prices(parseToml(read(example), example).usage?.pricing ?? {}, example);
  if (!defaults.schedules.size) fail("Missing default usage pricing schedules: " + example);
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
    "seed usage.pricing (" +
      merged.schedules.size +
      " schedules, " +
      merged.receipts.length +
      " receipts) from " +
      example,
  );
  const pricing = { schedules: [...merged.schedules.values()] };
  if (merged.receipts.length) pricing.receipts = merged.receipts;
  parsed.usage = { ...usage, pricing };
  return addTable(text, "usage.pricing", parsed, { usage: { pricing } });
}

function osCommand(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      ...options,
    });
  } catch {
    fail(`Cannot verify offline layout using ${command}`);
  }
}
async function locks(repo, paths) {
  if (windows) {
    // Windows has no staged-deploy flock. The OS removes the pipe even on a crash.
    const key = createHash("sha256").update(repo.toLowerCase()).digest("hex");
    const server = createServer((socket) => socket.destroy());
    await new Promise((done, reject) => {
      server.once("error", reject);
      server.listen({ path: `\\\\.\\pipe\\yaat-layout-${key}`, exclusive: true }, done);
    }).catch(() => fail(`Layout migration already in progress, or cannot lock ${repo}`));
    return () => server.close();
  }
  const fds = [];
  const close = () => fds.forEach((fd) => fs.closeSync(fd));
  const flock = stat("/usr/bin/flock") ? "/usr/bin/flock" : "/bin/flock";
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
      try {
        // A child locks the same open file description retained by this process.
        if (process.platform === "linux")
          osCommand(flock, ["-n", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
        else
          osCommand(
            "/usr/bin/perl",
            [
              "-MFcntl=:flock",
              "-e",
              'open(my $fd, "<&=3") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit 1',
            ],
            { stdio: ["ignore", "ignore", "pipe", fd] },
          );
      } catch {
        fail(`Layout migration or deployment already in progress, or cannot verify lock: ${path}`);
      }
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
const flatArg =
  /(?:^|[ /\\"])(?:server\.js|ccpa-proxy\.js|start-server\.sh|deploy-deferred\.sh|deploy-controller\.mjs)(?=$|[ \t"])/;
function refuseRunning(roots, repo, movingReleases) {
  const live = (pid) =>
    fail(`YAAT process ${pid} may be using this layout; stop the service and deploy jobs first`);
  if (process.platform === "darwin") {
    // ps flattens argv and does not reliably expose cwd/env. Do not guess a target.
    const lines = osCommand("/bin/ps", ["-Aww", "-o", "pid=,command="]).trim().split("\n");
    for (const line of lines) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) fail("Cannot verify macOS process list");
      if (flatArg.test(match[2])) live(match[1]);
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
    const list = JSON.parse(output);
    if (!Array.isArray(list) || !list.length) fail("Cannot verify Windows process list");
    for (const { Name, CommandLine, ProcessId } of list) {
      if (
        (CommandLine && flatArg.test(CommandLine)) ||
        (!CommandLine && /^(node|bash|sh|wsl|cmd)\.exe$/i.test(Name))
      )
        live(ProcessId);
    }
    return;
  }
  const gone = (error, pid) =>
    ["ENOENT", "ESRCH"].includes(error.code) && !stat(join("/proc", pid));
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const proc = join("/proc", pid);
    let argv, cwd, env;
    try {
      argv = fs.readFileSync(join(proc, "cmdline"), "utf8").split("\0").filter(Boolean);
    } catch (error) {
      if (gone(error, pid)) continue;
      fail(`Cannot verify process ${pid}: ${error.code}`);
    }
    const entries = argv.filter((arg) => serverArg.test(arg) || scriptNames.test(arg));
    if (!entries.length || argv.includes("--doctor")) continue;
    try {
      cwd = fs.realpathSync(join(proc, "cwd"));
      env = fs.readFileSync(join(proc, "environ"), "utf8").split("\0");
    } catch (error) {
      if (gone(error, pid)) continue;
      live(pid);
    }
    const get = (key) => env.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);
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
      if (!get("HOME")) live(pid);
      bases.push(resolve(cwd, get("HOME"), ".yaat"));
    }
    const installed = get("AGENT_TEAM_INSTALLED_REPO");
    const paths = entries.map((arg) => real(resolve(cwd, arg)));
    const fromRepo =
      same(cwd, repo) ||
      (installed && same(real(resolve(cwd, installed)), repo)) ||
      paths.some((path) => within(repo, path));
    const release = paths.some((path) => within(join(repo, ".agent-team/releases"), path));
    const deploy = entries.some((arg) => /deploy-(?:controller\.mjs|deferred\.sh)$/.test(arg));
    if (
      bases.some((path) => roots.some((root) => same(real(path), root))) ||
      (fromRepo &&
        (deploy || (launcher && (!value || movingReleases)) || (release && movingReleases)))
    )
      live(pid);
  }
}
async function staleSocket(path) {
  const entry = kind(path, "isSocket");
  if (!entry) return;
  if (
    windows ||
    !owned(entry) ||
    Buffer.byteLength(path) > (process.platform === "linux" ? 107 : 103)
  )
    fail(`Cannot verify deployment socket: ${path}`);
  await new Promise((done, reject) => {
    const cannot = (detail) =>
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
    client.once("error", (error) => (error.code === "ECONNREFUSED" ? done() : cannot(error.code)));
  });
  if (!identity(stat(path), entry)) fail(`Deployment socket changed during preflight: ${path}`);
  return entry;
}

const databases = {
  ".agent-team/usage.sqlite": "usageFile",
  ".agent-team/lifecycle.sqlite": "lifecycleFile",
  "telemetry.db": "telemetryFile",
  ".agent-team/cache/history.db": "historyFile",
  ".agent-team/cache/history-index.db": "historyIndexFile",
};
const directories = {
  ".agent-team/projects": "projectsDir",
  ".agent-team/usage-pending": "usagePendingDir",
  ".agent-team/lifecycle-overflow": "lifecyclePendingDir",
  uploads: "uploadsDir",
  "pi-agent-home": "piHomeDir",
  "pi-sessions": "piSessionsDir",
  ".agent-team/logs": "workspaceLogsDir",
  ".agent-team/debug": "debugDir",
  avatars: "avatars",
  ".agent-team/cache/workspaces": "workspaceCacheDir",
};
const files = {
  "push-vapid.json": "vapidFile",
  "push-subscriptions.json": "subscriptionsFile",
  ".agent-team/ccpa-proxy-metrics.jsonl": "proxyMetricsFile",
  ".agent-team/ccpa-proxy-metrics.jsonl.1": "proxyMetricsRotatedFile",
  ".agent-team/cache/settings.json": "commandsFile",
  ".agent-team/cache/index.json": "workspaceIndexFile",
};
const sidecars = (path) => ["-wal", "-shm", "-journal"].map((suffix) => path + suffix).filter(file);
function database(path, readOnly, use) {
  const url = pathToFileURL(path);
  url.searchParams.set("mode", readOnly ? "ro" : "rw");
  const db = new DatabaseSync(url, { readOnly });
  try {
    return use(db);
  } finally {
    db.close();
  }
}
function checkpoint(path) {
  database(path, false, (db) => {
    if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy !== 0)
      fail(`SQLite checkpoint is busy: ${path}`);
    const integrity = db.prepare("PRAGMA quick_check").all();
    if (integrity.length !== 1 || integrity[0].quick_check !== "ok")
      fail(`SQLite integrity check failed: ${path}`);
  });
  if (sidecars(path).length) fail(`SQLite left sidecars after checkpoint: ${path}`);
}
function writeAtomic(path, content) {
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
  moves = new Map();
  modes = new Map();
  checkpoints = new Set();
  sockets = [];
  pointers = [];
  writes = new Map();
  consume = [];
  prune = [];
  leftovers = [];
  sessions = new Map();
  configDetails = [];

  constructor(base, repo) {
    this.base = base;
    this.repo = repo;
    this.layout = yaatLayout(base);
    const control = yaatLayout(resolveInstanceDir(undefined, repo));
    this.control = control.root;
    this.foreground = same(base, this.control);
    this.roots = this.foreground ? [base, repo] : [base];
    this.oldRelease = join(repo, ".agent-team/releases");
    this.release = control.releasesDir;
    this.releaseJournal = control.releaseTransactionFile;
    this.lockPaths = [join(repo, ".agent-team/deploy.lock"), control.deployLockFile];
    this.currentSocket = this.layout.deploySocketFile;
    this.sessionTarget = this.layout.piSessionsDir;
  }

  mode(path, entry, mode) {
    privateEntry(path, entry);
    if (!windows && (entry.mode & 0o7777) !== mode) this.modes.set(path, mode);
  }
  parents(path) {
    directoryChain(path);
    while (within(this.base, path) || same(path, this.control)) {
      const entry = dir(path);
      if (entry) this.mode(path, entry, 0o700);
      path = dirname(path);
    }
  }
  secure(dest, src, executable) {
    const entry = stat(src);
    if (entry.isSymbolicLink()) return; // Managed Pi homes can link to host resources.
    if (entry.isDirectory()) {
      this.mode(dest, entry, 0o700);
      for (const child of children(src))
        this.secure(join(dest, relative(src, child)), child, executable);
    } else if (entry.isFile()) {
      this.mode(dest, entry, executable && entry.mode & 0o111 ? 0o700 : 0o600);
    } else fail(`Unexpected file type in private data: ${src}`);
  }
  move(src, dest, inspect = file, secure = true) {
    directoryChain(dirname(src));
    directoryChain(dirname(dest));
    const entry = inspect(src),
      current = inspect(dest);
    if (entry) {
      if (current || this.moves.has(dest) || within(src, dest))
        fail(`Conflicting paths: ${src} and ${this.moves.get(dest) ?? dest}`);
      if (entry.dev !== dir(ancestor(dirname(dest))).dev)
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
    const oneFile = (name) => {
      const paths = this.roots.map((root) => join(root, name)).filter(file);
      if (paths.length > 1) fail(`Conflicting paths: ${paths.join(" and ")}`);
      if (paths[0]) privateEntry(paths[0], file(paths[0]));
      return paths[0];
    };
    const pinsPath = oneFile(".yaat-runtime-paths"),
      pricePath = oneFile("usage-pricing.json");
    if (!(old || existing || pinsPath || pricePath)) return;
    let pins;
    if (pinsPath) {
      const values = read(pinsPath).split("\n");
      const pathOK = (path) =>
        (isAbsolute(path) || path.startsWith("/")) &&
        !/[:\x00-\x1f\x7f]/.test(windows ? path.replace(/^[A-Za-z]:/, "") : path);
      if (values.length !== 4 || values.pop() || !values.every(pathOK))
        fail(`Invalid runtime pins: ${pinsPath}`);
      pins = Object.fromEntries(["node", "npm", "pi"].map((key, i) => [key, values[i]]));
    }
    const legacy = pricePath && prices(readJson(read(pricePath), pricePath), pricePath);
    if (old) privateEntry(original, old);
    const current = existing ? read(target) : undefined;
    const output = migrateConfig(
      old ? read(original) : (current ?? ""),
      pins,
      legacy,
      this.configDetails,
    );
    if (old && original !== target) {
      if (existing && current !== output) fail(`Conflicting paths: ${original} and ${target}`);
      this.consume.push(original);
      this.configDetails.unshift(`carry forward ${original}`);
    }
    if (output !== current) this.writes.set(target, output);
    if (existing) this.mode(target, existing, 0o600);
    this.consume.push(...[pinsPath, pricePath].filter(Boolean));
    this.parents(dirname(target));
  }
  releases() {
    this.checkTransactions();
    if (!dir(this.oldRelease)) return;
    const jobs = join(this.oldRelease, "jobs");
    if (dir(jobs)) {
      this.mode(join(this.release, "jobs"), dir(jobs), 0o700);
      for (const job of children(jobs)) {
        const name = relative(jobs, job);
        if (/^[a-zA-Z0-9-]{1,80}$/.test(name) && stat(job).isDirectory())
          this.move(
            join(job, "controller.log"),
            join(this.layout.logsDir, "deploy", `${name}.log`),
          );
      }
    }
    this.move(this.oldRelease, this.release, dir, false);
    this.mode(this.release, dir(this.oldRelease), 0o700);
    for (const name of ["current", "previous"]) {
      const pointer = join(this.oldRelease, name);
      if (!kind(pointer, "isSymbolicLink")) continue;
      const generation = fs.readlinkSync(pointer);
      if (!/^gen-[a-zA-Z0-9-]+$/.test(generation) || !dir(join(this.oldRelease, generation)))
        fail(`Invalid release pointer: ${pointer}`);
      const archive = join(this.oldRelease, `pre-layout-${name}`);
      if (stat(archive)) fail(`Conflicting paths: ${pointer} and ${archive}`);
      this.pointers.push([pointer, archive]);
    }
  }
  checkTransactions() {
    for (const journal of [join(this.oldRelease, "transaction.json"), this.releaseJournal]) {
      directoryChain(dirname(journal));
      if (stat(journal)) fail(`Unfinished deployment transaction: ${journal}`);
    }
  }
  sessionPath(path, origin) {
    if (typeof path !== "string" || !isAbsolute(path)) return path;
    for (const root of this.roots) {
      const old = join(root, "pi-sessions");
      const normalizedSeparators = windows ? path.replaceAll("/", "\\") : path;
      const prefixed = windows
        ? normalizedSeparators.toLowerCase().startsWith(`${old.toLowerCase()}${sep}`)
        : normalizedSeparators.startsWith(`${old}${sep}`);
      if (prefixed && normalizedSeparators.split(sep).includes(".."))
        fail(`Cannot verify migrated Pi session for ${origin}`);
      if (!within(old, path)) continue;
      const rel = relative(old, path);
      const dest = join(this.sessionTarget, rel);
      const source = this.moves.get(this.sessionTarget) ?? this.sessionTarget;
      const filePath = join(source, rel);
      const entry = stat(filePath);
      if (
        !entry?.isFile() ||
        !same(real(filePath), filePath) ||
        (source !== this.sessionTarget && source !== old)
      )
        fail(`Cannot verify migrated Pi session for ${origin}: ${dest}`);
      this.sessions.set(dest, entry);
      return dest;
    }
    return path;
  }
  workspaces() {
    const target = this.layout.workspaceCacheDir;
    const source = this.moves.get(target) ?? target;
    if (!dir(source)) return;
    for (const path of children(source).filter((p) => p.endsWith(".json"))) {
      file(path);
      const data = readJson(read(path), path);
      const agents = table(data) && (Object.hasOwn(data, "agents") ? data.agents : []);
      if (!Array.isArray(agents)) fail(`Invalid workspace metadata: ${path}`);
      let changed = false;
      for (const agent of agents) {
        const session = agent?.session;
        for (const record of [session, session?.persistedSessionAnchor]) {
          if (!table(record)) continue;
          const old = record.sessionFile;
          const next = this.sessionPath(old, path);
          if (next !== old) {
            record.sessionFile = next;
            changed = true;
          }
        }
      }
      if (changed)
        this.writes.set(join(target, relative(source, path)), `${JSON.stringify(data)}\n`);
    }
  }
  dispatchRows(path) {
    if (!file(path)) return [];
    return database(path, true, (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get())
        return [];
      const rows = [];
      for (const row of db
        .prepare("SELECT session, id, body FROM messages WHERE status = 'dispatching'")
        .iterate()) {
        const data = readJson(row.body, path);
        const record = data?.dispatchAttempt?.piSession;
        const old = record?.file,
          next = this.sessionPath(old, path);
        if (next !== old) {
          record.file = next;
          const body = JSON.stringify(data);
          rows.push({
            ...row,
            newBody: body,
            hash: createHash("sha1").update(body).digest("base64"),
          });
        }
      }
      return rows;
    });
  }
  updateDispatch(path, rows) {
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
        `Move legacy checkout pins ${join(this.repo, ".yaat-runtime-paths")} aside or migrate the old foreground layout with --base-dir ${this.control}`,
      );
    this.parents(this.layout.runDir);
    kind(this.currentSocket, "isSocket");
    this.releases();
    this.move(...this.lockPaths);
    for (const root of this.roots) {
      for (const name of [".agent-team", ".agent-team/cache", "deploy-control"])
        directoryChain(join(root, name));
      const socket = join(root, "deploy-control/control.sock");
      if (kind(socket, "isSocket")) {
        if (stat(this.currentSocket)) fail("Both legacy and current deployment socket paths exist");
        this.sockets.push(socket);
      }
      for (const [routes, inspect] of [
        [directories, dir],
        [files, file],
        [databases, file],
      ]) {
        for (const [from, to] of Object.entries(routes)) {
          const source = join(root, from);
          const target = to === "avatars" ? join(this.base, to) : this.layout[to];
          if (!same(source, target)) this.move(source, target, inspect);
          if (routes !== databases) continue;
          for (const db of [source, target]) {
            const companions = sidecars(db);
            if (companions.length && (!file(db) || (db === target && this.moves.has(target))))
              fail(`Orphan or conflicting SQLite sidecars: ${db}`);
            for (const sidecar of companions) {
              const entry = file(sidecar);
              if (!owned(entry) || entry.nlink !== 1) fail(`Untrusted SQLite sidecar: ${sidecar}`);
            }
          }
          if (file(source)) this.checkpoints.add(source);
        }
      }
      for (const name of ["server.out.log", "server.err.log"]) {
        const target = join(this.layout.logsDir, name);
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
  inventory() {
    const lines = [];
    for (const path of this.checkpoints) lines.push(`checkpoint ${path}`);
    for (const [src, dest] of this.pointers)
      lines.push(`archive inactive release pointer ${src} -> ${dest}`);
    for (const [dest, src] of this.moves) lines.push(`move ${src} -> ${dest}`);
    for (const path of this.writes.keys()) {
      const notes =
        path === this.layout.configFile ? this.configDetails : ["update managed Pi session paths"];
      lines.push(`write ${path}${notes.length ? `: ${notes.join("; ")}` : ""}`);
    }
    const history = this.layout.historyFile;
    if (
      (this.moves.has(history) || this.moves.has(this.sessionTarget) || this.writes.size) &&
      file(this.moves.get(history) ?? history)
    )
      lines.push(`verify and update any pending Pi dispatch paths in ${history} once offline`);
    for (const path of this.consume) lines.push(`remove after merging ${path}`);
    for (const path of this.sockets)
      lines.push(
        `remove old socket once offline ${path} (new service binds ${this.currentSocket})`,
      );
    for (const path of this.prune) lines.push(`remove empty legacy directory ${path}`);
    for (const path of this.leftovers)
      lines.push(
        `blocked by unknown legacy entry ${path}; move it outside the legacy directory and retry`,
      );
    for (const [path, mode] of this.modes)
      lines.push(`chmod ${mode.toString(8).padStart(4, "0")} ${path}`);
    console.log(lines.length ? lines.join("\n") : "No layout changes needed.");
  }
  async apply() {
    const movingReleases = this.moves.has(this.release);
    refuseRunning(this.roots, this.repo, movingReleases);
    await staleSocket(this.currentSocket);
    const sockets = [];
    for (const path of this.sockets) sockets.push([path, await staleSocket(path)]);
    this.checkTransactions();
    const history = this.layout.historyFile;
    const historySource = this.moves.get(history) ?? history;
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
    const rename = (src, dest) => {
      if (stat(dest)) fail(`Conflicting paths: ${src} and ${dest}`);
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
    for (const [path, content] of this.writes) {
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
        if (error.code !== "ENOTEMPTY") throw error;
        console.log(`leave nonempty legacy directory untouched: ${path}`);
      }
    }
    for (const [path, mode] of this.modes) fs.chmodSync(path, mode);
  }
}

async function main() {
  if (+process.versions.node.split(".")[0] < 26) fail("Node.js 26+ is required");
  if (!["linux", "darwin", "win32"].includes(process.platform))
    fail(`Unsupported platform: ${process.platform}`);
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      check: { type: "boolean" },
      apply: { type: "boolean" },
      "base-dir": { type: "string" },
      "repo-dir": { type: "string" },
    },
  });
  const usage =
    "Usage: node scripts/migrate-layout.mjs --check|--apply [--base-dir DIR] [--repo-dir DIR]";
  if (values.help) {
    console.log(
      `${usage}\nStop the service manager, foreground processes and deploy jobs before applying.\nDefaults: AGENT_TEAM_BASE_DIR or ~/.yaat; this script's checkout for --repo-dir.`,
    );
    return;
  }
  if (
    Boolean(values.check) === Boolean(values.apply) ||
    values["base-dir"] === "" ||
    values["repo-dir"] === ""
  )
    fail(usage);
  loadCheckout();
  const repo = real(resolve(values["repo-dir"] ?? toolRepo));
  if (!dir(repo)) fail(`Missing installed checkout: ${repo}`);
  const baseArg = resolve(
    values["base-dir"] ?? (process.env.AGENT_TEAM_BASE_DIR || join(homedir(), ".yaat")),
  );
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
  const plan = new Migration(base, repo);
  const release = values.apply ? await locks(repo, plan.lockPaths) : undefined;
  try {
    plan.plan();
    plan.inventory();
    if (plan.leftovers.length)
      fail(`Move unknown legacy entry ${plan.leftovers[0]} aside before applying the migration`);
    if (
      !plan.foreground &&
      ["config.toml", ".agent-team/cache", ".agent-team/projects", "pi-sessions"].some((name) =>
        stat(join(repo, name)),
      )
    )
      console.log(
        `Legacy foreground data under ${repo} is not included; use --base-dir ${plan.control} to migrate it.`,
      );
    if (values.apply) await plan.apply();
  } finally {
    release?.();
  }
}

try {
  await main();
} catch (error) {
  console.error(`migrate-layout: ${error.message}`);
  process.exitCode = 1;
}
