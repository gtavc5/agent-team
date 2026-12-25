import { diskSpelling } from "../storage/path-identity";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

function isDirectory(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

// Shell-style directory completion for the new-workspace path field.
// "/home/yk"  → directories in /home starting with "yk"
// "/home/"    → directories in /home
// "~/wo"      → ~ expands to the home directory
// Hidden directories only appear when the partial itself starts with ".".
export function completeDirs(prefix: string, limit = 50): string[] {
  const trimmed = prefix.trim();
  let p = trimmed || os.homedir() + path.sep;
  if (p === "~" || p.startsWith("~/")) {
    p = path.join(os.homedir(), p.slice(1));
    if (trimmed === "~" || trimmed.endsWith("/")) p += path.sep;
  }
  if (!path.isAbsolute(p)) return [];

  const endsWithSep = p.endsWith(path.sep);
  const dir = diskSpelling(endsWithSep ? p : path.dirname(p));
  const partial = endsWithSep ? "" : path.basename(p);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter(({ name }) => {
      if (name.startsWith(partial)) return true;
      const candidate = partial + name.slice(partial.length);
      return (
        candidate.toUpperCase() === name.toUpperCase() &&
        diskSpelling(path.join(dir, candidate)) === path.join(dir, name)
      );
    })
    .filter((e) => partial.startsWith(".") || !e.name.startsWith("."))
    .filter((e) => e.isDirectory() || (e.isSymbolicLink() && isDirectory(path.join(dir, e.name))))
    .map((e) => e.name)
    .sort()
    .slice(0, limit)
    .map((n) => path.join(dir, n) + path.sep);
}

function normalizeDirPath(input: string): string | null {
  let p = input.trim();
  if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
  return path.isAbsolute(p) && !p.includes("\0") ? path.resolve(p) : null;
}

// Expand ~ and normalize; returns null unless the result is an existing directory.
export function resolveWorkspacePath(input: string): string | null {
  const target = normalizeDirPath(input);
  return target && isDirectory(target) ? diskSpelling(target) : null;
}

export function ensureProjectDir(
  input: string,
): { path: string; created: boolean } | { error: string } {
  const target = normalizeDirPath(input);
  if (!target) return { error: `Not a directory: ${input}` };
  const notDirectory = { error: `Not a directory: ${target}` };
  const existing = () =>
    isDirectory(target) ? { path: diskSpelling(target), created: false } : notDirectory;
  try {
    // A dangling symlink still occupies the target and must not be replaced.
    fs.lstatSync(target);
    return existing();
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    // A file used as a parent can surface here as ENOTDIR, not ENOENT.
    if (code !== "ENOENT" && code !== "ENOTDIR")
      return { error: `Cannot inspect project directory: ${message}` };
  }

  const parent = path.dirname(target);
  if (parent === target) return notDirectory;
  const notParentDirectory = { error: `Parent is not a directory: ${parent}` };
  try {
    const entry = fs.lstatSync(parent);
    if (!entry.isDirectory() && !(entry.isSymbolicLink() && isDirectory(parent)))
      return notParentDirectory;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return { error: `Parent directory does not exist: ${parent}` };
    if (code === "ENOTDIR") return notParentDirectory;
    return { error: `Cannot inspect parent directory: ${message}` };
  }

  try {
    fs.mkdirSync(target);
    return { path: diskSpelling(target), created: true };
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "EEXIST") return existing();
    return { error: `Cannot create project directory: ${message}` };
  }
}
