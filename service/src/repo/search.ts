import { execFile, spawn } from "node:child_process";
import { hiddenConsoleOptions } from "../storage/hidden-console";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import {
  excludesMatch,
  type ParsedSearchQuery,
  scoreFileClauses,
} from "../../../shared/search-query";

const exec = promisify(execFile);

export async function searchRoot(cwd: string, signal: AbortSignal): Promise<string> {
  // Use the same common Git directory for linked worktrees, without blocking
  // the socket loop on a synchronous git invocation per project per keystroke.
  const { stdout } = await exec(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd, signal, timeout: 2000, ...hiddenConsoleOptions },
  );
  return realpath(stdout.trim());
}

export interface RepoHit {
  kind: "file" | "code";
  path: string;
  line?: number;
  snippet: string;
}

async function source(
  cwd: string,
  clauses: readonly (readonly string[])[],
  excludes: readonly string[],
  signal: AbortSignal,
  limit: number,
  fallback = false,
): Promise<RepoHit[]> {
  // Match any positive term so path+content conjunctions (e.g. "alpha beta" where
  // "alpha" is in the filename and "beta" is in the line) work in any word order.
  const anchors = [...new Set(clauses.flat().filter((t): t is string => !!t))];
  if (anchors.length === 0) return [];
  const patternArgs = anchors.flatMap((a) => ["-e", a]);
  const hits: RepoHit[] = [];
  const args = fallback
    ? // Match `rg` and `git ls-files --cached --others --exclude-standard`: include
      // untracked non-ignored files (honors .gitignore by default).
      ["grep", "--untracked", "-n", "-I", "-i", "-F", "-z", ...patternArgs, "--"]
    : [
        "--no-config",
        "--sort",
        "path",
        "--null",
        "--line-number",
        "--with-filename",
        "--fixed-strings",
        "--ignore-case",
        ...patternArgs,
        ".",
      ];
  const proc = spawn(fallback ? "git" : "rg", args, {
    cwd,
    signal,
    timeout: 3000,
    ...hiddenConsoleOptions,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let missing = false;
  proc.on("error", (e: NodeJS.ErrnoException) => {
    missing = e.code === "ENOENT";
  });
  // Minified bundles can be a single enormous line. Bound the decoded record
  // before building lowercase copies, then resume at the next match.
  const maxRecord = 1_048_576;
  let skipping = false;
  let buffer = "";
  try {
    for await (const block of proc.stdout.setEncoding("utf8")) {
      buffer += block;
      for (;;) {
        const nul = skipping ? -1 : buffer.indexOf("\0");
        const end = buffer.indexOf("\n", nul + 1);
        if ((!skipping && nul < 0) || end < 0) {
          if (skipping || buffer.length > maxRecord) {
            skipping = true;
            buffer = "";
          }
          break;
        }
        if (skipping || end > maxRecord) {
          skipping = false;
          buffer = buffer.slice(end + 1);
          continue;
        }
        const filePath = buffer.slice(0, nul).replace(/^\.([/\\])/, "");
        const record = buffer.slice(nul + 1, end);
        const match = /^(\d+)[:\0]/.exec(record);
        buffer = buffer.slice(end + 1);
        if (!match) continue;
        const fullLine = record.slice(match[0].length).replace(/\r$/, "");
        const combined = `${filePath}\n${fullLine}`;
        // Evaluate exclusions and conjunctions on the full unclipped line before counting.
        if (excludesMatch(combined, excludes)) continue;
        const combinedLower = combined.toLowerCase();
        const lineLower = fullLine.toLowerCase();
        const matchedClause = clauses.find((clause) =>
          clause.every((t) => combinedLower.includes(t.toLowerCase())),
        );
        if (!matchedClause) continue;
        const hitTerm =
          matchedClause.find((t) => lineLower.includes(t.toLowerCase())) ?? matchedClause[0];
        const at = Math.max(0, lineLower.indexOf(hitTerm.toLowerCase()));
        hits.push({
          kind: "code",
          path: filePath,
          line: Number(match[1]),
          snippet: fullLine.slice(Math.max(0, at - 60), at + 140),
        });
        if (hits.length >= limit) return hits;
      }
    }
  } finally {
    if (proc.exitCode === null && proc.pid) proc.kill();
  }
  return missing && !fallback && !signal.aborted
    ? source(cwd, clauses, excludes, signal, limit, true)
    : hits;
}

async function matchingPaths(
  cwd: string,
  parsed: ParsedSearchQuery,
  signal: AbortSignal,
  limit: number,
): Promise<string[]> {
  const proc = spawn(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
    { cwd, signal, timeout: 3000, ...hiddenConsoleOptions, stdio: ["ignore", "pipe", "ignore"] },
  );
  proc.on("error", () => {});
  const hits: { path: string; score: number }[] = [];
  const compare = (a: (typeof hits)[number], b: (typeof hits)[number]) =>
    b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path);
  // Rank before trimming so later best matches can displace earlier paths.
  const trim = () => {
    hits.sort(compare);
    if (hits.length > limit) hits.length = limit;
  };
  let tail = "";
  try {
    for await (const block of proc.stdout.setEncoding("utf8")) {
      const paths = (tail + block).split("\0");
      tail = paths.pop()!;
      for (const path of paths) {
        if (!path || excludesMatch(path, parsed.excludes)) continue;
        const score = scoreFileClauses(path, parsed.clauses);
        if (score < 0) continue;
        hits.push({ path, score });
        if (hits.length >= 2 * limit) trim();
      }
    }
  } finally {
    if (proc.exitCode === null && proc.pid) proc.kill();
  }
  trim();
  return hits.map((hit) => hit.path);
}

export async function repoHits(
  cwd: string,
  parsed: ParsedSearchQuery,
  signal: AbortSignal,
  limit: number,
): Promise<RepoHit[]> {
  const lineMatch =
    parsed.clauses.length === 1 && parsed.clauses[0].length === 1
      ? /:(\d+)$/.exec(parsed.clauses[0][0])
      : null;
  const codeClauses = parsed.clauses
    .map((c) => c.map((t) => t.replace(/:\d+$/, "")).filter(Boolean))
    .filter((c) => c.length > 0);
  if (codeClauses.length === 0) return [];
  const [files, code] = await Promise.all([
    matchingPaths(cwd, parsed, signal, limit).catch(() => []),
    source(cwd, codeClauses, parsed.excludes, signal, limit).catch(() => []),
  ]);
  return [
    ...files.map((filePath): RepoHit => ({
      kind: "file",
      path: filePath,
      line: lineMatch ? Number(lineMatch[1]) : undefined,
      snippet: filePath,
    })),
    ...code,
  ];
}
