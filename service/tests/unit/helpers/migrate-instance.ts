import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { it } from "vitest";

export const migrator = resolve(__dirname, "../../../../scripts/migrate-layout.mjs");
// The Windows process inventory has its own 10-second limit before the test can resume.
export function migrationTest(name: string, run: () => Promise<void>) {
  it(
    name,
    { tags: ["offline-migration"], timeout: process.platform === "win32" ? 15_000 : undefined },
    run,
  );
}
export function migrateArgs(base: string, repo: string, action = "--apply") {
  return [migrator, action, "--base-dir", base, "--repo-dir", repo];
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
  const result = [];
  for (const path of [root, ...paths]) {
    const name = relative(root, path);
    if (scope === "outside-instance" && name.split(sep)[0] === ".yaat") continue;
    const stat = fs.lstatSync(path, { bigint: true });
    const { mode, ino, uid, mtimeNs, ctimeNs } = stat;
    let data: string | Buffer | null = null;
    if (stat.isFile()) {
      const bytes = fs.readFileSync(path);
      data = strict ? bytes : createHash("sha256").update(bytes).digest("hex");
    } else if (stat.isSymbolicLink()) data = fs.readlinkSync(path);
    result.push(strict ? [name, mode, data, ino, uid, mtimeNs, ctimeNs] : [name, mode, data]);
  }
  return result;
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
