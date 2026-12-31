import { relativeUnder } from "./path-identity.ts";
import { chmodSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

export const expandHome = (value: string, home = homedir()) =>
  value.replace(/^~(?:[\\/](.*))?$/, (_, suffix: string | undefined) => join(home, suffix ?? ""));

/** Host-owned tool installations and account stores, never YAAT instance data.
 * Keep resolution side-effect free: a doctor/probe may have read-only access. */
export function hostPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(),
) {
  const gemini = join(home, ".gemini");
  return {
    piAgent: join(home, ".pi", "agent"),
    gemini,
    codex: env.CODEX_HOME || join(home, ".codex"),
  };
}

export function hostAgyOauthTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(hostPaths(env).gemini, "antigravity-cli", "antigravity-oauth-token");
}

export function hostAgyLastCheckPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(hostPaths(env).gemini, "antigravity-cli", "last_check.timestamp");
}

// npm can unpack the macOS prebuild without its execute bit. Repair it only
// on a shell launch, not during startup or the read-only doctor probe.
export function preparePtyHelper(entry: string): void {
  const root = dirname(dirname(entry));
  for (const dir of ["build/Release", "build/Debug", `prebuilds/darwin-${process.arch}`]) {
    const helper = join(root, dir, "spawn-helper");
    const stat = lstatSync(helper, { throwIfNoEntry: false });
    if (stat?.isFile() && !(stat.mode & 0o100)) chmodSync(helper, stat.mode | 0o100);
  }
}

export function isCodexThreadUuid(thread: unknown): thread is string {
  return typeof thread === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(thread);
}

// thread/start can precede file creation. Bind only the host-relative name here.
// Reject traversal and require a sessions rollout filename matching the thread ID.
export function codexRolloutBinding(thread: string, file: unknown): string | undefined {
  if (
    typeof file !== "string" ||
    !isCodexThreadUuid(thread) ||
    file.split(/[\\/]/).some((part) => part === ".." || part === ".")
  )
    return;
  const rel = isAbsolute(file) ? relativeUnder(hostPaths().codex, file) : file;
  if (!rel) return;
  const portable = rel.split(sep).join("/");
  const match = /^sessions\/(?:\d+\/)*rollout-(?:[\dT-]+-)?([a-f\d-]{36})\.jsonl$/i.exec(portable);
  return match?.[1] === thread ? portable : undefined;
}
