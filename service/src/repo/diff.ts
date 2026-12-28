import { execFile } from "child_process";
import { hiddenConsoleOptions } from "../storage/hidden-console";
import * as fs from "fs";
import * as path from "path";

// A branch's changes against where it left its base branch, the working
// tree included: what a review of it would show, before it is even
// committed. The base is the pull request's, else the remote's default
// branch; without one, the changes not yet committed.

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

export interface ChangedFile {
  // From the repository's top folder.
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  // Lines; null for a binary file.
  added: number | null;
  removed: number | null;
}

export interface Changes {
  // The repository (or worktree) folder.
  top: string;
  branch: string | null;
  base: string | null;
  // What the files are compared with: a commit, or HEAD without a base.
  against: string;
  files: ChangedFile[];
  truncated: boolean;
}

export interface LocalChanges {
  top: string;
  branch: string | null;
  mode: "local";
  staged: ChangedFile[];
  unstaged: ChangedFile[];
  untracked: ChangedFile[];
  truncated: boolean;
}

export interface FileDiff {
  path: string;
  // Unified, from its first hunk.
  diff: string;
  binary: boolean;
  truncated: boolean;
}

export class NotARepository extends Error {
  constructor(dir: string) {
    super(`Not in a git repository: ${dir}`);
  }
}

const MAX_FILES = 2000;
const MAX_DIFF = 2 * 1024 * 1024;
// A repository with no commit yet is compared with nothing.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// stdout, also for the exit codes in `ok` (git diff --no-index exits 1 when
// the files differ); null when git fails.
function git(cwd: string, args: string[], ok: number[] = []): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf-8",
        timeout: 15_000,
        maxBuffer: 64 * 1024 * 1024,
        ...hiddenConsoleOptions,
      },
      (err, stdout) => {
        if (!err) resolve(stdout);
        else resolve(typeof err.code === "number" && ok.includes(err.code) ? stdout : null);
      },
    );
  });
}

const verify = async (top: string, ref: string) =>
  (await git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) !== null;

async function baseOf(top: string, prBase?: string | null): Promise<string | null> {
  const remoteHead = (
    await git(top, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
  )?.trim();
  const candidates = [
    prBase && `origin/${prBase}`,
    prBase,
    remoteHead,
    "origin/main",
    "origin/master",
    "main",
    "master",
  ].filter((c): c is string => !!c);
  for (const c of candidates) if (await verify(top, c)) return c;
  return null;
}

// `git diff --name-status -z`: a status, then one path, two for a rename.
function parseNameStatus(out: string, stats: ReturnType<typeof parseNumstat>): ChangedFile[] {
  const parts = out.split("\0");
  const files: ChangedFile[] = [];
  for (let i = 0; i < parts.length - 1;) {
    const code = parts[i++];
    let status: ChangeStatus = "modified";
    let oldPath: string | undefined;
    if (code.startsWith("R")) {
      status = "renamed";
      oldPath = parts[i++];
    } else if (code.startsWith("C")) {
      status = "added";
      i++;
    } else if (code === "A") status = "added";
    else if (code === "D") status = "deleted";
    const p = parts[i++];
    const counts = stats.get(p) ?? { added: null, removed: null };
    files.push({ path: p, ...(status === "renamed" && { oldPath }), status, ...counts });
  }
  return files;
}

// `git diff --numstat -z`: "added\tremoved\tpath", or for a rename
// "added\tremoved\t" then the two paths; "-" for a binary file.
function parseNumstat(out: string): Map<string, { added: number | null; removed: number | null }> {
  const parts = out.split("\0");
  const stats = new Map<string, { added: number | null; removed: number | null }>();
  for (let i = 0; i < parts.length - 1;) {
    const [a, r, ...name] = parts[i++].split("\t");
    const p = name.join("\t");
    const target = p === "" ? (i++, parts[i++]) : p;
    stats.set(target, {
      added: a === "-" ? null : Number(a),
      removed: r === "-" ? null : Number(r),
    });
  }
  return stats;
}

// Lines of a file not in git yet; 1 for symlinks (git stores the link target
// as a single line), null when binary or huge. Async so large untracked trees
// do not block the event loop.
async function lineCount(file: string): Promise<number | null> {
  try {
    const stat = await fs.promises.lstat(file);
    if (stat.isSymbolicLink()) return 1;
    if (!stat.isFile() || stat.size > MAX_DIFF) return null;
    const data = await fs.promises.readFile(file);
    if (data.includes(0)) return null;
    const text = data.toString("utf-8");
    return text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
  } catch {
    return null;
  }
}

async function mapBounded<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

export async function changes(dir: string, prBase?: string | null): Promise<Changes> {
  const top = (await git(dir, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!top) throw new NotARepository(dir);
  // Detached: none. Named even before the first commit.
  const branch = (await git(top, ["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim() || null;
  const base = await baseOf(top, prBase);
  const fork = base ? (await git(top, ["merge-base", base, "HEAD"]))?.trim() : null;
  const against = fork || ((await verify(top, "HEAD")) ? "HEAD" : EMPTY_TREE);
  const [names, nums, others] = await Promise.all([
    git(top, ["diff", "--name-status", "-z", "-M", against]),
    git(top, ["diff", "--numstat", "-z", "-M", against]),
    git(top, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  if (names === null || nums === null || others === null) throw new Error("git diff failed");
  const tracked = parseNameStatus(names, parseNumstat(nums));
  const untrackedPaths = others.split("\0").filter(Boolean);
  const combined: ChangedFile[] = [
    ...tracked,
    ...untrackedPaths.map((p): ChangedFile => ({
      path: p,
      status: "untracked",
      added: null,
      removed: 0,
    })),
  ];
  combined.sort((a, b) => a.path.localeCompare(b.path));
  const truncated = combined.length > MAX_FILES;
  const bounded = combined.slice(0, MAX_FILES);
  const files = await mapBounded(bounded, 16, async (f) =>
    f.status === "untracked" ? { ...f, added: await lineCount(path.join(top, f.path)) } : f,
  );
  return {
    top,
    branch,
    base: fork ? base : null,
    against,
    files,
    truncated,
  };
}

function nthSpaceTail(record: string, spaces: number): string {
  let idx = -1;
  for (let n = 0; n < spaces; n++) {
    idx = record.indexOf(" ", idx + 1);
    if (idx < 0) return "";
  }
  return record.slice(idx + 1);
}

function statusFromChar(ch: string): ChangeStatus {
  if (ch === "A" || ch === "C") return "added";
  if (ch === "D") return "deleted";
  if (ch === "R") return "renamed";
  return "modified";
}

export async function localChanges(dir: string): Promise<LocalChanges> {
  const top = (await git(dir, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!top) throw new NotARepository(dir);
  // Detached: none. Named even before the first commit.
  const branch = (await git(top, ["symbolic-ref", "--quiet", "--short", "HEAD"]))?.trim() || null;

  const [status, stagedNum, unstagedNum] = await Promise.all([
    git(top, [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "-z",
      "-M",
      "--untracked-files=all",
    ]),
    git(top, ["diff", "--cached", "--numstat", "-z", "-M"]),
    git(top, ["diff", "--numstat", "-z", "-M"]),
  ]);
  if (status === null || stagedNum === null || unstagedNum === null)
    throw new Error("git could not list local changes");
  const stagedStats = parseNumstat(stagedNum);
  const unstagedStats = parseNumstat(unstagedNum);
  const stagedAll: ChangedFile[] = [],
    unstagedAll: ChangedFile[] = [],
    untrackedAll: ChangedFile[] = [];
  const parts = status.split("\0");
  for (let i = 0; i < parts.length;) {
    const record = parts[i++];
    const tag = record[0];
    if (tag === "?") {
      untrackedAll.push({ path: record.slice(2), status: "untracked", added: null, removed: 0 });
      continue;
    }
    if (tag !== "1" && tag !== "2" && tag !== "u") continue;
    // v2 has eight fields before a path, nine for a rename, ten for an unmerged entry.
    const p = nthSpaceTail(record, tag === "1" ? 8 : tag === "2" ? 9 : 10);
    const oldPath = tag === "2" ? parts[i++] : undefined;
    const [x, y] = record.slice(2, 4);
    if (tag !== "u" && x !== ".")
      stagedAll.push({
        path: p,
        status: statusFromChar(x),
        ...(x === "R" && { oldPath }),
        ...(stagedStats.get(p) ?? { added: 0, removed: 0 }),
      });
    if (y !== ".")
      unstagedAll.push({
        path: p,
        status: tag === "u" ? "modified" : statusFromChar(y),
        ...(y === "R" && { oldPath }),
        ...(unstagedStats.get(p) ?? { added: 0, removed: 0 }),
      });
  }
  const total = stagedAll.length + unstagedAll.length + untrackedAll.length;
  let remaining = MAX_FILES;
  const take = (list: ChangedFile[]) => {
    const out = list.slice(0, remaining);
    remaining = Math.max(0, remaining - out.length);
    return out;
  };

  const staged = take(stagedAll);
  const unstaged = take(unstagedAll);
  const untrackedBounded = take(untrackedAll);
  const untracked = await mapBounded(untrackedBounded, 16, async (f) => ({
    ...f,
    added: await lineCount(path.join(top, f.path)),
    removed: 0,
  }));

  return {
    top,
    branch,
    mode: "local",
    staged,
    unstaged,
    untracked,
    truncated: total > MAX_FILES,
  };
}

// A path in the repository as the list gave it: relative, never out of it.
function checkPath(p: string): string {
  const n = path.posix.normalize(p.split(path.sep).join("/"));
  if (!p || path.isAbsolute(p) || n.startsWith("../") || n === ".." || p.startsWith("-")) {
    throw new Error(`Not a path in the repository: ${p}`);
  }
  return n;
}

export async function fileDiff(
  dir: string,
  file: { path: string; oldPath?: string; untracked?: boolean },
  against: string,
  scope = "branch",
): Promise<FileDiff> {
  if (scope !== "branch" && scope !== "staged" && scope !== "unstaged" && scope !== "untracked")
    throw new Error("Invalid diff scope");
  if (scope === "branch" && !/^([0-9a-f]{7,40}|HEAD)$/.test(against))
    throw new Error(`Not a commit: ${against}`);
  const top = (await git(dir, ["rev-parse", "--show-toplevel"]))?.trim();
  if (!top) throw new NotARepository(dir);
  const p = checkPath(file.path);
  const out =
    scope === "untracked" || (scope === "branch" && file.untracked)
      ? await git(top, ["diff", "--no-index", "--no-color", "--", "/dev/null", p], [1])
      : await git(top, [
          "--literal-pathspecs",
          "diff",
          "--no-color",
          "--no-ext-diff",
          "-M",
          ...(scope === "staged" ? ["--cached"] : scope === "branch" ? [against] : []),
          "--",
          ...(file.oldPath ? [checkPath(file.oldPath)] : []),
          p,
        ]);
  if (out === null) throw new Error(`git could not compare ${p}`);
  const at = out.search(/^@{2,} /m);
  const binary = at < 0 && /^Binary files /m.test(out);
  const diff = at < 0 ? "" : out.slice(at);
  return {
    path: p,
    diff: diff.slice(0, MAX_DIFF),
    binary,
    truncated: diff.length > MAX_DIFF,
  };
}
