import { sameStatIdentity } from "../../src/storage/path-identity";
import { testDirectory } from "./helpers/temp-directory";
import { readRegularUnderRoot } from "../../src/storage/regular";
import { resolveWorkspacePath, ensureProjectDir } from "../../src/repo/dirs";
import { readNote, writeNote } from "../../src/project/notes";
import { absolutePath } from "../../../scripts/ops/paths";
import { Workspace } from "../../src/workspace/workspace";
import { HostRegistry } from "../../src/session/host";
import { closeHistory, historyOf } from "../../src/workspace/state";

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  acpProfileLayout,
  ensurePrivateDir,
  removePrivateDirectory,
  resolveInstanceDir,
  yaatLayout,
} from "../../src/storage/layout";
import {
  codexRolloutBinding,
  hostAgyOauthTokenPath,
  hostPaths,
} from "../../src/storage/host-paths";
import { checkoutGitEnv } from "./helpers/checkout-git";
import { seedFile } from "./helpers/fs-test";

it("keeps instance path construction and host tool roots at the storage boundary", () => {
  const root = resolve(__dirname, "../../src");
  const violations: string[] = [];
  for (const file of fs.globSync("**/*.ts", { cwd: root })) {
    const relative = file.replaceAll("\\", "/");
    if (["storage/layout.ts", "storage/host-paths.ts"].includes(relative)) continue;
    const code = fs.readFileSync(join(root, file), "utf8");
    const rules = [
      /\b(?:join|resolve)\(\s*(?:(?:this|options|target|this\.target)\.)?(?:baseDir|dataDir|yaatDir)!?\s*,/g,
      /["'`](?:\.yaat|\.agent-team|\.pi|\.codex|\.gemini)(?:["'`]|\/)/g,
      /\b(?:chmodSync|chmod)\(|\b0o(?:600|700)\b/g,
    ];
    for (const rule of rules)
      for (const hit of code.matchAll(rule))
        violations.push(`${relative}:${code.slice(0, hit.index).split("\n").length}: ${hit[0]}`);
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
    codex: join(home, ".codex"),
  });
  expect(hostPaths({ CODEX_HOME: "custom" }, home).codex).toBe("custom");
});

it("resolves the host agy token independently from the private ACP home and Pi registry", () => {
  const home = resolve("host-home");
  const env = { HOME: home, USERPROFILE: home, GEMINI_HOME: resolve("ignored-gemini-home") };
  expect(hostAgyOauthTokenPath(env)).toBe(
    join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
  );
  const instance = yaatLayout(resolve("instance"));
  const profile = acpProfileLayout(instance.piHomeDir);
  expect(instance.acpGeminiDir).toBe(join(instance.stateDir, "acp-home"));
  expect(profile.acpGeminiDir).toBe(instance.acpGeminiDir);
  expect(instance.acpSessionRegistry).toBe(
    join(instance.piHomeDir, "antigravity-acp-provider", "sessions.json"),
  );
  expect(profile.acpSessionRegistry).toBe(instance.acpSessionRegistry);
  expect(instance.acpBrainDir).toBe(join(instance.acpGeminiDir, "antigravity-acp", "brain"));
  expect(profile.acpBrainDir).toBe(instance.acpBrainDir);
  const root = resolve("instance");
  expect(() => removePrivateDirectory(root, root)).toThrow(/outside/);
  expect(() => removePrivateDirectory(`${root}/../other`, root)).toThrow(/Invalid path/);
});

it("only stages allowlisted source roots; ignores instance data and misplaced artifacts", () => {
  const repo = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "yaat-allowlist-")));
  onTestFinished(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
  const env = checkoutGitEnv(repo);
  const git = (args: string[], cwd = repo) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" });
  const checkout = resolve(__dirname, "../../..");
  // An unstaged deletion can still appear in the index during an allowlist change.
  const deleted = new Set(git(["ls-files", "--deleted", "-z"], checkout).split("\0"));
  const ignored = git(["ls-files", "-ci", "--exclude-standard", "-z"], checkout).split("\0");
  expect(ignored.filter((file) => !deleted.has(file))).toEqual([]);
  git(["init", "--quiet", "--template="]);
  fs.cpSync(resolve(__dirname, "../../../.gitignore"), join(repo, ".gitignore"));
  const routes = [
    [".agent-team/usage.sqlite", "state/usage.sqlite"],
    [".agent-team/lifecycle.sqlite", "state/lifecycle.sqlite"],
    ["telemetry.db", "state/telemetry.db"],
    [".agent-team/cache/history.db", "cache/history.db"],
    [".agent-team/cache/history-index.db", "cache/history-index.db"],
    ["push-vapid.json", "state/push/vapid.json"],
    ["push-subscriptions.json", "state/push/subscriptions.json"],
    [".agent-team/projects/pr/notes/keep.md", "projects/pr/notes/keep.md"],
    [".agent-team/cache/index.json", "cache/index.json"],
    [".agent-team/usage-pending/fact.json", "state/usage-pending/fact.json"],
    [
      ".agent-team/lifecycle-overflow/workspace/fact.json",
      "state/lifecycle-pending/workspace/fact.json",
    ],
    [".agent-team/debug/debug.json", "logs/debug/debug.json"],
    [".agent-team/ccpa-proxy-metrics.jsonl", "logs/ccpa-proxy-metrics.jsonl"],
    [".agent-team/ccpa-proxy-metrics.jsonl.1", "logs/ccpa-proxy-metrics.jsonl.1"],
    ["uploads/image.png", "state/uploads/image.png"],
    ["pi-agent-home/settings.json", "state/pi-home/settings.json"],
    ["logs/server.err.log", "logs/server.err.log"],
  ] as const;
  const current = `config.toml projects/project/project.json cache/workspaces/workspace.json
    state/telemetry.db-wal state/telemetry.db-shm logs/pi-sessions/ws/session.jsonl
    run/deploy.sock releases/current/server.js`.split(/\s+/);
  const stale = `.agent-team/releases/current/server.js .yaat-runtime-paths .cache/history.db
    .logs/stream.jsonl usage-pricing.json telemetry.db-wal telemetry.db-shm
    pi-sessions/session.jsonl deploy-control/control.sock
    .agent-team/logs/workspace/stream.jsonl logs/workspaces/workspace/stream.jsonl
    .agent-team/logs/unknown.log logs/workspaces/unknown.log`.split(/\s+/);
  const allowed =
    `README.md .oxlintrc.json config.example.toml scripts/new-script.mjs service/src/new-source.ts
    webview/src/new-source.ts`.split(/\s+/);
  const runtime = [...routes.map(([, dest]) => dest), ...current];
  const misplaced = [
    "unknown-secret.txt",
    "new-root/generated.log",
    "service/.yaat/config.toml",
    "webview/public/replay.jsonl",
  ];
  const denied = [...runtime, ...runtime.map((name) => `.yaat/${name}`), ...stale, ...misplaced];
  for (const file of [...allowed, ...denied, ...routes.map(([old]) => old)])
    seedFile(join(repo, file), "layout sentinel\n");
  git(["add", "--all"]);
  const staged = git(["ls-files", "-z"]).split("\0").filter(Boolean);
  expect(staged.sort()).toEqual([".gitignore", ...allowed].sort());
});

it("uses the volume's spelling for workspace, project, private storage and host boundaries", () => {
  const base = fs.realpathSync.native(testDirectory("yaat-case-"));
  const root = join(base, "Projects");
  const alias = join(base, "projects");
  fs.mkdirSync(root);
  const insensitive = fs.existsSync(alias);
  expect(resolveWorkspacePath(alias)).toBe(insensitive ? root : null);
  const thread = "11111111-1111-1111-1111-111111111111";
  const rollout = join(root, "sessions", `rollout-${thread}.jsonl`);
  const prev = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = alias;
    expect(codexRolloutBinding(thread, rollout)).toBe(
      insensitive ? `sessions/rollout-${thread}.jsonl` : undefined,
    );
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
  }
  if (!insensitive) fs.mkdirSync(alias);
  const saved = insensitive ? alias : root;
  expect(absolutePath(join(saved, "future", "worktree"))).toBe(join(root, "future", "worktree"));
  expect(ensureProjectDir(join(saved, "created"))).toEqual({
    path: join(root, "created"),
    created: true,
  });
  const registry = new HostRegistry();
  const workspace = new Workspace("stored", "stored", "project", "local", root, registry);
  const state = { ...workspace.getState(), cwd: saved, normalizedCwd: saved };
  expect(Workspace.fromState(state, registry).getState()).toMatchObject({
    cwd: root,
    normalizedCwd: root,
  });
  try {
    expect(historyOf(saved)).toBe(historyOf(root));
  } finally {
    closeHistory(saved);
    closeHistory(root);
  }
  const dir = join(root, "Notes");
  ensurePrivateDir(dir, saved);
  writeNote(dir, "case", "note");
  expect(readNote(insensitive ? join(saved, "notes") : dir, "case").content).toBe("note");
  const read = (parent: string) =>
    readRegularUnderRoot(parent, join(dir, "case.md"), (fd) => fs.readFileSync(fd, "utf8"));
  expect(read(saved)).toBe("note");
  if (!insensitive) expect(() => read(alias)).toThrow(/escapes/);
  fs.symlinkSync(dir, join(root, "link"), "junction");
  expect(() => readRegularUnderRoot(saved, join(root, "link", "case.md"), () => {})).toThrow();
});

it("requires corroborating metadata when Windows omits a volume serial", () => {
  const fd = { dev: 9n, ino: 1n, size: 2n, mtimeNs: 3n };
  const file = { ...fd, dev: 0n };
  expect(sameStatIdentity(file, fd, "win32")).toBe(true);
  expect(sameStatIdentity(fd, file, "win32")).toBe(true);
  expect(sameStatIdentity(file, fd, "linux")).toBe(false);
  for (const field of ["ino", "size", "mtimeNs", "dev"])
    expect(sameStatIdentity({ ...file, [field]: 99n }, fd, "win32")).toBe(false);
  expect(sameStatIdentity({ ...file, ino: 0n }, { ...fd, ino: 0n }, "win32")).toBe(false);
  expect(sameStatIdentity(fd, { ...fd, size: 4n }, "win32")).toBe(true);
});
