import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

/** A fresh directory owned by the current test. Close its databases and servers first. */
export function testDirectory(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }),
  );
  return dir;
}
