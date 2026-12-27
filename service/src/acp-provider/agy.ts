import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { hostPaths } from "../storage/host-paths";
import { localCredentialId } from "./auth";
import { ACP_PREPARE_STEP, login } from "./primitives/constants";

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

export function isSupportedAgyVersion(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major > 1 || (major === 1 && (minor > 6 || (minor === 6 && patch >= 4)));
}

let verified: { file: string; mtime: number; ino: number } | undefined;

function validVersion(file: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const { mtimeMs: mtime, ino } = fs.statSync(file);
    if (verified?.file === file && verified.mtime === mtime && verified.ino === ino) return true;
    const target = agySpawnCommand(file, ["--version"], env);
    if (!target) return false;
    const version = execFileSync(target.command, target.args, {
      env,
      timeout: 5000,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      ...(target.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    }).trim();
    if (!isSupportedAgyVersion(version)) return false;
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
