import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { hostPaths } from "../storage/host-paths";
import { localCredentialId, syncAgyLogin } from "./auth";
import { ACP_PREPARE_STEP, login } from "./constants";

const run = promisify(execFile);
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

let verified: { file: string; mtime: number; ino: number } | undefined;
function validVersion(file: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const { mtimeMs: mtime, ino } = fs.statSync(file);
    if (verified?.file === file && verified.mtime === mtime && verified.ino === ino) return true;
    const version = execFileSync(file, ["--version"], {
      env,
      timeout: 5000,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!match) return false;
    const [, major, minor, patch] = match.map(Number);
    if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && patch < 28)))) return false;
    verified = { file, mtime, ino };
    return true;
  } catch {
    return false;
  }
}

// Startup and doctor are offline: login --status may refresh over the network.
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

type ExecFailure = NodeJS.ErrnoException & {
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
};

const AGY_AUTH_DENIAL_RE =
  /\b(?:not (?:signed|logged) in|run ['"`]?agy login|invalid[_ -](?:grant|client|token|credentials?)|unauthenticated|unauthori[sz]ed|forbidden|401|403|revoked|authentication required|no saved google login|certificate|self[- ]signed|unknown ca|cert_has_expired|err_tls_cert_altname_invalid)\b/i;

const AGY_TRANSIENT_NETWORK_RE =
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ECONNABORTED|TLS handshake|dial tcp|context deadline exceeded|i\/o timeout|unexpected EOF|connection reset|connection refused|connection timed out|no such host|temporary failure in name resolution|socket hang up|(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[:= ]+)50[234]|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i;

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");

function execText(value: string | Buffer | undefined): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function sanitizeExecSummary(text: string): string {
  const clean = text
    .replace(ANSI_CSI_RE, "")
    .replace(/[^\x20-\x7e\u00a0-\uffff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean;
}

export async function requireAgyLogin(
  home: string,
  env = process.env,
  signal?: AbortSignal,
  timeoutMs = 15000,
) {
  const runtime = inspectAcpRuntime(env);
  if (runtime.error === ACP_PREPARE_STEP) throw new Error(runtime.error);
  const id = syncAgyLogin(home, env);
  if (!env.GEMINI_API_KEY?.trim()) {
    const childEnv = { ...env };
    delete childEnv.GEMINI_HOME;
    try {
      await run(runtime.value, ["login", "--status"], {
        env: childEnv,
        timeout: timeoutMs,
        windowsHide: true,
        signal,
      });
    } catch (error) {
      signal?.throwIfAborted();
      const execErr = error as ExecFailure;
      const code = typeof execErr?.code === "string" ? execErr.code : "";
      const output = [execText(execErr?.stderr), execText(execErr?.stdout)]
        .map((part) => part.trim())
        .filter(Boolean)
        .join("\n");
      const message = error instanceof Error ? error.message : String(error);
      const inspectText = [code, output || message].filter(Boolean).join("\n");
      if (AGY_AUTH_DENIAL_RE.test(inspectText)) throw new Error(login);
      if (
        (execErr?.killed === true && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") ||
        code === "ETIMEDOUT"
      ) {
        const summary = sanitizeExecSummary(output);
        throw new Error(
          `Antigravity login status check timed out (ETIMEDOUT)${summary ? `: ${summary}` : "."}`,
        );
      }
      if (AGY_TRANSIENT_NETWORK_RE.test(inspectText)) {
        const summary = sanitizeExecSummary(output || message);
        throw new Error(
          `Antigravity login status check failed (transient network error): ${summary}`,
        );
      }
      throw new Error(login);
    }
    if (id !== syncAgyLogin(home, env))
      throw new Error("agy account changed during startup. Retry the request.");
  }
  return { command: runtime.value, credentialId: id };
}
