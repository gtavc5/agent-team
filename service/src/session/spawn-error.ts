import * as fs from "node:fs";

// Node.js / libuv reports `spawn <binary> ENOENT` when `options.cwd` is missing,
// pointing at the executable instead of the deleted workspace directory. Inspect
// `cwd` only after a spawn ENOENT/ENOTDIR so valid runs pay zero extra stat cost
// and genuinely missing binaries keep their original error untouched.
export function explainSpawnError(error: unknown, cwd?: string): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as NodeJS.ErrnoException).code;
  if (!cwd || (code !== "ENOENT" && code !== "ENOTDIR")) return err;
  try {
    if (!fs.statSync(cwd).isDirectory()) {
      return new Error(`Working directory is not a directory: ${cwd}`, { cause: err });
    }
  } catch (statError) {
    const statCode = (statError as NodeJS.ErrnoException).code;
    if (statCode === "ENOENT" || statCode === "ENOTDIR") {
      return new Error(`Working directory does not exist: ${cwd}`, { cause: err });
    }
  }
  return err;
}
