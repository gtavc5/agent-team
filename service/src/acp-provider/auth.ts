import { createHash } from "node:crypto";
import * as fs from "node:fs";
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

function readCredential(env: NodeJS.ProcessEnv): { id: string; token?: unknown } | undefined {
  const key = env.GEMINI_API_KEY?.trim();
  if (key) return { id: `api-key:${createHash("sha256").update(key).digest("hex")}` };
  try {
    const token = readJson(hostAgyOauthTokenPath(env));
    const id = fingerprint(token);
    if (id) return { id, token };
  } catch {
    // Missing or malformed host credentials are unavailable.
  }
}

export function localCredentialId(env: NodeJS.ProcessEnv): string | undefined {
  return readCredential(env)?.id;
}

// A logged-out account fails the adapter preflight before the provider can start.
export function propagateAgyLogout(env: NodeJS.ProcessEnv) {
  if (
    !env.PI_CODING_AGENT_DIR ||
    fs.statSync(hostAgyOauthTokenPath(env), { throwIfNoEntry: false })
  )
    return;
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
