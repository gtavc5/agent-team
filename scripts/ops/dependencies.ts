import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "./values.ts";

function installedMatches(repo: string, lock: string, hidden: string): boolean {
  try {
    const expected: unknown = JSON.parse(lock);
    const actual: unknown = JSON.parse(readFileSync(hidden, "utf8"));
    if (!isRecord(expected) || !isRecord(actual)) return false;
    const wanted = expected.packages,
      installed = actual.packages;
    if (!isRecord(wanted) || !isRecord(installed)) return false;
    // npm omits the project root and platform-specific optional packages.
    const excludes = (list: unknown, value: string) => Array.isArray(list) && !list.includes(value);
    const libc = () => {
      const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
      return header.glibcVersionRuntime ? "glibc" : "musl";
    };
    for (const [key, pkg] of Object.entries(wanted)) {
      if (!key) continue;
      if (!Object.hasOwn(installed, key) && isRecord(pkg) && pkg.optional) {
        if (excludes(pkg.os, process.platform) || excludes(pkg.cpu, process.arch)) continue;
        if (process.platform === "linux" && pkg.libc && excludes(pkg.libc, libc())) continue;
      }
      if (!isDeepStrictEqual(pkg, installed[key]) || !existsSync(join(repo, key))) return false;
    }
    return Object.keys(installed).every((key) => Object.hasOwn(wanted, key));
  } catch {
    return false;
  }
}

export function dependencyPlan(repo: string, offline = false, force = false) {
  const file = join(repo, "package-lock.json");
  const modules = join(repo, "node_modules");
  const stamp = join(modules, ".yaat-lock-sha256");
  const hidden = join(modules, ".package-lock.json");
  const lock = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const hash = lock === undefined ? undefined : createHash("sha256").update(lock).digest("hex");
  const sync =
    force ||
    (lock !== undefined &&
      ((existsSync(stamp) && readFileSync(stamp, "utf8").trim() !== hash) ||
        (existsSync(hidden) ? !installedMatches(repo, lock, hidden) : !existsSync(stamp))));
  const args =
    lock === undefined
      ? ["install", "--global=false", "--location=project", "--prefix", repo]
      : ["ci", "--no-audit", "--no-fund"];
  if (offline) args.push("--offline");
  return {
    sync,
    args,
    preview: sync ? `[dry-run] npm ${args.join(" ")}` : "[dry-run] skip dependency sync",
    record() {
      if (hash && existsSync(modules)) {
        if (readFileSync(file, "utf8") !== lock)
          throw new Error("package-lock.json changed during npm ci");
        writeFileSync(stamp, hash + "\n");
      }
    },
  };
}
