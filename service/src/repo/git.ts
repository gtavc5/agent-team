import { execFile, execFileSync } from "child_process";
import { hiddenConsoleOptions } from "../storage/hidden-console";
import * as path from "path";

// Branch/PR lookups run on a timer across every live workspace folder, so
// they must never block the event loop and must tolerate failures quietly.

import type { CheckState, GitInfo, PrInfo, PrState } from "../../../shared/workspace-types";
export type { CheckState, GitInfo, PrInfo, PrState };

function run(cmd: string, args: string[], cwd: string, timeout: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        encoding: "utf-8",
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        ...hiddenConsoleOptions,
      },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}

// `git status --porcelain=v2 --branch` in one call: branch, ahead/behind and
// the working-tree entries.
export function parseGitStatus(text: string): GitInfo {
  const info: GitInfo = { branch: null, dirty: 0, ahead: 0, behind: 0 };
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length).trim();
      info.branch = head === "(detached)" ? "HEAD" : head;
    } else if (line.startsWith("# branch.ab ")) {
      const m = line.match(/\+(\d+) -(\d+)/);
      if (m) {
        info.ahead = Number(m[1]);
        info.behind = Number(m[2]);
      }
    } else if (!line.startsWith("#")) {
      info.dirty++;
    }
  }
  return info;
}

export async function gitStatus(cwd: string): Promise<GitInfo | null> {
  // Polling must not refresh the index or contend with the user's Git commands.
  const out = await run(
    "git",
    ["--no-optional-locks", "status", "--porcelain=v2", "--branch"],
    cwd,
    4000,
  );
  return out === null ? null : parseGitStatus(out);
}

// The repository's worktrees, main checkout first; just `root` when git
// cannot tell.
export function parseWorktrees(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length));
}

// The main checkout a folder belongs to: a git worktree's is the repository
// it was added to; a folder outside git is its own.
export function repositoryRoot(cwd: string): string {
  try {
    const common = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        encoding: "utf-8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
        ...hiddenConsoleOptions,
      },
    ).trim();
    return path.basename(common) === ".git" ? path.normalize(path.dirname(common)) : cwd;
  } catch {
    return cwd;
  }
}

export async function gitWorktrees(root: string): Promise<string[]> {
  const out = await run("git", ["worktree", "list", "--porcelain"], root, 5000);
  const paths = out === null ? [] : parseWorktrees(out);
  return paths.length ? paths.map((p) => path.normalize(p)) : [root];
}

// Full HEAD SHA captured synchronously at code_blind dispatch; undefined outside git.
export function gitHeadFullSync(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--verify", "HEAD"], {
      encoding: "utf-8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

// The commit a folder is at, abbreviated; undefined outside git.
export async function gitHead(cwd: string): Promise<string | undefined> {
  const out = await run("git", ["rev-parse", "--short=9", "HEAD"], cwd, 4000);
  return out?.trim() || undefined;
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_REVIEW_DIFF_CHARS = 10_000;
const MAX_REVIEW_STAT_CHARS = 2_000;
const MAX_RANGE_DIFF_CHARS = 4_000;

function trimReviewOutput(text: string, limit: number): string {
  const clean = text.trimEnd();
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}\n…[truncated]`;
}

export type GitReviewSnapshotResult =
  | {
      ok: true;
      cwd: string;
      baseSha: string;
      headSha: string;
      previousHeadSha?: string;
      rebased?: boolean;
      diffStat?: string;
      diffExcerpt?: string;
    }
  | { ok: false; error: string };

// Captures the committed Git candidate for a host-routed `code_blind` review.
// Runs outside the project commit lock so slow git calls never stall other work.
export async function gitReviewSnapshot(
  cwd: string,
  previousHeadSha?: string,
  previousBaseSha?: string,
): Promise<GitReviewSnapshotResult> {
  const head = (await run("git", ["rev-parse", "--verify", "HEAD"], cwd, 5000))?.trim();
  if (!head) {
    return {
      ok: false,
      error: "code_blind review requires a Git repository with at least one commit.",
    };
  }
  const porcelain = await run(
    "git",
    [
      "--no-optional-locks",
      "status",
      "--porcelain",
      "--untracked-files=no",
      "--ignore-submodules=untracked",
    ],
    cwd,
    5000,
  );
  if (porcelain === null) {
    return { ok: false, error: "Could not inspect Git working tree status for code_blind review." };
  }
  if (porcelain.trim().length > 0) {
    return {
      ok: false,
      error:
        "Working tree has uncommitted changes to tracked files; commit or clean them before finish_task in code_blind review mode.",
    };
  }
  let baseSha: string | undefined;
  if (
    previousBaseSha &&
    previousBaseSha !== EMPTY_TREE &&
    (await run("git", ["merge-base", "--is-ancestor", previousBaseSha, head], cwd, 4000)) !== null
  ) {
    // Preserve dispatchBase even when equal to HEAD so zero-commit deliveries
    // produce an empty range instead of substituting an unrelated prior commit.
    baseSha = previousBaseSha;
  }
  if (!baseSha) {
    const remoteHead = (
      await run(
        "git",
        ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        cwd,
        4000,
      )
    )?.trim();
    const baseCandidates = [remoteHead, "origin/main", "origin/master", "main", "master"].filter(
      (c): c is string => !!c,
    );
    for (const ref of baseCandidates) {
      if (
        (await run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd, 4000)) ===
        null
      )
        continue;
      const rawMergeBase = await run("git", ["merge-base", ref, head], cwd, 4000);
      const mergeBase = rawMergeBase?.trim();
      if (mergeBase && mergeBase !== head) {
        baseSha = mergeBase;
        break;
      }
    }
  }
  if (!baseSha) {
    baseSha =
      (await run("git", ["rev-parse", "--verify", "--quiet", "HEAD~1"], cwd, 4000))?.trim() ||
      EMPTY_TREE;
  }

  let rebased = false;
  let range = `${baseSha}..${head}`;
  let rangeDiffText: string | undefined;
  if (previousHeadSha) {
    const ancestor =
      (await run("git", ["merge-base", "--is-ancestor", previousHeadSha, head], cwd, 4000)) !==
      null;
    if (ancestor) {
      range = `${previousHeadSha}..${head}`;
    } else {
      rebased = true;
      range = `${baseSha}..${head}`;
      if (previousBaseSha && previousBaseSha !== EMPTY_TREE) {
        const rd = await run(
          "git",
          ["range-diff", `${previousBaseSha}..${previousHeadSha}`, `${baseSha}..${head}`],
          cwd,
          5000,
        );
        if (rd?.trim()) rangeDiffText = trimReviewOutput(rd, MAX_RANGE_DIFF_CHARS);
      }
    }
  }

  const stat = await run("git", ["diff", "--stat", range], cwd, 5000);
  const diff = await run("git", ["diff", range], cwd, 5000);
  const parts: string[] = [];
  if (rangeDiffText) parts.push(`git range-diff:\n${rangeDiffText}`);
  if (diff?.trim()) parts.push(trimReviewOutput(diff, MAX_REVIEW_DIFF_CHARS));
  else parts.push("(no diff in commit range)");

  return {
    ok: true,
    cwd,
    baseSha,
    headSha: head,
    ...(previousHeadSha && { previousHeadSha }),
    ...(rebased && { rebased: true }),
    ...(stat?.trim() && { diffStat: trimReviewOutput(stat, MAX_REVIEW_STAT_CHARS) }),
    diffExcerpt: parts.join("\n\n"),
  };
}

// How many commits HEAD has that `commit` does not; undefined when the
// commit is not in HEAD's history (another branch's, rewritten, unknown).
export async function gitCommitsSince(cwd: string, commit: string): Promise<number | undefined> {
  if ((await run("git", ["merge-base", "--is-ancestor", commit, "HEAD"], cwd, 5000)) === null) {
    return undefined;
  }
  const out = await run("git", ["rev-list", "--count", `${commit}..HEAD`], cwd, 5000);
  return out === null ? undefined : Number(out.trim());
}

export function gitBranch(cwd: string): Promise<string | null> {
  return gitStatus(cwd).then((s) => s?.branch ?? null);
}

const text = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

// gh's statusCheckRollup is a list of check runs / status contexts; fold it.
export function parsePrJson(raw: unknown): PrInfo | null {
  const d = raw as Record<string, unknown> | null;
  if (!d || typeof d.url !== "string") return null;
  const stateRaw = text(d.state, "OPEN").toUpperCase();
  const state: PrState =
    stateRaw === "MERGED" ? "merged" : stateRaw === "CLOSED" ? "closed" : "open";
  let checks: CheckState | null = null;
  const rollup = d.statusCheckRollup as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(rollup) && rollup.length > 0) {
    checks = "success";
    for (const c of rollup) {
      const conclusion = text(c.conclusion ?? c.state).toUpperCase();
      const status = text(c.status).toUpperCase();
      if (
        [
          "FAILURE",
          "ERROR",
          "TIMED_OUT",
          "CANCELLED",
          "ACTION_REQUIRED",
          "STARTUP_FAILURE",
        ].includes(conclusion)
      ) {
        checks = "failure";
        break;
      }
      const finished =
        status === "COMPLETED" || ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion);
      if (!finished) checks = "pending";
    }
  }
  return {
    number: Number(d.number ?? 0),
    url: d.url,
    title: text(d.title),
    state,
    draft: !!d.isDraft,
    checks,
    base: typeof d.baseRefName === "string" ? d.baseRefName : null,
  };
}

export async function getPrInfo(cwd: string, branch: string | null): Promise<PrInfo | null> {
  if (!branch || branch === "main" || branch === "master" || branch === "HEAD") return null;
  const out = await run(
    "gh",
    [
      "pr",
      "view",
      branch,
      "--json",
      "number,url,title,state,isDraft,statusCheckRollup,baseRefName",
    ],
    cwd,
    10000,
  );
  if (!out?.trim()) return null;
  try {
    return parsePrJson(JSON.parse(out));
  } catch {
    return null;
  }
}
