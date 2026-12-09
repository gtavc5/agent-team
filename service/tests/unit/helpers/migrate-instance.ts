import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { it } from "vitest";

export const migrator = resolve(__dirname, "../../../../scripts/ops/migrate-layout.mjs");
// The Windows process inventory has its own 10-second limit before the test can resume.
export function migrationTest(name: string, run: () => Promise<void>) {
  it(
    name,
    { tags: ["offline-migration"], timeout: process.platform === "win32" ? 15_000 : undefined },
    run,
  );
}
export function migrateArgs(base: string, repo: string, action = "--apply", livePid?: number) {
  const args = [migrator, action, "--base-dir", base, "--repo-dir", repo];
  if (process.platform !== "darwin") return args;
  const preload = pathToFileURL(resolve(__dirname, "../fixtures/migration-ps.mjs"));
  if (livePid !== undefined) preload.searchParams.set("pid", String(livePid));
  return ["--import", preload.href, ...args];
}

export function migrateInstance(base: string, repo: string) {
  execFileSync(process.execPath, migrateArgs(base, repo));
}

// Build scratch instances independently of the production layout and permission helpers.
export const read = (path: string) => fs.readFileSync(path, "utf8");

// Preflights must preserve even inode timestamps. A running foreground server may
// change its repo's timestamps, but not its files, modes or symlink targets.
export function inventory(root: string, scope: "repo" | "outside-instance" | "preflight" = "repo") {
  const strict = scope === "preflight";
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  const paths = entries.map(({ parentPath, name }) => join(parentPath, name)).sort();
  return [root, ...paths].flatMap((file) => {
    const name = relative(root, file);
    if (scope === "outside-instance" && name.split(sep)[0] === ".yaat") return [];
    const stat = fs.lstatSync(file, { bigint: true });
    const { mode, ino, uid, mtimeNs, ctimeNs } = stat;
    const bytes = stat.isFile() ? fs.readFileSync(file) : null;
    const data = bytes && !strict ? createHash("sha256").update(bytes).digest("hex") : bytes;
    const value = stat.isSymbolicLink() ? fs.readlinkSync(file) : data;
    return [strict ? [name, mode, value, ino, uid, mtimeNs, ctimeNs] : [name, mode, value]];
  });
}

export const modeOf = (path: string) => fs.lstatSync(path).mode & 0o777;
export const databases = [
  [".agent-team/usage.sqlite", "state/usage.sqlite"],
  [".agent-team/lifecycle.sqlite", "state/lifecycle.sqlite"],
  ["telemetry.db", "state/telemetry.db"],
  [".agent-team/cache/history.db", "cache/history.db"],
  [".agent-team/cache/history-index.db", "cache/history-index.db"],
];

// A single independently specified legacy tree also exercises Git's deny-by-default boundary.
export const legacyFiles = [
  ["push-vapid.json", "state/push/vapid.json", '{ "publicKey": "p", "privateKey": "k" }'],
  ["push-subscriptions.json", "state/push/subscriptions.json", '[ { "endpoint": "keep" } ]'],
  [".agent-team/projects/pr/notes/keep.md", "projects/pr/notes/keep.md", "owner notes"],
  [".agent-team/cache/index.json", "cache/index.json", '{"workspaceIds":["ws"]}'],
  [".agent-team/cache/settings.json", "cache/commands.json", '{"commands":[]}'],
  [".agent-team/usage-pending/fact.json", "state/usage-pending/fact.json", "usage"],
  [
    ".agent-team/lifecycle-overflow/workspace/fact.json",
    "state/lifecycle-pending/workspace/fact.json",
    "lifecycle",
  ],
  [
    ".agent-team/logs/workspace/stream.jsonl",
    "logs/workspaces/workspace/stream.jsonl",
    '{"kind":"message_end"}',
  ],
  [".agent-team/logs/unknown.log", "logs/workspaces/unknown.log", "generic log"],
  [".agent-team/debug/debug.json", "logs/debug/debug.json", "{}\n"],
  [".agent-team/ccpa-proxy-metrics.jsonl", "logs/ccpa-proxy-metrics.jsonl", "current"],
  [".agent-team/ccpa-proxy-metrics.jsonl.1", "logs/ccpa-proxy-metrics.jsonl.1", "previous"],
  ["uploads/image.png", "state/uploads/image.png", Buffer.from([0, 255, 127])],
  ["pi-agent-home/settings.json", "state/pi-home/settings.json", "{}"],
  ["logs/server.err.log", "logs/server.err.log", "known service log"],
] as const;

export function seedFile(path: string, content: string | Buffer, mode = 0o644) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, content, { mode });
  return path;
}
