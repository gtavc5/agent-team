import { execFile, spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { excludesMatch, parseSearchQuery, scoreFileClauses } from "../../../shared/search-query";

const exec = promisify(execFile);

export async function searchRoot(cwd: string, signal: AbortSignal): Promise<string> {
  // Use the same common Git directory for linked worktrees, without blocking
  // the socket loop on a synchronous git invocation per project per keystroke.
  const { stdout } = await exec(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd, signal, timeout: 2000, windowsHide: true },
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
  limit = 16,
  fallback = false,
): Promise<RepoHit[]> {
  // Match any positive term so path+content conjunctions (e.g. "alpha beta" where
  // "alpha" is in the filename and "beta" is in the line) work in any word order.
  const anchors = [...new Set(clauses.flat().filter((t): t is string => !!t))];
  if (anchors.length === 0) return [];
  const needsLineFilter = excludes.length > 0 || clauses.some((c) => c.length > 1);
  const patternArgs = anchors.flatMap((a) => ["-e", a]);
  const hits: RepoHit[] = [];
  const perFile = new Map<string, number>();
  const args = fallback
    ? // Match `rg` and `git ls-files --cached --others --exclude-standard`: include
      // untracked non-ignored files (honors .gitignore by default).
      ["grep", "--untracked", "-n", "-I", "-i", "-F", "-z", ...patternArgs, "--"]
    : [
        "--no-config",
        "--threads",
        "1",
        "--sort",
        "path",
        "--null",
        "--line-number",
        "--with-filename",
        "--fixed-strings",
        "--ignore-case",
        "--max-columns",
        "400",
        // Keep upstream count uncapped when post-filtering exclusions/conjunctions so
        // excluded lines earlier in a file cannot starve valid matches below them.
        ...(!needsLineFilter ? ["--max-count", "4"] : []),
        ...patternArgs,
        ".",
      ];
  const proc = spawn(fallback ? "git" : "rg", args, {
    cwd,
    signal,
    timeout: 3000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let missing = false;
  proc.on("error", (e: NodeJS.ErrnoException) => {
    missing = e.code === "ENOENT";
  });
  let buffer = "";
  try {
    for await (const block of proc.stdout.setEncoding("utf8")) {
      buffer += block;
      for (;;) {
        const nul = buffer.indexOf("\0");
        const end = buffer.indexOf("\n", nul + 1);
        if (nul < 0 || end < 0) break;
        const filePath = buffer.slice(0, nul).replace(/^\.([/\\])/, "");
        const match = /^(\d+)[:\0](.*)/.exec(buffer.slice(nul + 1, end));
        buffer = buffer.slice(end + 1);
        if (!match) continue;
        const lineCount = perFile.get(filePath) ?? 0;
        if (lineCount >= 4) continue;
        const fullLine = match[2];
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
        perFile.set(filePath, lineCount + 1);
        hits.push({
          kind: "code",
          path: filePath,
          line: Number(match[1]),
          snippet: fullLine.slice(Math.max(0, at - 60), at + 140),
        });
        if (hits.length >= limit) return hits;
      }
      if (buffer.length > 1_048_576) break;
    }
  } finally {
    if (proc.exitCode === null && proc.pid) proc.kill();
  }
  return missing && !fallback && !signal.aborted
    ? source(cwd, clauses, excludes, signal, limit, true)
    : hits;
}

export async function repoHits(
  cwd: string,
  query: string,
  signal: AbortSignal,
  limit = 16,
): Promise<RepoHit[]> {
  const parsed = parseSearchQuery(query);
  if (parsed.authors.length > 0 || parsed.clauses.length === 0) return [];
  const lineMatch =
    parsed.clauses.length === 1 && parsed.clauses[0].length === 1
      ? /:(\d+)$/.exec(parsed.clauses[0][0])
      : null;
  const codeClauses = parsed.clauses
    .map((c) => c.map((t) => t.replace(/:\d+$/, "")).filter(Boolean))
    .filter((c) => c.length > 0);
  if (codeClauses.length === 0) return [];
  const [files, code] = await Promise.all([
    exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd,
      signal,
      timeout: 3000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })
      .then(({ stdout }) =>
        stdout
          .split("\0")
          .flatMap((p) => {
            if (!p || excludesMatch(p, parsed.excludes)) return [];
            const score = scoreFileClauses(p, parsed.clauses);
            return score >= 0 ? [{ path: p, score }] : [];
          })
          .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
          .slice(0, limit)
          .map((item) => item.path),
      )
      .catch(() => []),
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
