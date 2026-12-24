import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { canonicalPath } from "../../service/src/storage/path-identity.ts";
import { expandHome } from "../../service/src/storage/host-paths.ts";
import { resolveInstanceDir, yaatLayout } from "../../service/src/storage/layout.ts";

export const checkoutLayout = (repo: string) => yaatLayout(resolveInstanceDir(undefined, repo));

export function absolutePath(name: string, home = homedir()): string {
  return canonicalPath(expandHome(name, home));
}

export const pathEntry = (file: string) => lstatSync(file, { throwIfNoEntry: false });
