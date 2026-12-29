import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { TelemetryEvent } from "../../../shared/telemetry";
import { TelemetryStore } from "../../src/storage/telemetry";

const run = "a".repeat(32);
const event = (ts: number, outcome: TelemetryEvent["outcome"] = "open"): TelemetryEvent => ({
  ts,
  layout: "wide",
  action: "confirm.clear_context",
  outcome,
});

it("keeps exactly-60-second ties together and retains only the latest ten action segments", () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-telemetry-"));
  const now = Date.now();
  const steps = Array.from({ length: 11 }, (_, i) => event(now - (10 - i) * 121_000));
  const pair = [event(steps[10].ts - 60_000), event(steps[10].ts, "confirm")];
  const store = new TelemetryStore(dir, { enabled: true, retention_days: 30 });
  try {
    store.append({ tab_run_id: run, events: [...steps, ...pair] }, now);
    expect(store.summary(30, now).recentChains).toEqual([
      [pair[0], steps[10], pair[1]],
      ...steps
        .slice(1, 10)
        .reverse()
        .map((step) => [step]),
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
