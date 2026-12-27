import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { UsageOverview, UsageOverviewResponse } from "../../../shared/usage";
import { syncSources } from "./sync";
import { overview } from "./queries";
import type { UsageRequest } from "./request";
import { UsageReadQueue } from "./read-queue";

const bundle = join(__dirname, "usage-worker.js");
type Data = UsageOverview;
export type UsageJob = { baseDir: string; request?: UsageRequest };
export function runUsageJob(job: UsageJob): Data | number {
  if (!job.request) return syncSources(job.baseDir);
  return overview(job.baseDir, job.request.filters);
}

// Keep SQLite aggregation and native imports off the session event loop in the built server.
// Tests run TypeScript directly and use the same job implementation without a worker bundle.
function run(job: UsageJob): Promise<Data | number> {
  if (!existsSync(bundle)) return Promise.resolve().then(() => runUsageJob(job));
  return new Promise((resolve, reject) => {
    const worker = new Worker(bundle, { workerData: job });
    worker.once("message", (msg: { result: Data | number } | { invalid: true }) =>
      "invalid" in msg ? reject(new RangeError("Invalid usage query")) : resolve(msg.result),
    );
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Usage worker stopped without a result")));
  });
}

const collecting = new Map<string, Promise<number>>();
const lastScan = new Map<string, number>();
export function refreshUsage(baseDir: string): Promise<number> {
  const active = collecting.get(baseDir);
  if (active) return active;
  const scan = run({ baseDir })
    .then((result) => {
      if (typeof result !== "number") throw new Error("Invalid source status");
      lastScan.set(baseDir, result);
      return result;
    })
    .catch((err: unknown) => {
      lastScan.set(baseDir, 1);
      throw err;
    })
    .finally(() => collecting.delete(baseDir));
  collecting.set(baseDir, scan);
  return scan;
}

// Bound queued work; simultaneous explicit refreshes share the collector scan.
const reads = new UsageReadQueue("Usage reader busy");
function queuedRead(job: UsageJob) {
  return reads.read(
    async () => {
      const data = await run(job);
      if (typeof data === "number") throw new Error("Invalid usage response");
      return data;
    },
    () => (job.request?.refresh ? refreshUsage(job.baseDir) : undefined),
  );
}

export async function usageView(
  baseDir: string,
  request: UsageRequest,
): Promise<UsageOverviewResponse> {
  const data = await queuedRead({ baseDir, request });
  return {
    ...data,
    since: request.filters.since,
    until: request.filters.until,
    incompleteSources: lastScan.get(baseDir) ?? 0,
    sourcesPending: !lastScan.has(baseDir),
  };
}
