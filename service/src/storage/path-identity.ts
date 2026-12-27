import * as fs from "node:fs";
import * as path from "node:path";

// JS realpathSync keeps the caller's spelling on case-insensitive volumes.
// Only ENOENT with no directory entry permits a planned (not yet created) tail.
export function realPathNear(input: string): string {
  let current = path.resolve(input);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      const parent = path.dirname(current);
      if (
        parent === current ||
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        fs.lstatSync(current, { throwIfNoEntry: false })
      )
        throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

// Historical folders may no longer be accessible. Never use this fallback
// to authorize a filesystem read.
export function canonicalPath(input: string): string {
  try {
    return realPathNear(input);
  } catch {
    return path.resolve(input);
  }
}

// realpath loses the name of a link. Only its own directory entry, never
// another link to the same target, can supply the on-disk spelling.
function linkName(parent: string, name: string, link: fs.BigIntStats): string {
  const entries = fs.readdirSync(parent);
  if (entries.includes(name)) return name;
  return (
    entries.find((entry) => {
      if (entry.normalize().toUpperCase() !== name.normalize().toUpperCase()) return false;
      const stat = fs.lstatSync(path.join(parent, entry), { bigint: true, throwIfNoEntry: false });
      return stat?.dev === link.dev && stat.ino === link.ino;
    }) ?? name
  );
}

// Correct the spelling of existing components without replacing a user's
// symlink (or hiding it from a later no-follow check).
export function diskSpelling(input: string): string {
  const absolute = path.resolve(input);
  try {
    let current = absolute;
    let real = realPathNear(current);
    const names: string[] = [];
    while (current !== real && current !== path.dirname(current)) {
      const parent = path.dirname(current);
      const stat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        names.push(linkName(parent, path.basename(current), stat));
        real = fs.realpathSync.native(parent);
      } else {
        names.push(path.basename(real));
        real = path.dirname(real);
      }
      current = parent;
    }
    return names.length ? path.join(real, ...names.reverse()) : real;
  } catch {
    return absolute;
  }
}

// Compare only the prefix. The caller still walks the original descendants
// to enforce its own symlink policy, including for files not created yet.
export function relativeUnder(root: string, target: string): string | undefined {
  const base = path.resolve(root);
  const file = path.resolve(target);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (file === base) return "";
  if (file.startsWith(prefix)) return file.slice(prefix.length);
  if (base.endsWith(path.sep)) {
    const volume = path.parse(file).root;
    if (diskSpelling(volume) === diskSpelling(base)) return file.slice(volume.length);
    return;
  }
  const parts = file.split(path.sep);
  const depth = base.split(path.sep).length;
  if (parts.length < depth) return;
  const ancestor = parts.slice(0, depth).join(path.sep);
  if (
    ancestor.normalize().toUpperCase() === base.normalize().toUpperCase() &&
    diskSpelling(ancestor) === diskSpelling(base)
  )
    return parts.slice(depth).join(path.sep);
}

// Relative paths and opaque session identifiers must still match verbatim.
export function samePathOrId(a: string, b: string) {
  return (
    a === b ||
    (path.isAbsolute(a) &&
      path.isAbsolute(b) &&
      ![a, b].some((p) =>
        p
          .split(process.platform === "win32" ? /[\\/]/ : "/")
          .some((part) => part === "." || part === ".."),
      ) &&
      path.resolve(a).normalize().toUpperCase() === path.resolve(b).normalize().toUpperCase() &&
      diskSpelling(a) === diskSpelling(b))
  );
}

type FileIdentity = Pick<fs.BigIntStats, "dev" | "ino" | "size" | "mtimeNs">;

// Windows path queries may omit the volume serial even when the handle reports it.
export function sameStatIdentity(a: FileIdentity, b: FileIdentity, platform = process.platform) {
  if (a.ino !== b.ino) return false;
  if (platform === "win32" && (a.dev === 0n || b.dev === 0n))
    return a.ino !== 0n && a.size === b.size && a.mtimeNs === b.mtimeNs;
  return a.dev === b.dev;
}
