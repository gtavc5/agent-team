import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

export function migrateInstance(base: string, repo: string) {
  const script = resolve(__dirname, "../../../../scripts/migrate-layout.mjs");
  execFileSync(process.execPath, [script, "--apply", "--base-dir", base, "--repo-dir", repo]);
}
