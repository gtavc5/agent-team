import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { privateDirectoryExists, rejectRawDotSegments, yaatLayout } from "./layout.ts";

// Why this approach is taken now:
// On macOS, APFS transparent compression (`afsctool -c`) shrinks append-only Pi `.jsonl` logs
// and subagent artifacts without altering file format, paths, or Pi's native resume/read semantics.
//
// How this may evolve later:
// Cross-platform coverage (Linux/Windows) or environments without `afsctool` may move to explicit
// archival compression (e.g., `.jsonl.zst` via Node's built-in `node:zlib` with transparent
// decompress-on-resume).

export const MISSING_AFSCTOOL = {
  code: "MISSING_AFSCTOOL",
  impact:
    "macOS APFS transparent compression for archived Pi sessions is disabled; logs stay uncompressed.",
  nextStep: "Run brew install afsctool or ./scripts/setup-prereqs.sh --install",
} as const;
const FALLBACK_PATHS = ["/opt/homebrew/bin/afsctool", "/usr/local/bin/afsctool"] as const;

export interface ApfsCompressOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fallbackPaths?: readonly string[];
  afsctoolBin?: string;
  signal?: AbortSignal;
}

function isExecutable(file: string): boolean {
  if (!path.isAbsolute(file)) return false;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function resolveAfsctool(
  options: Pick<ApfsCompressOptions, "platform" | "env" | "fallbackPaths"> = {},
): string | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const env = options.env ?? process.env;
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute);
  const candidates = [
    ...dirs.map((dir) => path.join(dir, "afsctool")),
    ...(env.YAAT_NO_DEFAULT_PATH === "1" ? [] : (options.fallbackPaths ?? FALLBACK_PATHS)),
  ];
  return candidates.find(isExecutable);
}

export function collectArchivedPiFiles(baseDir: string, workspaceId: string): string[] {
  if (!workspaceId || /[\\/\0]/.test(workspaceId)) return [];
  const layout = yaatLayout(baseDir);
  const wsDir = layout.piSessionDir(workspaceId);
  try {
    rejectRawDotSegments(workspaceId);
    if (!privateDirectoryExists(wsDir, layout.piSessionsDir)) return [];
  } catch {
    return [];
  }
  const files: string[] = [];
  const walk = (dir: string, inArtifacts: boolean, depth: number) => {
    if (depth > 8) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full, inArtifacts || (depth === 0 && name === "subagent-artifacts"), depth + 1);
      } else if (stat.isFile() && stat.nlink === 1 && stat.size > 0) {
        if (inArtifacts || name.endsWith(".jsonl")) files.push(full);
      }
    }
  };
  walk(fs.realpathSync.native(wsDir), false, 0);
  return files.sort();
}

export function compressArchivedPiSession(
  baseDir: string,
  workspaceId: string,
  options: ApfsCompressOptions = {},
): Promise<boolean> {
  if ((options.platform ?? process.platform) !== "darwin" || options.signal?.aborted)
    return Promise.resolve(false);
  const bin = options.afsctoolBin ?? resolveAfsctool(options);
  if (!bin) return Promise.resolve(false);
  const files = collectArchivedPiFiles(baseDir, workspaceId);
  if (!files.length) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(bin, ["-c", ...files], { stdio: "ignore", windowsHide: true });
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {}
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (ok: boolean) => {
      options.signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    child.once("error", () => done(false));
    child.once("close", (code) => done(code === 0 && !options.signal?.aborted));
  });
}

export class ApfsPiSessionCompressor {
  private readonly active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly baseDir: string;
  private readonly options: Omit<ApfsCompressOptions, "signal">;

  constructor(baseDir: string, options: Omit<ApfsCompressOptions, "signal"> = {}) {
    this.baseDir = baseDir;
    this.options = options;
  }

  compress(workspaceId: string): void {
    if ((this.options.platform ?? process.platform) !== "darwin" || this.active.has(workspaceId))
      return;
    const abort = new AbortController();
    const done = compressArchivedPiSession(this.baseDir, workspaceId, {
      ...this.options,
      signal: abort.signal,
    })
      .catch(() => false)
      .then(() => {
        if (this.active.get(workspaceId)?.abort === abort) this.active.delete(workspaceId);
      });
    this.active.set(workspaceId, { abort, done });
  }

  async cancel(workspaceId: string): Promise<void> {
    const job = this.active.get(workspaceId);
    if (!job) return;
    job.abort.abort();
    await job.done;
  }

  async close(): Promise<void> {
    const jobs = [...this.active.values()];
    for (const job of jobs) job.abort.abort();
    await Promise.allSettled(jobs.map((job) => job.done));
    this.active.clear();
  }
}
