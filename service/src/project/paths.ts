import { canonicalPath, diskSpelling, realPathNear, relativeUnder } from "../storage/path-identity";
import { hiddenConsoleOptions } from "../storage/hidden-console";
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Where a project's board paths lead: its repository and its notes.
export interface ProjectPaths {
  root: string | null;
  notesDir: string;
}

// A path as a project's board writes it, made absolute: notes/... in the
// project's notes (./notes/... is the repository's), other relative paths
// in its repository, absolute ones as they are. Null when it lands outside
// both, by .. or through a symlink: the board reads and opens nothing else.
export function resolveProjectPath(
  input: string,
  root: string | null,
  notesDir: string,
): string | null {
  const p = input.trim();
  if (p.length > MAX_PATH) return null;
  const abs = /^notes(\/|$)/.test(p)
    ? path.resolve(notesDir, p.slice("notes".length).replace(/^\/+/, "") || ".")
    : p === "~" || p.startsWith("~/")
      ? path.join(os.homedir(), p.slice(1))
      : root
        ? path.resolve(root, p)
        : path.isAbsolute(p)
          ? path.resolve(p)
          : null;
  if (!abs) return null;
  const bases = root ? [root, notesDir] : [notesDir];
  const reals = bases.flatMap((base) => {
    try {
      return [realPathNear(base)];
    } catch {
      return [];
    }
  });
  if (![...bases, ...reals].some((b) => relativeUnder(b, abs) !== undefined)) return null;
  try {
    const real = realPathNear(abs);
    return reals.some((b) => relativeUnder(b, real) !== undefined) ? diskSpelling(abs) : null;
  } catch {
    return null;
  }
}

// How the board writes a path inside the project, read back by
// resolveProjectPath to the same file.
export function boardRef(abs: string, root: string | null, notesDir: string): string {
  abs = diskSpelling(abs);
  for (const notes of [diskSpelling(notesDir), canonicalPath(notesDir)]) {
    const relative = relativeUnder(notes, abs);
    if (relative !== undefined) return path.join("notes", relative).split(path.sep).join("/");
  }
  for (const repo of root ? [diskSpelling(root), canonicalPath(root)] : []) {
    const relative = relativeUnder(repo, abs);
    if (relative === undefined) continue;
    const rel = relative.split(path.sep).join("/") || ".";
    return /^(notes|~)(\/|$)/.test(rel) ? `./${rel}` : rel;
  }
  return abs;
}

// Linux's PATH_MAX: nothing longer can be opened anyway.
const MAX_PATH = 4096;

// What a path missing from the repository may mean: the files (or folders)
// of the repository, ignored ones aside, and of the notes whose paths end
// with it, each as the board writes it and in full. Leads write paths from
// the folder they think in (sched/batch.cpp for src/sched/batch.cpp): one
// match is the file, several a choice.
export async function findBySuffix(
  input: string,
  root: string | null,
  notesDir: string,
  limit = 20,
): Promise<Array<{ ref: string; abs: string }>> {
  const t = input.trim();
  const p = t.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!p || p.length > MAX_PATH || /^(notes|\.\.|~)(\/|$)/.test(t) || path.isAbsolute(p)) return [];
  // Matches by the path they would have, many files of one folder one match.
  const found = new Map<string, string>();
  // Text matching only shortlists candidates. The filesystem must agree
  // before accepting any spelling that differs from the Git index.
  const suffix = new RegExp(`/(?=${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:/|$))`, "gi");
  const look = (base: string, board: (rel: string) => string, files: string[]) => {
    for (const f of files) {
      for (const { index: at } of `/${f}`.matchAll(suffix)) {
        const end = at + p.length;
        const ref = board(f.slice(0, end));
        if (found.has(ref)) continue;
        if (f.slice(at, end) !== p) {
          const alias = path.join(base, f.slice(0, at), p);
          if (
            !fs.existsSync(alias) ||
            diskSpelling(alias) !== diskSpelling(path.join(base, f.slice(0, end)))
          )
            continue;
        }
        found.set(ref, path.join(base, f.slice(0, end)));
        if (found.size > limit) return;
      }
    }
  };
  const inRepo = (rel: string) => (/^(notes|~)(\/|$)/.test(rel) ? `./${rel}` : rel);
  if (root) {
    const repo = diskSpelling(root);
    look(repo, inRepo, await repoFiles(repo));
  }
  if (found.size <= limit)
    look(diskSpelling(notesDir), (rel) => `notes/${rel}`, listFiles(notesDir));
  const matches = new Map<string, string>();
  for (const [ref, candidate] of found) {
    if (!fs.existsSync(candidate)) continue;
    const abs = resolveProjectPath(ref, root, notesDir);
    if (abs && abs === diskSpelling(candidate)) matches.set(boardRef(abs, root, notesDir), abs);
  }
  return [...matches].sort(([a], [b]) => a.localeCompare(b)).map(([ref, abs]) => ({ ref, abs }));
}

const listed = new Map<string, { at: number; files: Promise<string[]> }>();

function repoFiles(root: string): Promise<string[]> {
  const hit = listed.get(root);
  if (hit && Date.now() - hit.at < 30_000) return hit.files;
  const files = new Promise<string[]>((resolve) => {
    try {
      execFile(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        {
          cwd: root,
          encoding: "utf-8",
          timeout: 5000,
          maxBuffer: 64 * 1024 * 1024,
          ...hiddenConsoleOptions,
        },
        (err, stdout) => resolve(err ? [] : stdout.split("\0").filter(Boolean)),
      );
    } catch {
      // Some spawn failures (a cwd that is a file: ENOTDIR) throw at once.
      resolve([]);
    }
  });
  listed.set(root, { at: Date.now(), files });
  return files;
}

function listFiles(dir: string, rel = ""): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const p = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? listFiles(dir, p) : [p];
  });
}

export function inFolders(roots: string[]) {
  const parents = roots.map(canonicalPath);
  return (child: string) => {
    const dir = canonicalPath(child);
    return parents.some((parent) => relativeUnder(parent, dir) !== undefined);
  };
}

export function sameRoot(a: string | null, b: string): boolean {
  return a !== null && canonicalPath(a) === canonicalPath(b);
}
