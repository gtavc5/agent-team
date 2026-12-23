import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { hostAgyLastCheckPath, hostPaths } from "../storage/host-paths";
import { localCredentialId } from "./auth";
import { ACP_PREPARE_STEP, login } from "./primitives/constants";

export const AGY_DISABLE_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";
export const AGY_UPDATE_INTERVAL_MS = 60 * 60_000;
const AGY_UPDATE_TIMEOUT_MS = 120_000;
const AGY_UPDATE_CLOSE_WAIT_MS = 2_000;
const AGY_UPDATE_SIGKILL_GRACE_MS = 1_000;
const AGY_UPDATE_STDERR_LIMIT = 2_048;

function executable(file: string) {
  if (!path.isAbsolute(file)) return false;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function resolveAgyCliBinary(env = process.env): string | undefined {
  const explicit = (env.YAAT_AGY_BIN ?? env.AGY_ACP_CLI)?.trim();
  if (explicit !== undefined) return executable(explicit) ? explicit : undefined;
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter);
  dirs.push(path.join(path.dirname(hostPaths(env).gemini), ".local", "bin"));
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  return dirs.map((dir) => path.join(dir, name)).find(executable);
}

/**
 * On Windows, agy's internal triggerUpdateShared spawns an unhidden detached
 * `--bg-updater` child that flashes WindowsTerminal.exe despite windowsHide.
 * Exact lowercase "true" disables it; AgyUpdater runs foreground `agy update`.
 */
export function applyAgySpawnEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  const current = childEnv[AGY_DISABLE_AUTO_UPDATE_ENV];
  // agy compares exact lowercase "true"; normalize unset/empty/truthy-ish values
  // while preserving an explicit "false" override.
  if (platform === "win32" && current !== "true" && current?.toLowerCase() !== "false") {
    childEnv[AGY_DISABLE_AUTO_UPDATE_ENV] = "true";
  }
  return childEnv;
}

export function agySpawnCommand(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: true } | null {
  const isCmd = platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
  if (!isCmd) return { command: binary, args: [...args] };
  if (/["%]/.test(binary) || args.some((arg) => /[\s"%&|<>^]/.test(arg))) return null;
  return {
    command: env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `""${binary}" ${args.join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

let verified: { file: string; mtime: number; ino: number } | undefined;

export function invalidateAgyVersionCache(file?: string): void {
  if (!file || verified?.file === file) verified = undefined;
}

function validVersion(file: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const { mtimeMs: mtime, ino } = fs.statSync(file);
    if (verified?.file === file && verified.mtime === mtime && verified.ino === ino) return true;
    const target = agySpawnCommand(file, ["--version"], env);
    if (!target) return false;
    const version = execFileSync(target.command, target.args, {
      env: applyAgySpawnEnv(env),
      timeout: 5000,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    }).trim();
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match) return false;
    const [, major, minor, patch] = match.map(Number);
    if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && patch < 30)))) return false;
    verified = { file, mtime, ino };
    return true;
  } catch {
    return false;
  }
}

// Startup and doctor only inspect the installed version and local credentials.
export function inspectAcpRuntime(env = process.env) {
  const value = resolveAgyCliBinary(env) ?? "";
  const error =
    !value || !validVersion(value, env)
      ? ACP_PREPARE_STEP
      : !localCredentialId(env)
        ? login
        : undefined;
  return { ready: !error, value, source: value ? "agy CLI" : "missing", error };
}

function isTimestampFresh(file: string, nowMs: number, intervalMs: number): boolean {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  const age = nowMs - stat.mtimeMs;
  return age >= 0 && age < intervalMs;
}

function touchLastCheck(file: string, nowMs: number): void {
  try {
    if (!fs.existsSync(path.dirname(file))) return;
    const seconds = nowMs / 1000;
    const fd = fs.openSync(file, "a");
    fs.closeSync(fd);
    fs.utimesSync(file, seconds, seconds);
  } catch {
    // Best-effort sync with standalone agy CLI; in-memory throttling still applies.
  }
}

function terminateChild(child: ChildProcess): ReturnType<typeof setTimeout> | undefined {
  if (child.exitCode !== null || child.signalCode !== null) return undefined;
  try {
    // Use real process.platform for OS syscalls even when AgyUpdater injects a policy platform.
    if (process.platform === "win32" && child.pid) {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => {});
      return undefined;
    }
    child.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }, AGY_UPDATE_SIGKILL_GRACE_MS);
    timer.unref?.();
    return timer;
  } catch {
    // Already exited.
    return undefined;
  }
}

export interface AgyUpdaterOptions {
  platform?: NodeJS.Platform;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

/**
 * Throttled, single-flight foreground `agy update` runner for Windows so agy
 * stays updated under windowsHide without triggering its unhidden `--bg-updater`.
 */
export class AgyUpdater {
  private readonly platform: NodeJS.Platform;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly onError: (error: unknown) => void;
  private lastAttemptAt?: number;
  private inFlight?: Promise<boolean>;
  private activeAbort?: AbortController;
  private stopped = false;

  constructor(options: AgyUpdaterOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.intervalMs = options.intervalMs ?? AGY_UPDATE_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? AGY_UPDATE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.onError =
      options.onError ??
      ((error) =>
        console.warn("[agy-update]", error instanceof Error ? error.message : String(error)));
  }

  get busy(): boolean {
    return this.inFlight !== undefined;
  }

  maybeUpdate(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    if (this.stopped || this.platform !== "win32") return Promise.resolve(false);
    if (this.inFlight) return this.inFlight;
    const nowMs = this.now();
    if (this.lastAttemptAt !== undefined) {
      const elapsed = nowMs - this.lastAttemptAt;
      if (elapsed >= 0 && elapsed < this.intervalMs) return Promise.resolve(false);
    }
    const stampPath = hostAgyLastCheckPath(env);
    if (isTimestampFresh(stampPath, nowMs, this.intervalMs)) return Promise.resolve(false);
    const binary = resolveAgyCliBinary(env);
    if (!binary) return Promise.resolve(false);
    const childEnv = applyAgySpawnEnv(env, this.platform);
    // Target the host updater directory and lock even if an ACP session set GEMINI_HOME.
    delete childEnv.GEMINI_HOME;
    // `agy update` bypasses triggerUpdateShared, but its internal `<exe> --version`
    // call inherits env; force auto-update off so it can never spawn --bg-updater.
    childEnv[AGY_DISABLE_AUTO_UPDATE_ENV] = "true";
    // Use real process.platform for shell wrapping even when tests inject platform: "win32".
    const target = agySpawnCommand(binary, ["update"], childEnv);
    if (!target) return Promise.resolve(false);

    this.lastAttemptAt = nowMs;
    const controller = new AbortController();
    this.activeAbort = controller;
    const run = this.runUpdate(binary, target, childEnv, stampPath, controller).finally(() => {
      if (this.activeAbort === controller) this.activeAbort = undefined;
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  stop(): void {
    this.stopped = true;
    this.activeAbort?.abort();
  }

  async close(): Promise<void> {
    this.stop();
    if (!this.inFlight) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.inFlight,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, AGY_UPDATE_CLOSE_WAIT_MS);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }

  private runUpdate(
    binary: string,
    target: { command: string; args: string[]; windowsVerbatimArguments?: true },
    childEnv: NodeJS.ProcessEnv,
    stampPath: string,
    controller: AbortController,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let stderr = "";
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let child: ChildProcess | undefined;

      const onAbort = () => {
        if (child) killTimer = terminateChild(child);
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (child) killTimer = terminateChild(child);
      }, this.timeoutMs);
      timeoutTimer.unref?.();

      const finish = (ok: boolean, error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(killTimer);
        controller.signal.removeEventListener("abort", onAbort);
        if (error && !this.stopped && !controller.signal.aborted) {
          this.onError(error);
        }
        resolve(ok);
      };

      controller.signal.addEventListener("abort", onAbort, { once: true });

      try {
        child = spawn(target.command, target.args, {
          env: childEnv,
          stdio: ["ignore", "ignore", "pipe"],
          shell: false,
          windowsHide: true,
          ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
      } catch (error) {
        finish(false, error instanceof Error ? error : new Error(String(error)));
        return;
      }

      if (controller.signal.aborted || timedOut) {
        killTimer = terminateChild(child);
      }
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-AGY_UPDATE_STDERR_LIMIT);
      });
      child.once("error", (error) => finish(false, error));
      child.once("exit", () => {
        clearTimeout(killTimer);
        killTimer = undefined;
      });
      child.once("close", (code, signal) => {
        if (this.stopped || controller.signal.aborted) {
          finish(false);
          return;
        }
        if (timedOut) {
          finish(false, new Error(`agy update timed out after ${this.timeoutMs}ms`));
          return;
        }
        if (code === 0) {
          invalidateAgyVersionCache(binary);
          // runUpdateShared does not touch last_check.timestamp; sync it after success.
          touchLastCheck(stampPath, this.now());
          finish(true);
          return;
        }
        const detail = stderr.trim();
        const status = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
        finish(
          false,
          new Error(
            detail ? `agy update failed (${status}): ${detail}` : `agy update failed (${status})`,
          ),
        );
      });
    });
  }
}
