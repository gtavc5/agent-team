import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Unit } from "./unit.ts";
import { emit } from "./values.ts";

export async function health(
  u: Unit,
  wait: string,
  env = process.env,
  json = false,
): Promise<boolean> {
  const url = `http://127.0.0.1:${u.port}/manifest.webmanifest`;
  const report = (ok: boolean, data: Record<string, unknown>, text: string) =>
    emit(json, { ok, command: "health", url, ...data }, text, !ok && !json ? "stderr" : "stdout");
  if (u.dryRun) {
    report(
      true,
      { dryRun: true, waitSeconds: Number(wait) },
      `[dry-run] check ${url} (wait=${wait}s)`,
    );
    return true;
  }
  const start = performance.now();
  const limit = start + Number(wait) * 1000;
  let statusCode = 0;
  do {
    const timeout = Math.min(2, Math.max(1, Math.ceil((limit - performance.now()) / 1000)));
    const probe = spawnSync(
      "curl",
      ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", String(timeout), url],
      { env, encoding: "utf8" },
    );
    statusCode = Number(probe.stdout?.trim()) || 0;
    if (probe.error && "code" in probe.error && probe.error.code === "ENOENT") {
      try {
        statusCode = (
          await fetch(url, { signal: AbortSignal.timeout(timeout * 1000), redirect: "manual" })
        ).status;
      } catch {
        statusCode = 0;
      }
    }
    if (statusCode === 200) {
      report(true, { statusCode }, `healthy: ${url} (HTTP 200)`);
      return true;
    }
    if (performance.now() >= limit) break;
    await sleep(1000);
  } while (performance.now() < limit);
  const waitedSeconds = Math.floor((performance.now() - start) / 1000);
  report(
    false,
    { statusCode, waitedSeconds },
    `unhealthy: ${url} did not return HTTP 200 (waited ${waitedSeconds}s)`,
  );
  return false;
}
