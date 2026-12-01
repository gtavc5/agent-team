import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expandHome } from "../../service/src/storage/host-paths.ts";
import {
  assertCurrentLayout,
  LegacyLayoutError,
  resolveInstanceDir,
  yaatLayout,
} from "../../service/src/storage/layout.ts";

export const checkoutLayout = (repo: string) => yaatLayout(resolveInstanceDir(undefined, repo));

export function absolutePath(name: string, home = homedir()): string {
  const absolute = resolve(expandHome(name, home));
  try {
    return realpathSync(absolute);
  } catch {
    /* Not created yet. */
  }
  try {
    return join(realpathSync(dirname(absolute)), basename(absolute));
  } catch {
    return absolute;
  }
}

export function requireMigrated(base: string, repo: string): void {
  try {
    assertCurrentLayout(base, {
      cwd: repo,
      installedRepoDir: repo,
      foregroundDefault: base === checkoutLayout(repo).root,
    });
  } catch (error) {
    if (!(error instanceof LegacyLayoutError)) throw error;
    throw new Error(
      `legacy YAAT data at ${error.artifact}; stop YAAT, inspect with migrate-layout --check, then run ${error.command}.`,
    );
  }
}

export const pathEntry = (file: string) => lstatSync(file, { throwIfNoEntry: false });
