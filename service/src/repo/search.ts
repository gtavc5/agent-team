import { execFile, spawn } from "node:child_process";
import { hiddenConsoleOptions } from "../storage/hidden-console";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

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
  query: string,
  signal: AbortSignal,
  fallback = false,
): Promise<RepoHit[]> {
  const hits: RepoHit[] = [];
  const args = fallback
    ? ["grep", "-n", "-I", "-i", "-F", "-z", "-e", query, "--"]
    : [
        "--no-config",
        "--threads",
        "1",
        "--null",
        "--line-number",
        "--with-filename",
        "--fixed-strings",
        "--ignore-case",
        "--max-columns",
        "400",
        "--max-count",
        "4",
        "-e",
        query,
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
  let buffer = "";
  try {
    for await (const block of proc.stdout.setEncoding("utf8")) {
      buffer += block;
      for (;;) {
        const nul = buffer.indexOf("\0");
        const end = buffer.indexOf("\n", nul + 1);
        if (nul < 0 || end < 0) break;
        const path = buffer.slice(0, nul).replace(/^\.([/\\])/, "");
        const match = /^(\d+)[:\0](.*)/.exec(buffer.slice(nul + 1, end));
        buffer = buffer.slice(end + 1);
        if (!match || !match[2].toLowerCase().includes(query.toLowerCase())) continue;
        const at = match[2].toLowerCase().indexOf(query.toLowerCase());
        hits.push({
          kind: "code",
          path,
          line: Number(match[1]),
          snippet: match[2].slice(Math.max(0, at - 60), at + 140),
        });
        if (hits.length >= 16) return hits;
      }
      if (buffer.length > 1_048_576) break;
    }
  } finally {
    if (proc.exitCode === null && proc.pid) proc.kill();
  }
  return missing && !fallback && !signal.aborted ? source(cwd, query, signal, true) : hits;
}

export async function repoHits(
  cwd: string,
  query: string,
  signal: AbortSignal,
): Promise<RepoHit[]> {
  const suffix = /:(\d+)$/.exec(query);
  const needle = query.slice(0, suffix?.index).toLowerCase();
  const [files, code] = await Promise.all([
    exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd,
      signal,
      timeout: 3000,
      maxBuffer: 16 * 1024 * 1024,
      ...hiddenConsoleOptions,
    })
      .then(({ stdout }) =>
        stdout
          .split("\0")
          .filter((p) => p && p.toLowerCase().includes(needle))
          .slice(0, 16),
      )
      .catch(() => []),
    source(cwd, query, signal).catch(() => []),
  ]);
  return [
    ...files.map((path): RepoHit => ({
      kind: "file",
      path,
      line: suffix ? Number(suffix[1]) : undefined,
      snippet: path,
    })),
    ...code,
  ];
}
