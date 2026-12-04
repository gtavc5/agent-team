import { chmod, mkdir, readdir, readFile, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { testDirectory } from "./helpers/temp-directory";
import { ProxyMetrics, transportCode, type MetricRow } from "../../src/acp-proxy/metrics";

const row: MetricRow = {
  ts: "2026-01-01T00:00:00.000Z",
  reqId: "test",
  path: "/v1/messages",
  model: "test-model",
  isStream: false,
  httpProto: "h2",
  connReused: false,
  tlsHandshakeMs: null,
  ttfbMs: 5,
  totalMs: 10,
  statusCode: 200,
  bytesIn: 100,
  bytesOut: 20,
  attempts: 1,
  proxyRetryRecovered: false,
  circuitBreakerTripped: false,
  errorClass: null,
  errorCode: null,
  errorElapsedMs: null,
  pingRttMs: null,
};

let baseDir: string;
let logPath: string;
beforeEach(() => {
  baseDir = testDirectory("ccpa-proxy-metrics-");
  logPath = join(baseDir, "logs", "ccpa-proxy-metrics.jsonl");
});

it("keeps bounded cause codes rather than exception text in diagnostics", () => {
  const err = (code: string) => Object.assign(new Error("private"), { code });
  expect(transportCode(Object.assign(err("ERR_WRAPPED"), { cause: err("ECONNRESET") }))).toBe(
    "ECONNRESET",
  );
  for (const code of ["https://private", "A".repeat(65), "ECONNRESET\nprivate"])
    expect(transportCode(err(code))).toBeNull();
});

it("splits a queued batch cleanly across the rotation boundary", async () => {
  await mkdir(join(baseDir, "logs"));
  await writeFile(logPath, "");
  const second = { ...row, reqId: "before-rotate" };
  const third = { ...row, reqId: "after-rotate" };
  const secondBytes = Buffer.byteLength(`${JSON.stringify(second)}\n`);
  const limit = 8 * 1024 * 1024;
  await truncate(logPath, limit - secondBytes);
  if (process.platform !== "win32") await chmod(logPath, 0o644);
  await writeFile(`${logPath}.1`, "discarded");

  const metrics = new ProxyMetrics(baseDir);
  metrics.record(second);
  metrics.record(third);
  await metrics.close();

  expect(await readFile(logPath, "utf8")).toBe(`${JSON.stringify(third)}\n`);
  expect((await stat(`${logPath}.1`)).size).toBe(limit);
  expect((await readdir(join(baseDir, "logs"))).sort()).toEqual([
    "ccpa-proxy-metrics.jsonl",
    "ccpa-proxy-metrics.jsonl.1",
  ]);
  if (process.platform !== "win32") {
    expect((await stat(logPath)).mode & 0o777).toBe(0o600);
    expect((await stat(`${logPath}.1`)).mode & 0o777).toBe(0o600);
  }
});

it("bounds the disk backlog separately from the rolling health window", async () => {
  const metrics = new ProxyMetrics(baseDir);
  metrics.record({ ...row, model: "aged-out", circuitBreakerTripped: true });
  metrics.record({
    ...row,
    model: "__proto__",
    errorClass: "constructor",
    path: "/" + "x".repeat(16 * 1024),
  });
  for (let i = 0; i < 1023; i++) metrics.record({ ...row, reqId: String(i) });
  expect(metrics.health(2, 7)).toMatchObject({
    totalRequests: 1024,
    perModel: { "test-model": 1023, ["__proto__"]: 1 },
    errors: { constructor: 1 },
  });
  await metrics.close();
  const log = (await readFile(logPath, "utf8")).trimEnd();
  expect(log.split("\n").length).toBeLessThanOrEqual(257);
  expect(log).not.toContain("__proto__");
});
