import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { resolveInstanceDir } from "../../src/storage/layout";
import { hostPaths } from "../../src/storage/host-paths";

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
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: repo,
    USERPROFILE: repo,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(repo, "gitconfig"),
  };
  const ignoredTracked = execFileSync("git", ["ls-files", "-ci", "--exclude-standard"], {
    cwd: resolve(__dirname, "../../.."),
    env,
    encoding: "utf8",
  });
  expect(ignoredTracked).toBe("");
  execFileSync("git", ["init", "--quiet", "--template="], { cwd: repo, env });
  fs.cpSync(resolve(__dirname, "../../../.gitignore"), join(repo, ".gitignore"));
  const runtime = [
    "config.toml",
    "projects/project/project.json",
    "cache/history.db",
    "cache/history-index.db",
    "cache/commands.json",
    "cache/index.json",
    "cache/workspaces/workspace.json",
    "state/usage.sqlite",
    "state/usage-pending/fact.json",
    "state/lifecycle.sqlite",
    "state/lifecycle-pending/workspace/fact.json",
    "state/telemetry.db",
    "state/telemetry.db-wal",
    "state/telemetry.db-shm",
    "state/push/vapid.json",
    "state/push/subscriptions.json",
    "state/uploads/image.png",
    "state/pi-home/settings.json",
    "logs/pi-sessions/workspace/session.jsonl",
    "logs/workspaces/workspace/stream.jsonl",
    "logs/debug/debug.json",
    "logs/ccpa-proxy-metrics.jsonl",
    "run/deploy.sock",
    "releases/current/server.js",
  ];
  const legacy = [
    ".agent-team/cache/history.db",
    ".agent-team/releases/current/server.js",
    ".yaat-runtime-paths",
    ".cache/history.db",
    ".logs/stream.jsonl",
    "usage-pricing.json",
    "telemetry.db",
    "telemetry.db-wal",
    "telemetry.db-shm",
    "push-vapid.json",
    "push-subscriptions.json",
    "uploads/image.png",
    "pi-agent-home/settings.json",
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
  for (const file of [...allowed, ...denied]) {
    const path = join(repo, file);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, "layout sentinel\n");
  }
  execFileSync("git", ["add", "--all"], { cwd: repo, env });
  const staged = execFileSync("git", ["ls-files", "-z"], { cwd: repo, env, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  expect(staged.sort()).toEqual([".gitignore", ...allowed].sort());
});
