import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Unit } from "./unit.ts";

export async function health(
  u: Unit,
  wait: string,
  env = process.env,
  fd?: number,
): Promise<boolean> {
  const url = `http://127.0.0.1:${u.port}/manifest.webmanifest`;
  const log = (message: string, failed = false) => {
    if (fd === undefined) (failed ? console.error : console.log)(message);
    else writeLog(fd, message);
  };
  if (u.dryRun) {
    log(`[dry-run] check ${url} (wait=${wait}s)`);
    return true;
  }
  const start = performance.now();
  const limit = start + Number(wait) * 1000;
  do {
    const timeout = Math.min(2, Math.max(1, Math.ceil((limit - performance.now()) / 1000)));
    const probe = spawnSync(
      "curl",
      ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", String(timeout), url],
      { env, encoding: "utf8" },
    );
    let ok = probe.stdout === "200" || probe.stdout === "200\n";
    if (probe.error && "code" in probe.error && probe.error.code === "ENOENT") {
      try {
        ok =
          (await fetch(url, { signal: AbortSignal.timeout(timeout * 1000), redirect: "manual" }))
            .status === 200;
      } catch {
        /* No healthy response. */
      }
    }
    if (ok) {
      log(`healthy: ${url} (HTTP 200)`);
      return true;
    }
    if (performance.now() >= limit) break;
    await sleep(1000);
  } while (performance.now() < limit);
  log(
    `unhealthy: ${url} did not return HTTP 200 (waited ${Math.floor((performance.now() - start) / 1000)}s)`,
    true,
  );
  return false;
}

import { writeSync } from "node:fs";
export const writeLog = (fd: number, value: string) => writeSync(fd, `${value}\n`);
