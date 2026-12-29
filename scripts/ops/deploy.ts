import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { BlockingWorkspace, DeployTarget } from "../../service/src/server/deploy-control.ts";
import { MISSING_AFSCTOOL, resolveAfsctool } from "../../service/src/storage/apfs-compress.ts";
import { ensurePrivateDir, yaatLayout } from "../../service/src/storage/layout.ts";
import { readUiRelease, uiReleaseDir } from "../../service/src/storage/ui-release.ts";
import { dependencyPlan } from "./dependencies.ts";
import { diskSpelling, samePathOrId } from "../../service/src/storage/path-identity.ts";
import { checkoutLayout } from "./paths.ts";
import { runtime, type Runtime } from "./runtime.ts";
import * as svc from "./unit.ts";
import type { Unit } from "./unit.ts";
import { CliError, emit, errorCode, errorMessage, isRecord } from "./values.ts";

const RELEASE_ID = /^gen-[a-zA-Z0-9-]+$/;
const CANCELLABLE = new Set<DeployPhase>(["queued", "building", "waiting"]);
const ARTIFACTS =
  "instance-layout-v1 server.js history-worker.js webview/index.html webview/manifest.webmanifest".split(
    " ",
  );
const RELEASE_ARTIFACTS = [
  ...ARTIFACTS,
  "pi-extension.mjs",
  "pi-deepseek-web.mjs",
  "managed-agents/researcher.md",
  "managed-agents/evidence-auditor.md",
  "pi-antigravity-acp.mjs",
  "pi-antigravity-acp-sdk.mjs",
  "agy-acp-supervisor.mjs",
  "agy-mcp-stdio.mjs",
  "agy-hook.mjs",
  "browser-bridge.mjs",
  "yaat-browser.mjs",
];

export type DeployPhase =
  | "queued"
  | "building"
  | "waiting"
  | "restarting"
  | "succeeded"
  | "rolled_back"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface DeployState {
  id: string;
  phase: DeployPhase;
  mode: "deferred" | "force" | "rollback";
  candidate?: string;
  prior?: string;
  recoveryRequired?: boolean;
  blockers?: Record<string, number>;
  blockingWorkspaces?: BlockingWorkspace[];
  blockerDetails?: Record<string, string[]>;
  error?: string;
  logFile?: string;
  errorDetail?: string;
  unitDrift?: boolean;
  hint?: string;
  updatedAt: string;
}

type ServerIdentity = DeployTarget & { pid: number; bootId: string };

export interface RunDeployDeps {
  stage?: (dir: string) => Promise<void>;
  restart?: () => Promise<void>;
  verifyRelease?: (release: string, priorBoot?: ServerIdentity) => Promise<ServerIdentity | void>;
  verifyRegistration?: () => void;
  resolveBuildRuntime?: () => Runtime;
  request?: (base: string, msg: unknown, timeout?: number) => Promise<unknown>;
  listProcesses?: () => Promise<string>;
  managerPid?: () => number | undefined;
  pause?: (ms: number) => Promise<void>;
  now?: () => number;
}

const hasRelease = (root: string, rel?: string | null): rel is string =>
  Boolean(
    rel &&
    RELEASE_ID.test(rel) &&
    fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false })?.isDirectory(),
  );

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function writeState(root: string, state: Omit<DeployState, "updatedAt">): DeployState {
  ensurePrivateDir(root);
  const full: DeployState = { ...state, updatedAt: new Date().toISOString() };
  writeAtomic(path.join(root, "state.json"), `${JSON.stringify(full)}\n`);
  return full;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
}

export function readState(root: string, strict = false): DeployState | null {
  const file = path.join(root, "state.json");
  try {
    const raw = readJson(file);
    if (raw === undefined) return null;
    if (isRecord(raw) && typeof raw.phase === "string") return raw as unknown as DeployState;
  } catch {}
  if (strict) throw new CliError(`Corrupt deploy state (${file})`, "CORRUPT_DEPLOY_STATE");
  return null;
}

function readCancelId(root: string): string | null {
  try {
    return fs.readFileSync(path.join(root, "cancel"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

export function readPointer(root: string, name: "current" | "previous"): string | null {
  try {
    const rel = fs.readlinkSync(path.join(root, name));
    if (!hasRelease(root, rel)) return null;
    const release = path.basename(diskSpelling(path.join(root, rel)));
    return RELEASE_ID.test(release) ? release : null;
  } catch {
    return null;
  }
}

function setPointer(root: string, name: "current" | "previous", release: string): void {
  if (!RELEASE_ID.test(release)) throw new Error(`Invalid release ID: ${release}`);
  const tmp = path.join(root, `.${name}.${process.pid}`);
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(release, tmp);
  fs.renameSync(tmp, path.join(root, name));
}

function readLegacyTransaction(root: string): { prior: string; candidate: string } | null {
  const file = path.join(root, "transaction.json");
  try {
    const raw = readJson(file);
    if (raw === undefined) return null;
    if (
      isRecord(raw) &&
      typeof raw.id === "string" &&
      /^[a-zA-Z0-9-]{1,80}$/.test(raw.id) &&
      raw.candidate === `gen-${raw.id}` &&
      typeof raw.prior === "string" &&
      hasRelease(root, raw.prior)
    ) {
      return { prior: raw.prior, candidate: raw.candidate };
    }
  } catch {}
  throw new CliError(`Invalid or corrupt legacy transaction (${file})`, "CORRUPT_DEPLOY_STATE");
}

function checkInterrupted(
  root: string,
  force: boolean,
  state = readState(root),
  hasLegacyTx = fs.existsSync(path.join(root, "transaction.json")),
): boolean {
  const interrupted = Boolean(
    state?.recoveryRequired || state?.phase === "restarting" || hasLegacyTx,
  );
  if (interrupted && !force) {
    throw new CliError(
      `Previous cutover${state ? ` (${state.id})` : ""} did not finish; run ./scripts/yaat-service.sh deploy --force to recover`,
      "UNRESOLVED_CUTOVER",
      "./scripts/yaat-service.sh deploy --force",
    );
  }
  return interrupted;
}

function assertArtifacts(dir: string, label: string): void {
  // Rollback and recovery can select a generation built before the current artifact set.
  const required = label === "release" ? RELEASE_ARTIFACTS : ARTIFACTS;
  const missing = required.find((file) => !fs.existsSync(path.join(dir, file)));
  if (missing) throw new Error(`Missing ${label} artifact: ${missing}`);
}

export function controlRequest(baseDir: string, msg: unknown, timeout = 1000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = yaatLayout(baseDir).deploySocketFile;
    const parent = fs.lstatSync(path.dirname(sock));
    const entry = fs.lstatSync(sock);
    const owned = (s: fs.Stats, mode: number) =>
      s.uid === process.getuid?.() && (s.mode & 0o777) === mode;
    if (!parent.isDirectory() || !owned(parent, 0o700) || !entry.isSocket() || !owned(entry, 0o600))
      throw new CliError("Invalid deploy control socket permissions", "INVALID_SOCKET_PERMS");
    const conn = net.createConnection(sock, () => conn.write(`${JSON.stringify(msg)}\n`));
    const timer = setTimeout(() => conn.destroy(new Error("Deploy control timed out")), timeout);
    let body = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => {
      if ((body += chunk).length > 65536)
        conn.destroy(new Error("Invalid deploy control response"));
    });
    conn.on("close", () => clearTimeout(timer));
    conn.on("error", reject);
    conn.on("end", () => {
      try {
        const parsed: unknown = JSON.parse(body);
        if (isRecord(parsed) && typeof parsed.error === "string") throw new Error(parsed.error);
        resolve(parsed);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(errorMessage(err)));
      }
    });
  });
}

function targetIdentity(unit: Unit): Omit<DeployTarget, "releaseId"> {
  const baseDir = fs.existsSync(unit.instance.root)
    ? fs.realpathSync.native(unit.instance.root)
    : unit.instance.root;
  return {
    installedRepoDir: fs.realpathSync.native(unit.repo),
    baseDir,
    label: unit.label,
    port: Number(unit.port),
  };
}

function matchIdentity(
  raw: unknown,
  expected: Omit<DeployTarget, "releaseId"> & { releaseId?: string; pid?: number; bootId?: string },
): ServerIdentity | null {
  if (!isRecord(raw) || typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 1)
    return null;
  if (typeof raw.bootId !== "string" || !raw.bootId || typeof raw.releaseId !== "string")
    return null;
  for (const [key, value] of Object.entries(expected)) {
    if (value === undefined || raw[key] === value) continue;
    const actual = raw[key];
    if (
      (key === "installedRepoDir" || key === "baseDir") &&
      typeof actual === "string" &&
      typeof value === "string" &&
      samePathOrId(actual, value)
    )
      continue;
    return null;
  }
  return { ...expected, pid: raw.pid, bootId: raw.bootId, releaseId: raw.releaseId };
}

export async function pruneReleases(
  root: string,
  listProcesses?: () => Promise<string>,
): Promise<string[]> {
  if (!fs.existsSync(root)) return [];
  try {
    if (checkInterrupted(root, true, readState(root, true))) return [];
  } catch {
    return [];
  }
  const realRoot = fs.realpathSync.native(root);
  const procs = listProcesses
    ? await listProcesses()
    : spawnSync("/bin/ps", ["-ww", "-axo", "pid=,command="], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
  const procText =
    typeof procs === "string"
      ? procs
      : !procs.error && procs.status === 0
        ? (procs.stdout ?? "")
        : null;
  if (procText === null) return [];
  const keep = new Set([readPointer(realRoot, "current"), readPointer(realRoot, "previous")]);
  const removed: string[] = [];
  const inUse = (full: string) => {
    const prefix = full + path.sep;
    if (procText.includes(prefix)) return true;
    // Process listings retain argv spelling even when the mount ignores case.
    const pattern = new RegExp(prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    return [...procText.matchAll(pattern)].some(([candidate]) => samePathOrId(candidate, full));
  };
  for (const item of fs.readdirSync(realRoot, { withFileTypes: true })) {
    const full = path.join(realRoot, item.name);
    if (/^(?:jobs|cancel|transaction)/.test(item.name)) {
      fs.rmSync(full, { recursive: true, force: true });
    } else if (
      item.isDirectory() &&
      RELEASE_ID.test(item.name) &&
      !keep.has(item.name) &&
      !inUse(full)
    ) {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(item.name);
    }
  }
  return removed.sort();
}

const lockBusy = (lockFile: string, holder?: string) =>
  new CliError(
    `Another deploy holds the release lock (${lockFile})${holder ? `\n  Holder: ${holder}` : ""}\n  Next:   ./scripts/yaat-service.sh deploy-status | deploy-cancel | deploy --force`,
    "DEPLOY_LOCK_BUSY",
    "./scripts/yaat-service.sh deploy --force",
  );

async function withDeployLock<T>(repo: string, op: () => T | Promise<T>): Promise<T> {
  const { root, deployLockFile } = checkoutLayout(repo);
  ensurePrivateDir(root);
  const fd = fs.openSync(
    deployLockFile,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1)
      throw new Error(`Invalid deployment lock: ${deployLockFile}`);
    const opts = {
      stdio: ["ignore", "ignore", "pipe", fd] as ["ignore", "ignore", "pipe", number],
    };
    const perl =
      'open(my $fd, ">&=3") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit($!{EWOULDBLOCK} ? 1 : 2)';
    const res =
      process.platform === "linux"
        ? spawnSync("flock", ["-n", "3"], opts)
        : process.platform === "darwin"
          ? spawnSync("/usr/bin/perl", ["-MFcntl=:flock", "-MErrno=EWOULDBLOCK", "-e", perl], opts)
          : undefined;
    if (!res) throw new Error("Deployment locking requires Linux or macOS");
    if (res.error) throw res.error;
    if (res.status === 1) throw lockBusy(deployLockFile);
    if (res.status !== 0)
      throw new Error(`Could not acquire deployment lock: ${res.stderr.toString().trim()}`);
    fs.fchmodSync(fd, 0o600);
    return await op();
  } finally {
    fs.closeSync(fd);
  }
}

// Resolve the generation under the cutover lock, including the first transition
// from dist. Publishing never acquires a server seal or waits for idle sessions.
export function publishProductionUi<T>(repo: string, publish: (webDir: string) => T) {
  const run = () => {
    const { releasesDir: root } = checkoutLayout(repo);
    checkInterrupted(root, false, readState(root, true));
    const current = readPointer(root, "current");
    if (!current && fs.lstatSync(path.join(root, "current"), { throwIfNoEntry: false }))
      throw new Error("Invalid current release pointer");
    const dir = current ? path.join(root, current) : path.join(repo, "dist");
    if (
      (current || fs.existsSync(path.join(dir, "server.js"))) &&
      !fs.existsSync(path.join(dir, "ui-release-v1"))
    )
      throw new Error(
        "This server predates UI publishing. Build or deploy the updated server first.",
      );
    return publish(path.join(dir, "webview"));
  };
  // Windows supports standalone dist builds only.
  return process.platform === "win32" ? Promise.resolve(run()) : withDeployLock(repo, run);
}

async function acquireLock<T>(repo: string, root: string, force: boolean, op: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withDeployLock(repo, op);
    } catch (err) {
      if (!(err instanceof CliError) || err.code !== "DEPLOY_LOCK_BUSY") throw err;
      const state = readState(root);
      if (!force || attempt >= 30) {
        if (force && state?.phase === "restarting")
          throw new CliError(
            "Cutover restart is in progress; wait a few seconds and retry",
            "CUTOVER_IN_PROGRESS",
          );
        throw lockBusy(
          checkoutLayout(repo).deployLockFile,
          state ? `job ${state.id} (${state.phase})` : undefined,
        );
      }
      if (attempt === 0 && state && CANCELLABLE.has(state.phase))
        writeAtomic(path.join(root, "cancel"), `${state.id}\n`);
      await sleep(100);
    }
  }
}

async function verifyBooted(
  unit: Unit,
  root: string,
  release: string,
  priorBoot: ServerIdentity | undefined,
  rpc: (msg: unknown, timeout?: number) => Promise<unknown>,
  pause: (ms: number) => Promise<void>,
  now: () => number,
  getManagerPid?: () => number | undefined,
): Promise<ServerIdentity> {
  const until = now() + (Number(process.env.YAAT_DEPLOY_HEALTH_WAIT_SEC) || 15) * 1000;
  const expected: DeployTarget = { ...targetIdentity(unit), releaseId: release };
  const webDir = path.join(root, release, "webview");
  const ui = readUiRelease(webDir);
  const manifest = fs.readFileSync(
    path.join(ui ? uiReleaseDir(webDir, ui.buildId) : webDir, "manifest.webmanifest"),
  );
  let lastError = "Health verification timed out";
  do {
    try {
      const identity = matchIdentity(await rpc({ cmd: "status" }, 1500), expected);
      if (!identity) throw new Error(`Deploy target identity or releaseId mismatch (${release})`);
      if (priorBoot && (identity.pid === priorBoot.pid || identity.bootId === priorBoot.bootId))
        throw new Error("Server has not restarted");
      if (getManagerPid) {
        const ownedPid = getManagerPid();
        if (!ownedPid || identity.pid !== ownedPid)
          throw new Error("Service manager does not own the verified server PID");
      }
      const res = await fetch(`http://127.0.0.1:${unit.port}/manifest.webmanifest`, {
        signal: AbortSignal.timeout(2000),
        redirect: "error",
      });
      if (res.status !== 200 || !Buffer.from(await res.arrayBuffer()).equals(manifest))
        throw new Error("Static manifest mismatch");
      return identity;
    } catch (err) {
      lastError = errorMessage(err);
    }
    if (now() >= until) break;
    await pause(250);
  } while (now() < until);
  throw new Error(lastError);
}

async function killProcessGroup(pid: number): Promise<void> {
  const targetPid = process.platform !== "win32" ? -pid : pid;
  const send = (sig: NodeJS.Signals | 0) => {
    try {
      process.kill(targetPid, sig);
      return true;
    } catch (err) {
      return errorCode(err) !== "ESRCH";
    }
  };
  const waitDead = async (ms: number) => {
    for (const until = Date.now() + ms; Date.now() < until;) {
      if (!send(0)) return true;
      await sleep(50);
    }
    return !send(0);
  };
  if (!send("SIGTERM")) return;
  if (await waitDead(Number(process.env.YAAT_DEPLOY_KILL_GRACE_MS) || 1500)) return;
  send("SIGKILL");
  await waitDead(2000);
}

function prepareLog(unit: Unit, id: string, exclusive = true) {
  const file = path.join(unit.instance.logsDir, "deploy", `${id}.log`);
  ensurePrivateDir(path.dirname(file), unit.instance.root);
  svc.ensureLog(file, unit.instance.root, exclusive);
  return file;
}

function formatBlockerEntries(blockers: Record<string, number> | undefined): string {
  return Object.entries(blockers ?? {})
    .filter(([, n]) => typeof n === "number" && n > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${k}=${String(n)}`)
    .join(", ");
}

function formatBlockingWorkspaces(workspaces: BlockingWorkspace[] | undefined): string {
  return (workspaces ?? [])
    .map((w) => {
      const title = w.title ? ` "${w.title.replace(/[\r\n]+/g, " ")}"` : "";
      const reason = w.reason ? ` (${w.reason})` : "";
      return `${w.id}${title}${reason}`;
    })
    .join("; ");
}

const stripLineBreaks = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
// Ignore ticking countdowns so waiting polls do not log once per second.
const stripCountdown = (s: string) => s.replace(/ \(~\d+s left\)/g, "");

function readBlockerDetails(raw: unknown): Record<string, string[]> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!Array.isArray(v)) continue;
    const list = v
      .filter((x): x is string => typeof x === "string")
      .map(stripLineBreaks)
      .filter(Boolean);
    if (list.length) out[k] = list;
  }
  return Object.keys(out).length ? out : undefined;
}

function formatBlockerDetailsLog(details: Record<string, string[]> | undefined): string {
  return Object.entries(details ?? {})
    .filter(([, list]) => list.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([k, list]) =>
        `${k}: ${list.slice(0, 5).map(stripLineBreaks).join("; ")}${list.length > 5 ? `; +${list.length - 5} more` : ""}`,
    )
    .join(" | ");
}

function formatWaitingSummary(
  sealed: unknown,
  blockers: Record<string, number>,
  blockingWorkspaces: BlockingWorkspace[] | undefined,
  blockerDetails?: Record<string, string[]>,
): string | null {
  const parts: string[] = [];
  if (sealed) parts.push("sealed=true");
  const blockerText = formatBlockerEntries(blockers);
  if (blockerText) parts.push(`blockers=${blockerText}`);
  const wsText = formatBlockingWorkspaces(blockingWorkspaces);
  if (wsText) parts.push(`workspaces=[${wsText}]`);
  const detailText = formatBlockerDetailsLog(blockerDetails);
  if (detailText) parts.push(`details=[${detailText}]`);
  return parts.length ? `waiting: ${parts.join(" ")}` : null;
}

function formatSealRetrySummary(sealed: unknown, deployId: string): string {
  if (!isRecord(sealed)) return `seal retry: invalid response (${typeof sealed})`;
  const parts = [
    `sealed=${String(Boolean(sealed.sealed))}`,
    `commitReady=${String(Boolean(sealed.commitReady))}`,
  ];
  if (typeof sealed.deployId === "string" && sealed.deployId && sealed.deployId !== deployId)
    parts.push(`deployId=${sealed.deployId}`);
  const blockerText = isRecord(sealed.blockers)
    ? formatBlockerEntries(sealed.blockers as Record<string, number>)
    : "";
  if (blockerText) parts.push(`blockers=${blockerText}`);
  const wsText = Array.isArray(sealed.blockingWorkspaces)
    ? formatBlockingWorkspaces(sealed.blockingWorkspaces as BlockingWorkspace[])
    : "";
  if (wsText) parts.push(`workspaces=[${wsText}]`);
  const detailText = formatBlockerDetailsLog(readBlockerDetails(sealed.blockerDetails));
  if (detailText) parts.push(`details=[${detailText}]`);
  if (typeof sealed.error === "string" && sealed.error)
    parts.push(`error=${stripLineBreaks(sealed.error)}`);
  return `seal retry: ${parts.join(" ")}`;
}

const buildRuntime = (unit: Unit) =>
  runtime(unit.repo, unit.instance.root, { npm: true, optionalPi: true, repair: true });

export async function runDeploy(
  unit: Unit,
  opts: {
    id?: string;
    mode: "deferred" | "force" | "rollback";
    timeoutSec?: number;
    verify?: boolean;
    force?: boolean;
    quiet?: boolean;
    offline?: boolean;
  },
  deps: RunDeployDeps = {},
): Promise<DeployState> {
  const { root: checkoutRoot, releasesDir: root } = checkoutLayout(unit.repo);
  ensurePrivateDir(root, checkoutRoot);
  const { pause = sleep, now = Date.now, request = controlRequest } = deps;
  const id = opts.id || randomUUID().slice(0, 8);
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw new Error("Invalid deploy ID");
  const force = opts.force ?? opts.mode === "force";
  // Defer npm resolution until after rescue so missing npm never blocks recovering a known-good release.
  const baseRuntime = deps.restart
    ? undefined
    : runtime(unit.repo, unit.instance.root, { npm: false, optionalPi: true });
  const env = baseRuntime?.env ?? process.env;
  const doRestart = deps.restart ?? (() => svc.restartService(unit, env, sleep, opts.quiet));
  const rpc = (msg: unknown, timeout?: number) => request(unit.instance.root, msg, timeout);
  const getManagerPid =
    deps.managerPid ?? (deps.restart ? undefined : () => svc.servicePid(unit, env));
  const verifyReg =
    deps.verifyRegistration ?? (deps.restart ? undefined : () => svc.assertRegisteredTarget(unit));
  const verify =
    deps.verifyRelease ??
    ((rel, prev) => verifyBooted(unit, root, rel, prev, rpc, pause, now, getManagerPid));

  return acquireLock(unit.repo, root, force, async () => {
    const deadline = opts.mode === "deferred" ? now() + (opts.timeoutSec ?? 600) * 1000 : Infinity;
    const stopReason = (): "cancelled" | "timed_out" | null =>
      readCancelId(root) === id ? "cancelled" : now() >= deadline ? "timed_out" : null;

    const prevState = readState(root, true);
    if (opts.mode === "deferred") {
      if (prevState && (prevState.id !== id || prevState.phase !== "queued")) return prevState;
      if (stopReason())
        return writeState(root, {
          id,
          phase: stopReason()!,
          mode: opts.mode,
          logFile: prevState?.logFile,
        });
    }

    const legacyTx = readLegacyTransaction(root);
    let interrupted = checkInterrupted(root, force, prevState, Boolean(legacyTx));
    let cur = readPointer(root, "current");
    const stateInterrupted = Boolean(
      prevState?.recoveryRequired || prevState?.phase === "restarting",
    );
    const recoverPrior = (stateInterrupted ? prevState?.prior : undefined) || legacyTx?.prior;
    if (interrupted && !hasRelease(root, recoverPrior))
      throw new CliError(
        `Missing valid prior release for interrupted cutover recovery (${recoverPrior ?? "none"})`,
        "CORRUPT_DEPLOY_STATE",
      );
    const recoverTarget = interrupted ? recoverPrior! : null;
    const interruptedCandidate =
      (stateInterrupted ? prevState?.candidate : undefined) ?? legacyTx?.candidate;
    let knownGood = recoverTarget ?? cur;
    let candidate = "";
    let prior = knownGood ?? "";
    let priorBoot: ServerIdentity | undefined;
    let sealedByUs = false;
    let committed = false;
    let canPrune = false;

    const logFile =
      opts.mode === "rollback" ? undefined : prepareLog(unit, id, opts.mode !== "deferred");
    let tail = "";
    let registration: Unit | undefined;
    const setPhase = (phase: DeployPhase, extra: Partial<DeployState> = {}) =>
      writeState(root, {
        id,
        mode: opts.mode,
        candidate,
        prior,
        phase,
        logFile,
        unitDrift: registration && true,
        hint:
          registration &&
          "Run ./scripts/yaat-service.sh install --no-build from an external shell to update service registration",
        ...extra,
      });
    const clearLegacyTx = () => {
      if (legacyTx) fs.rmSync(path.join(root, "transaction.json"), { force: true });
    };
    const finishAborted = async (reason: "cancelled" | "timed_out") => {
      await unseal();
      canPrune = !interrupted;
      return setPhase(reason);
    };
    const unseal = async () => {
      if (!sealedByUs || !priorBoot) return;
      sealedByUs = false;
      await rpc({ cmd: "unseal", bootId: priorBoot.bootId, deployId: id }).catch(() => {});
    };
    const boot = async (release: string): Promise<ServerIdentity | undefined> => {
      setPointer(root, "current", release);
      if (registration && release === candidate && force) {
        await svc.register(registration, false, opts.quiet);
        registration = undefined;
      } else await doRestart();
      return (await verify(release, priorBoot)) ?? undefined;
    };

    const appendLog = (line: string) => {
      if (!logFile) return;
      try {
        fs.appendFileSync(logFile, `[${new Date(now()).toISOString()}] ${line}\n`);
      } catch {}
    };

    const seal = async () => {
      let lastWaiting = "";
      let lastSealRetry = "";
      while (!stopReason()) {
        const raw = await rpc({ cmd: "status" }, 1500);
        if (!isRecord(raw) || !matchIdentity(raw, priorBoot!) || !isRecord(raw.blockers))
          throw new Error("Running server identity changed while waiting");
        const blockers = raw.blockers as Record<string, number>;
        const blockingWorkspaces = Array.isArray(raw.blockingWorkspaces)
          ? (raw.blockingWorkspaces as BlockingWorkspace[])
          : undefined;
        const blockerDetails = readBlockerDetails(raw.blockerDetails);
        setPhase("waiting", { blockers, blockingWorkspaces, blockerDetails });
        const waitingLine = formatWaitingSummary(
          raw.sealed,
          blockers,
          blockingWorkspaces,
          blockerDetails,
        );
        if (waitingLine) {
          const waitingKey = stripCountdown(waitingLine);
          if (waitingKey !== lastWaiting) {
            appendLog(waitingLine);
            lastWaiting = waitingKey;
            lastSealRetry = "";
          }
        } else if (lastWaiting) {
          appendLog("waiting: cleared");
          lastWaiting = "";
          lastSealRetry = "";
        }
        if (!raw.sealed && !Object.values(blockers).some(Boolean)) {
          let sealed: unknown;
          try {
            sealed = await rpc(
              { cmd: "seal", bootId: priorBoot!.bootId, deployId: id },
              Math.max(1000, Math.min(10_000, deadline - now())),
            );
          } catch (err) {
            appendLog(`seal error: ${errorMessage(err).replace(/[\r\n]+/g, " ")}`);
            throw err;
          }
          if (isRecord(sealed) && sealed.deployId === id && sealed.commitReady && !stopReason()) {
            sealedByUs = true;
            appendLog("seal: sealed");
            break;
          }
          if (!stopReason()) {
            const retryLine = formatSealRetrySummary(sealed, id);
            const retryKey = stripCountdown(retryLine);
            if (retryKey !== lastSealRetry) {
              appendLog(retryLine);
              lastSealRetry = retryKey;
              lastWaiting = "";
            }
          }
          await rpc({ cmd: "unseal", bootId: priorBoot!.bootId, deployId: id }).catch(() => {});
        }
        if (!stopReason()) await pause(Math.min(500, Math.max(1, deadline - now())));
      }
    };

    const renew = async () => {
      const status = await rpc({ cmd: "status", renew: id, bootId: priorBoot!.bootId });
      if (
        !isRecord(status) ||
        !matchIdentity(status, priorBoot!) ||
        status.deployId !== id ||
        !status.commitReady ||
        (typeof status.leaseRemainingMs === "number" && status.leaseRemainingMs < 6000)
      )
        throw new Error(
          "Deployment seal lost or expiring. Retry from an external shell with deploy --force.",
        );
    };
    try {
      const probe = await rpc({ cmd: "status" }, 1500).catch((err: unknown) => {
        if (err instanceof CliError) throw err;
        if (
          opts.mode !== "deferred" &&
          (force || ["ENOENT", "ECONNREFUSED"].includes(String(errorCode(err))))
        )
          return null;
        throw err;
      });
      if (probe !== null) {
        priorBoot = matchIdentity(probe, targetIdentity(unit)) ?? undefined;
        const okRel =
          interrupted && force
            ? priorBoot?.releaseId === "legacy" || RELEASE_ID.test(priorBoot?.releaseId ?? "")
            : priorBoot?.releaseId === (cur ?? "legacy");
        if (!priorBoot || !okRel) throw new Error("Deploy target identity mismatch");
      } else {
        // Unreachable or hung socket: verify the OS registration belongs to this checkout first.
        verifyReg?.();
      }

      if (opts.mode === "rollback") {
        const previous = readPointer(root, "previous");
        if (recoverTarget && (recoverTarget !== cur || !previous)) {
          candidate = recoverTarget;
          prior = recoverTarget;
        } else {
          if (!knownGood || !previous || previous === knownGood)
            throw new Error("No distinct previous release available to roll back to");
          candidate = previous;
          prior = knownGood;
        }
        assertArtifacts(path.join(root, candidate), "rollback");
      } else {
        // Unresolved cutover: restore and verify the known-good generation BEFORE building.
        if (recoverTarget) {
          assertArtifacts(path.join(root, recoverTarget), "recovery");
          const alreadyOk =
            cur === recoverTarget &&
            priorBoot?.releaseId === recoverTarget &&
            (await verify(recoverTarget, undefined).then(
              () => true,
              () => false,
            ));
          if (!alreadyOk) priorBoot = (await boot(recoverTarget)) ?? priorBoot;
          clearLegacyTx();
          interrupted = false;
          cur = knownGood = recoverTarget;
        }

        candidate = `gen-${id}`;
        prior = knownGood ?? `gen-${id}-prior`;
        const plan = dependencyPlan(unit.repo, opts.offline);
        if (opts.mode === "deferred" && plan.sync) await seal();
        const reason = stopReason();
        if (reason) return finishAborted(reason);
        if (!interrupted) setPhase("building", { recoveryRequired: false });
        const buildTools =
          deps.stage && !opts.verify && !plan.sync
            ? undefined
            : (deps.resolveBuildRuntime?.() ?? buildRuntime(unit));
        const buildDeadline =
          now() + (Number(process.env.YAAT_DEPLOY_BUILD_TIMEOUT_MS) || 15 * 60_000);
        const npm = async (args: string[], extraEnv?: NodeJS.ProcessEnv) => {
          if (sealedByUs) await renew();
          const initial = stopReason();
          if (initial) throw new Error(`npm ${args.join(" ")} aborted (${initial})`);
          tail = "";
          let failure: Error | undefined;
          const child = spawn(buildTools!.npm, args, {
            cwd: unit.repo,
            env: { ...buildTools!.env, ...extraEnv },
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
          });
          const capture = (stream: NodeJS.WriteStream) => (chunk: Buffer) => {
            tail = (tail + chunk.toString()).slice(-2048);
            try {
              fs.appendFileSync(logFile!, chunk);
              if (!opts.quiet && opts.mode !== "deferred") stream.write(chunk);
            } catch (err) {
              failure = new Error(errorMessage(err));
            }
          };
          child.stdout.on("data", capture(process.stdout));
          child.stderr.on("data", capture(process.stderr));
          let nextRenewal = now() + 2000;
          let renewing: Promise<void> | undefined;
          let aborted = "";
          let killDone: Promise<void> | undefined;
          const poll = setInterval(() => {
            if (sealedByUs && now() >= nextRenewal && !aborted) {
              nextRenewal = now() + 2000;
              renewing = renew().catch((err: unknown) => {
                failure = new Error(errorMessage(err));
              });
            }
            const reason = failure
              ? "failed"
              : (stopReason() ?? (now() >= buildDeadline ? "build_timed_out" : null));
            if (reason && !aborted) {
              aborted = reason;
              if (child.pid) killDone = killProcessGroup(child.pid);
            }
          }, 100);
          try {
            const code = await new Promise<number | NodeJS.Signals | null>((resolve, reject) => {
              child.once("error", reject);
              child.once("close", (c, s) => resolve(s ?? c));
            });
            clearInterval(poll);
            await renewing;
            if (failure) throw failure;
            if (aborted === "build_timed_out") throw new Error(`npm ${args.join(" ")} timed out`);
            if (aborted) throw new Error(`npm ${args.join(" ")} aborted (${aborted})`);
            if (code !== 0) throw new Error(`npm ${args.join(" ")} failed (${String(code)})`);
            tail = "";
          } finally {
            clearInterval(poll);
            if (killDone) await killDone;
          }
        };
        if (plan.sync) {
          await npm(plan.args);
          plan.record();
        }
        if (opts.verify && buildTools) {
          await npm(["run", "check"]);
          await npm(["test"]);
        }
        const candDir = path.join(root, candidate);
        fs.mkdirSync(candDir, { mode: 0o700 });
        if (deps.stage) await deps.stage(candDir);
        else {
          const buildEnv = { YAAT_BUILD_OUT_DIR: candDir };
          await npm(
            ["run", "build", "-w", "webview", "--", "--outDir", path.join(candDir, "webview")],
            buildEnv,
          );
          await npm(["run", "build", "-w", "service"], buildEnv);
          assertArtifacts(candDir, "release");
          // WebShell is optional. Don't reject a usable candidate or older rollback
          // generation when the platform lacks a native PTY.
          if (!fs.existsSync(path.join(candDir, "node_modules/node-pty/lib/index.js")))
            console.warn("WebShell unavailable: release has no staged node-pty runtime");
        }
        if (!knownGood && !stopReason()) {
          const dist = path.join(unit.repo, "dist");
          if (!fs.existsSync(path.join(dist, "server.js")))
            throw new Error(`Legacy ${dist}/server.js not found; run npm run build first`);
          fs.cpSync(dist, path.join(root, prior), {
            recursive: true,
            filter: (src) => src !== path.join(dist, "webview-preview"),
          });
        }
      }

      const builtUnderSeal = sealedByUs;
      if (opts.mode === "deferred" && !sealedByUs) await seal();
      if (opts.mode !== "rollback" && (force || opts.mode === "deferred"))
        registration = svc.driftedRegistration(unit);
      // daemon-reload does not restart the service. Check ownership again after
      // this potentially slow manager call, before committing the pointer swap.
      const reloadLinux = registration?.os === "Linux";
      if (registration && reloadLinux && !stopReason()) {
        await svc.register(registration, "reload", opts.quiet);
        registration = undefined;
      }
      if (sealedByUs && (builtUnderSeal || reloadLinux) && !stopReason()) await renew();
      const abortReason = stopReason();
      if (abortReason) return finishAborted(abortReason);

      committed = true;
      setPhase("restarting");
      try {
        await boot(candidate);
        clearLegacyTx();
        if (prior && prior !== candidate && prior !== interruptedCandidate)
          setPointer(root, "previous", prior);
        canPrune = true;
        return setPhase("succeeded", { recoveryRequired: false });
      } catch (cutoverErr) {
        if (!prior || prior === candidate) throw cutoverErr;
        try {
          await boot(prior);
        } catch (rollbackErr) {
          throw new Error(
            `Cutover failed (${errorMessage(cutoverErr)}) and rollback verification also failed (${errorMessage(rollbackErr)})`,
          );
        }
        clearLegacyTx();
        canPrune = true;
        return setPhase("rolled_back", {
          recoveryRequired: false,
          error: errorMessage(cutoverErr),
        });
      }
    } catch (error) {
      const reason = !committed ? stopReason() : null;
      if (reason) return finishAborted(reason);
      if (!committed) await unseal();
      if (
        (!interrupted || committed) &&
        (candidate || (opts.mode === "deferred" && readState(root)?.id === id))
      ) {
        const errorDetail = tail.trim().split(/\r?\n/).slice(-5).join(" ").slice(-600) || undefined;
        setPhase("failed", {
          recoveryRequired: committed,
          error: errorMessage(error),
          errorDetail,
        });
      }
      throw error;
    } finally {
      if (canPrune) await pruneReleases(root, deps.listProcesses).catch(() => {});
    }
  });
}

const WORKSPACE_REASONS: Record<string, string> = {
  pending_dialog: "waiting on a user dialog",
  active_turn: "running a turn",
  queued_messages: "has queued messages",
  agent_busy: "agent is busy",
  rate_limit_hold: "paused for rate limit",
  background_task: "running a background task",
  session_busy: "backend session is busy",
};

const BLOCKER_LABELS: Record<string, (n: number) => string> = {
  workspaces: (n) => `Active ${n === 1 ? "session" : "sessions"} (${n})`,
  projectTimers: (n) => `Scheduled project ${n === 1 ? "timer" : "timers"} (${n} pending)`,
  probes: (n) => `Auth or quota check in progress (${n})`,
  retries: (n) => `Pending turn ${n === 1 ? "retry" : "retries"} (${n})`,
  projectCommits: (n) => `Saving project state (${n} pending)`,
  inboxRecovery: (n) => `Delivering worker reports (${n} pending)`,
  backendCleanup: (n) => `Stopping idle backend processes (${n})`,
  requests: (n) => `In-flight HTTP/WS ${n === 1 ? "request" : "requests"} (${n})`,
  bootstrap: () => "Restoring workspaces on startup",
  retirement: () => "Retiring idle backends for cutover",
  shutdown: () => "Server shutting down",
};

function emitWithWarnings(
  json: boolean,
  unit: Pick<Unit, "os">,
  payload: Record<string, unknown>,
  human:
    | string
    | Array<string | false | null | undefined>
    | ((warningCount: number) => Array<string | false | null | undefined>),
  indent = "",
): void {
  const warnings =
    unit.os === "Darwin" && !resolveAfsctool({ platform: "darwin" })
      ? [
          {
            code: MISSING_AFSCTOOL.code,
            message: MISSING_AFSCTOOL.impact,
            nextStep: MISSING_AFSCTOOL.nextStep,
          },
        ]
      : [];
  const body = typeof human === "function" ? human(warnings.length) : human;
  const lines = [
    ...(Array.isArray(body) ? body : [body]),
    ...warnings.map((w) => `${indent}Warning [${w.code}]: ${w.message} ${w.nextStep}`),
  ];
  emit(json, warnings.length ? { ...payload, warnings } : payload, lines);
}

// Human terminal status must stay plain-language (zero internal camelCase/snake_case keys)
// and <= 20 lines including footer/warnings; machine callers use --json.
function formatState(state: DeployState | null, root: string, warningCount = 0): string[] {
  const releases = `  Releases: current=${readPointer(root, "current") ?? "legacy"}  previous=${readPointer(root, "previous") ?? "none"}`;
  if (!state) return ["Deploy status: idle", releases];
  const header = [`Deploy ${state.id}: ${state.phase} (${state.mode})`, releases];
  const footer = [
    state.recoveryRequired && "  Recovery: ./scripts/yaat-service.sh deploy --force",
    state.logFile && `  Log: ${stripLineBreaks(state.logFile)}`,
    state.hint && `  ${stripLineBreaks(state.hint)}`,
    state.errorDetail && `  Detail: ${stripLineBreaks(state.errorDetail)}`,
    state.error && `  Error: ${stripLineBreaks(state.error.split("\n")[0])}`,
  ].filter((x): x is string => Boolean(x));

  const blockers = state.blockers ?? {};
  const details = state.blockerDetails ?? {};
  const ws = state.blockingWorkspaces ?? [];
  const items: string[] = [];
  let overflow = 0;
  const keys = [
    ...Object.keys(BLOCKER_LABELS),
    ...[...new Set([...Object.keys(blockers), ...Object.keys(details)])]
      .filter((k) => !(k in BLOCKER_LABELS))
      .sort(),
  ];
  for (const k of keys) {
    const n = typeof blockers[k] === "number" && blockers[k] > 0 ? blockers[k] : 0;
    if (k === "workspaces" && ws.length) {
      for (const w of ws.slice(0, 5)) {
        const owner = w.title ? `"${stripLineBreaks(w.title)}" (${w.id})` : w.id;
        const why = w.reason
          ? (WORKSPACE_REASONS[w.reason] ?? w.reason.replace(/[_-]+/g, " "))
          : "busy";
        items.push(`Active session ${owner} — ${why}`);
      }
      overflow += Math.max(0, Math.max(ws.length, n) - Math.min(ws.length, 5));
    } else if (details[k]?.length) {
      for (const d of details[k].slice(0, 5)) items.push(stripLineBreaks(d));
      overflow += Math.max(0, Math.max(details[k].length, n) - Math.min(details[k].length, 5));
    } else if (n > 0) {
      const words = k
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .trim()
        .toLowerCase();
      items.push(
        BLOCKER_LABELS[k]?.(n) ??
          `${words ? `${words[0].toUpperCase()}${words.slice(1)}` : "Pending work"} (${n} pending)`,
      );
    }
  }

  const waiting: string[] = [];
  if (items.length || overflow) {
    const budget = 20 - header.length - footer.length - warningCount;
    if (budget >= 2) {
      waiting.push("  Waiting on:");
      const slots = budget - 1;
      const needMore = overflow > 0 || items.length > slots;
      const shown = needMore ? Math.min(items.length, Math.max(0, slots - 1)) : items.length;
      for (const item of items.slice(0, shown)) waiting.push(`    - ${item}`);
      if (needMore) waiting.push(`    ... +${overflow + items.length - shown} more`);
    } else if (budget === 1) {
      waiting.push(`  Waiting on: ${items.length + overflow} items`);
    }
  }
  return [...header, ...waiting, ...footer];
}

export function deployStatus(unit: Unit, json: boolean): void {
  const root = checkoutLayout(unit.repo).releasesDir;
  const state = readState(root);
  const current = readPointer(root, "current");
  const previous = readPointer(root, "previous");
  const payload = { ok: true, ...(state ?? { id: null, phase: "idle" }), current, previous };
  emitWithWarnings(json, unit, payload, (w) => formatState(state, root, w), "  ");
}

export function deployCancel(unit: Unit, requestedId: string, json: boolean): void {
  const root = checkoutLayout(unit.repo).releasesDir;
  const state = readState(root, true);
  if (!state || !CANCELLABLE.has(state.phase))
    throw new Error(`No cancellable deploy job found (current phase: ${state?.phase ?? "idle"})`);
  if (requestedId && state.id !== requestedId)
    throw new Error(`Deploy job ${requestedId} is not the active job (active: ${state.id})`);
  if (unit.dryRun)
    return emit(
      json,
      { ok: true, id: state.id, dryRun: true },
      `[dry-run] cancel deploy ${state.id}`,
    );
  ensurePrivateDir(root);
  writeAtomic(path.join(root, "cancel"), `${state.id}\n`);
  emit(json, { ok: true, id: state.id, cancelled: true }, `Cancellation requested: ${state.id}`);
}

export async function deployCommand(
  unit: Unit,
  action: "deploy" | "rollback",
  opts: { force: boolean; offline: boolean; verify: boolean; json: boolean },
): Promise<void> {
  const isRollback = action === "rollback";
  const mode = isRollback ? "rollback" : "force";
  if (!isRollback && !opts.force && !opts.offline)
    throw new Error(
      "Use deploy-deferred --when-idle --timeout <seconds> (panel safe default) or deploy --force (external shell)",
    );
  const out = isRollback
    ? emit
    : (
        j: boolean,
        p: Record<string, unknown>,
        h: string | Array<string | false | null | undefined>,
      ) => emitWithWarnings(j, unit, p, h);
  if (unit.dryRun) {
    const plan = isRollback ? undefined : dependencyPlan(unit.repo, opts.offline);
    const dependencySync = plan?.sync ?? false;
    return out(
      opts.json,
      { ok: true, command: action, mode, force: opts.force, dryRun: true, dependencySync },
      isRollback
        ? "[dry-run] swap current <-> previous, restart service, verify health, auto-prune"
        : `${plan?.preview}\n${opts.verify ? "[dry-run] npm run check && npm test\n" : ""}[dry-run] build release, swap current/previous, restart, verify or roll back, auto-prune`,
    );
  }
  const id = randomUUID().slice(0, 8);
  const state = await runDeploy(unit, { id, mode, ...opts, quiet: opts.json }).catch(
    (err: unknown) => {
      const failed = readState(checkoutLayout(unit.repo).releasesDir);
      if (failed?.id === id && failed.phase === "failed") return failed;
      throw err;
    },
  );
  out(
    opts.json,
    { ok: state.phase === "succeeded", ...state },
    formatState(state, checkoutLayout(unit.repo).releasesDir),
  );
  if (state.phase !== "succeeded") process.exitCode = 1;
}

function markQueuedFailed(root: string, id: string, error: string): void {
  const state = readState(root);
  if (state?.id === id && state.phase === "queued")
    writeState(root, { ...state, phase: "failed", error });
}

function enqueueWorker(
  unit: Unit,
  { tools: selected, logFile }: { tools: Runtime; logFile: string },
  id: string,
  timeout: string,
  quiet: boolean,
  offline = false,
) {
  const extraEnv: Record<string, string> = {
    ...svc.serviceEnv(unit),
    YAAT_SYSTEMCTL_BIN: unit.systemctl,
    YAAT_LAUNCHCTL_BIN: unit.launchctl,
    YAAT_UID: unit.uid,
    YAAT_SERVICE_OS: unit.os,
  };
  const env: NodeJS.ProcessEnv = { ...selected.env, ...extraEnv };
  const keys = [...Object.keys(extraEnv), "YAAT_NODE_BIN", "YAAT_NPM_BIN", "YAAT_PI_BIN", "PATH"];
  const args = [
    selected.node,
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    path.join(unit.repo, "scripts/ops/yaat-service.ts"),
    "__worker",
    id,
    timeout,
    ...(offline ? ["--offline"] : []),
  ];
  if (unit.os === "Linux") {
    const setenv = keys.filter((k) => env[k] !== undefined).map((k) => `--setenv=${k}`);
    const runArgs = [
      "--user",
      "--no-block",
      "--collect",
      `--unit=yaat-deploy-${id}`,
      ...setenv,
      ...args,
    ];
    return (
      svc.succeeds(unit.systemctl, ["--user", "show-environment"], { env }) &&
      svc.succeeds(unit.systemdRun, runArgs, { env })
    );
  }
  const plist = path.join(checkoutLayout(unit.repo).releasesDir, "worker.plist");
  const label = `com.yaat.deploy.${id}`;
  const plistEnv = {
    ...Object.fromEntries(keys.map((k) => [k, env[k]])),
    YAAT_JOB_TARGET: `${svc.gui(unit)}/${label}`,
    NODE_OPTIONS: "",
    NODE_V8_COVERAGE: "",
    NODE_DISABLE_COMPILE_CACHE: "1",
  };
  const props = `  <key>ProcessType</key><string>Interactive</string>\n  <key>RunAtLoad</key><true/>\n  <key>LaunchOnlyOnce</key><true/>\n${svc.plistLogs(logFile, logFile)}`;
  fs.writeFileSync(plist, svc.renderPlist(label, args, plistEnv, props), { mode: 0o600 });
  return svc.succeeds(unit.launchctl, ["bootstrap", svc.gui(unit), plist], {
    env,
    stdio: quiet ? "ignore" : "inherit",
  });
}

export async function scheduleDeferred(
  unit: Unit,
  timeout: string,
  opts: { offline?: boolean; whenIdle: boolean; invalidExtra?: boolean; json?: boolean },
): Promise<void> {
  const json = Boolean(opts.json);
  if (!opts.whenIdle || !/^[1-9][0-9]{0,4}$/.test(timeout) || Number(timeout) > 86400)
    throw new Error("Use deploy-deferred --when-idle --timeout <1-86400>");
  if (opts.invalidExtra) throw new Error("Safe deployment takes no delay, --verify, or --no-build");
  if (unit.dryRun) {
    const plan = dependencyPlan(unit.repo, opts.offline);
    return emitWithWarnings(
      json,
      unit,
      {
        ok: true,
        command: "deploy-deferred",
        dryRun: true,
        dependencySync: plan.sync,
        timeoutSeconds: Number(timeout),
      },
      `[dry-run] schedule safe deploy (${timeout}s timeout)\n${plan.preview}${plan.sync ? " after seal" : ""}`,
    );
  }

  const id = randomUUID().slice(0, 8);
  const layout = checkoutLayout(unit.repo);
  const root = layout.releasesDir;
  // Release the lock before spawning the detached worker so it never collides with this process.
  const selected = await withDeployLock(unit.repo, () => {
    ensurePrivateDir(root, layout.root);
    const prev = readState(root, true);
    checkInterrupted(root, false, prev);
    if (prev?.phase === "queued" && readCancelId(root) !== prev.id)
      throw lockBusy(layout.deployLockFile, `job ${prev.id} (${prev.phase})`);
    const tools = buildRuntime(unit);
    const logFile = prepareLog(unit, id);
    writeState(root, { id, phase: "queued", mode: "deferred", logFile });
    return { tools, logFile };
  });

  if (!enqueueWorker(unit, selected, id, timeout, json, opts.offline)) {
    markQueuedFailed(root, id, "Could not enqueue detached deploy worker");
    throw new Error(
      `Could not schedule safe deploy ${id} via ${unit.os === "Linux" ? "systemd-run" : "launchd"}`,
    );
  }
  emitWithWarnings(
    json,
    unit,
    { ok: true, command: "deploy-deferred", id, phase: "queued", timeoutSeconds: Number(timeout) },
    `Scheduled safe deploy ${id}. Check with: ./scripts/yaat-service.sh deploy-status`,
  );
}

export async function deployWorker(unit: Unit, args: string[]): Promise<void> {
  const [id, timeout] = args;
  if (!id || !/^[1-9][0-9]*$/.test(timeout ?? ""))
    throw new Error("Invalid deploy worker arguments");
  try {
    await runDeploy(unit, {
      id,
      mode: "deferred",
      offline: args.includes("--offline"),
      timeoutSec: Number(timeout),
    });
  } catch (error) {
    markQueuedFailed(checkoutLayout(unit.repo).releasesDir, id, errorMessage(error));
    throw error;
  } finally {
    if (process.env.YAAT_JOB_TARGET)
      svc.succeeds(unit.launchctl, ["bootout", process.env.YAAT_JOB_TARGET]);
  }
}
