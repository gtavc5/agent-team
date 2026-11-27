import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { resolveInstanceDir } from "../../src/storage/layout";
import { hostPaths } from "../../src/storage/host-paths";
import { checkoutGitEnv } from "./helpers/checkout-git";
import { databases, legacyFiles, seedFile } from "./helpers/migrate-instance";

it("keeps instance path construction and host tool roots at the storage boundary", () => {
  const root = resolve(__dirname, "../../src");
  const violations: string[] = [];
  for (const file of fs.globSync("**/*.ts", { cwd: root })) {
    const relative = file.replaceAll("\\", "/");
    if (["storage/layout.ts", "storage/host-paths.ts"].includes(relative)) continue;
    const code = fs.readFileSync(join(root, file), "utf8");
    // Check joined instance paths, including multiline calls. Paths within an
    // already-resolved project, upload or host directory are the owner's concern.
    const rules = [
      /\b(?:join|resolve)\(\s*(?:(?:this|options|target|this\.target)\.)?(?:baseDir|dataDir|yaatDir)!?\s*,/g,
      /["'`](?:\.yaat|\.agent-team|\.vscode-server|\.pi|\.codex|\.gemini)(?:["'`]|\/)/g,
      /\b(?:chmodSync|chmod)\(|\b0o(?:600|700)\b/g,
    ];
    for (const rule of rules) {
      for (const hit of code.matchAll(rule)) {
        violations.push(`${relative}:${code.slice(0, hit.index).split("\n").length}: ${hit[0]}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

it("treats an empty base environment value like the shell launcher", () => {
  const cwd = resolve("checkout");
  expect(resolveInstanceDir("", cwd)).toBe(join(cwd, ".yaat"));
});

it("locates host profiles independently of the instance and honors the Codex override", () => {
  const home = resolve("host-home");
  expect(hostPaths({}, home)).toEqual({
    piAgent: join(home, ".pi", "agent"),
    gemini: join(home, ".gemini"),
    acpConversations: join(home, ".gemini", "antigravity-acp", "conversations"),
    codex: join(home, ".codex"),
    vscodeServer: join(home, ".vscode-server"),
  });
  expect(hostPaths({ CODEX_HOME: "custom" }, home).codex).toBe("custom");
});

it("only stages allowlisted source roots; ignores instance data and misplaced artifacts", () => {
  const repo = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "yaat-allowlist-")));
  onTestFinished(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
  const env = checkoutGitEnv(repo);
  const git = (args: string[], cwd = repo) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" });
  expect(git(["ls-files", "-ci", "--exclude-standard"], resolve(__dirname, "../../.."))).toBe("");
  git(["init", "--quiet", "--template="]);
  fs.cpSync(resolve(__dirname, "../../../.gitignore"), join(repo, ".gitignore"));
  const routes = [...databases, ...legacyFiles];
  const runtime = [
    ...routes.map(([, dest]) => dest),
    "config.toml",
    "projects/project/project.json",
    "cache/workspaces/workspace.json",
    "state/telemetry.db-wal",
    "state/telemetry.db-shm",
    "logs/pi-sessions/workspace/session.jsonl",
    "run/deploy.sock",
    "releases/current/server.js",
  ];
  const legacy = [
    ...routes.map(([old]) => old),
    ".agent-team/releases/current/server.js",
    ".yaat-runtime-paths",
    ".cache/history.db",
    ".logs/stream.jsonl",
    "usage-pricing.json",
    "telemetry.db-wal",
    "telemetry.db-shm",
    "pi-sessions/session.jsonl",
    "deploy-control/control.sock",
  ];
  const allowed = [
    "README.md",
    "config.example.toml",
    "scripts/new-script.mjs",
    "service/src/new-source.ts",
    "webview/src/new-source.ts",
  ];
  const denied = [
    ...runtime,
    ...legacy,
    ...runtime.map((name) => `.yaat/${name}`),
    "unknown-secret.txt",
    "new-root/generated.log",
    "service/.yaat/config.toml",
    "webview/public/replay.jsonl",
  ];
  for (const file of [...allowed, ...denied]) seedFile(join(repo, file), "layout sentinel\n");
  git(["add", "--all"]);
  const staged = git(["ls-files", "-z"]).split("\0").filter(Boolean);
  expect(staged.sort()).toEqual([".gitignore", ...allowed].sort());
});
