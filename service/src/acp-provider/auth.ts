import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import { hostAgyOauthTokenPath } from "../storage/host-paths";
import {
  acpProfileLayout,
  ensurePrivateDir,
  privateDirectoryExists,
  restrictPrivateFile,
} from "../storage/layout";
import { AntigravityAcpError } from "./primitives/errors";
import { ACP, login } from "./primitives/constants";

function fingerprint(value: unknown): string | undefined {
  const record = value as { id_token_email?: unknown; token?: { refresh_token?: unknown } } | null;
  const email = record?.id_token_email;
  const refresh = record?.token?.refresh_token;
  if (typeof email !== "string" || !email.trim() || typeof refresh !== "string" || !refresh.trim())
    return;
  return `agy-cli:${createHash("sha256").update(email).update(refresh).digest("hex")}`;
}

const AGY_KEYCHAIN_SERVICE = "gemini";
const AGY_KEYCHAIN_ACCOUNT = "antigravity-unified";
const AGY_KEYCHAIN_BASE64_PREFIX = "go-keyring-base64:";

/**
 * agy >= 1.5.30 stores its OAuth token in the OS keyring instead of
 * `~/.gemini/antigravity-cli/antigravity-oauth-token`. go-keyring base64-encodes
 * the JSON payload behind this prefix before handing it to `security -w`.
 */
export function decodeAgyKeychainToken(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return;
  const payload = trimmed.startsWith(AGY_KEYCHAIN_BASE64_PREFIX)
    ? Buffer.from(trimmed.slice(AGY_KEYCHAIN_BASE64_PREFIX.length), "base64").toString("utf8")
    : trimmed;
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    return;
  }
}

// The keyring is scoped to the OS user, not to HOME. Skip it when HOME was
// redirected (isolated tests, alternate profiles) so those stay self-contained.
function usesRealUserHome(env: NodeJS.ProcessEnv): boolean {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  return path.resolve(home) === path.resolve(homedir());
}

export function readKeychainAgyToken(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): unknown {
  if (platform !== "darwin" || !usesRealUserHome(env)) return;
  try {
    const raw = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", AGY_KEYCHAIN_SERVICE, "-a", AGY_KEYCHAIN_ACCOUNT, "-w"],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    return decodeAgyKeychainToken(raw);
  } catch {
    // Missing, locked or denied keychain access is treated as logged out.
    return;
  }
}

function readHostToken(env: NodeJS.ProcessEnv): unknown {
  try {
    const token = readJson(hostAgyOauthTokenPath(env));
    if (fingerprint(token)) return token;
  } catch {
    // Missing or malformed host credentials fall through to the keyring.
  }
  return readKeychainAgyToken(env);
}

function readCredential(env: NodeJS.ProcessEnv): { id: string; token?: unknown } | undefined {
  const key = env.GEMINI_API_KEY?.trim();
  if (key) return { id: `api-key:${createHash("sha256").update(key).digest("hex")}` };
  const token = readHostToken(env);
  const id = fingerprint(token);
  if (id) return { id, token };
}

export function localCredentialId(env: NodeJS.ProcessEnv): string | undefined {
  return readCredential(env)?.id;
}

// A logged-out account fails the adapter preflight before the provider can start.
export function propagateAgyLogout(env: NodeJS.ProcessEnv) {
  if (!env.PI_CODING_AGENT_DIR || readCredential(env)) return;
  const home = acpProfileLayout(env.PI_CODING_AGENT_DIR).acpGeminiDir;
  const dir = path.join(home, ACP);
  if (!privateDirectoryExists(dir, home)) return;
  const file = path.join(dir, "antigravity-oauth-token");
  restrictPrivateFile(file, home);
  fs.rmSync(file, { force: true });
}

// agy refreshes its own access token. Only replace it when the login changes.
export function syncAgyLogin(home: string, env: NodeJS.ProcessEnv): string {
  const dir = path.join(home, ACP);
  const file = path.join(dir, "antigravity-oauth-token");
  ensurePrivateDir(dir, home);
  restrictPrivateFile(file, home);
  const credential = readCredential(env);
  if (!credential?.token) {
    if (credential || !fs.existsSync(hostAgyOauthTokenPath(env))) fs.rmSync(file, { force: true });
    if (!credential) throw new AntigravityAcpError("auth", login);
    return credential.id;
  }
  const { id, token } = credential;
  let current: string | undefined;
  try {
    current = fingerprint(readJson(file));
  } catch {
    /* Replace an incomplete private copy. */
  }
  if (id !== current) writeAtomicJson(file, token);
  return id;
}
