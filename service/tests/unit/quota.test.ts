import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it, vi, beforeEach, afterEach } from "vitest";
import { ACP } from "../../src/session/acp/auth";
import { antigravityAdapter } from "../../src/session/acp/adapter";

import {
  NATIVE_CODEX,
  QUOTA_AUTO_REFRESH_INTERVAL,
  QUOTA_MANUAL_REFRESH_THROTTLE,
  unavailable,
  type QuotaSnapshot,
  type QuotaState,
} from "../../src/quota/schema";
import { QuotaMonitor as Monitor } from "../../src/server/quota";
import { codexQuota, CodexQuotaSource } from "../../src/server/native-codex-quota";
import * as codex from "../../src/session/codex";
import * as codexRpc from "../../src/session/codex-rpc";
import { QuotaAdapterRegistry } from "../../src/quota/registry";
import { deferred } from "./helpers/async";
type Reader = () => Promise<QuotaSnapshot>;
const unavailableCodexReader: Reader = () => Promise.resolve(unavailable(NATIVE_CODEX));
type Readers = (Reader | undefined)[];
function monitor(changed: (state: QuotaState) => void = () => {}) {
  return new Monitor(
    changed,
    new QuotaAdapterRegistry<Readers>(
      [NATIVE_CODEX, ACP].map((id, i) => ({
        id,
        isConfigured: (ctx) => !!ctx[i],
        fetchQuota: (ctx) => ctx[i]!(),
      })),
    ),
  );
}

type AcpQuotaRequest = { reply: (raw: unknown) => void };
function acpReply(displayName = "A", remainingFraction = 0.2) {
  const groups = [{ displayName, buckets: [{ window: "5h", remainingFraction }] }];
  return { ok: true, quota: { at: Date.now(), groups } };
}

const writeAcpStub = (file: string) => fs.writeFileSync(file, "not run", { mode: 0o700 });

let runtimeDir: string;
beforeEach(() => {
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-test-"));
  const file = path.join(runtimeDir, "agy");
  writeAcpStub(file);
  vi.stubEnv("AGY_ACP_BIN", file);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(runtimeDir, { recursive: true, force: true });
});

it("reads structured ACP quota through the shared registry, deduplicates pending reads and retries after setup", async () => {
  const registry = new QuotaAdapterRegistry([antigravityAdapter], 250);
  const raw = deferred<unknown>();
  const emit = vi.fn((_event: string, req: AcpQuotaRequest): void => {
    void raw.promise.then(req.reply);
  });
  const ctx = {
    events: { emit },
    modelRegistry: { getProvider: () => true },
  } as unknown as Parameters<typeof antigravityAdapter.fetchQuota>[0];
  const runtime = path.join(runtimeDir, "later");
  vi.stubEnv("AGY_ACP_BIN", runtime);
  expect((await registry.read(ACP, ctx)).availability).toBe("unavailable");
  expect(emit).not.toHaveBeenCalled();
  writeAcpStub(runtime);
  const both = Promise.all([registry.read(ACP, ctx), registry.read(ACP, ctx)]);
  raw.resolve(acpReply());
  const [a, b] = await both;
  expect(a).toEqual(b);
  expect(emit).toHaveBeenCalledOnce();
  expect(a.groups).toEqual([{ name: "A", windows: [{ label: "5h", usedPct: 80 }] }]);
  emit.mockImplementation((_event, req) => req.reply(acpReply("private", -1)));
  expect(await registry.read(ACP, ctx)).toMatchObject({ availability: "unavailable", groups: [] });
  emit.mockImplementation(() => {});
  expect((await registry.read(ACP, ctx)).availability).toBe("unavailable");
  expect((await registry.read("other", ctx)).availability).toBe("unsupported");
});
function codexLimits(usedPercent: number, resetsAt: number | null = null, limitId = "codex") {
  return {
    primary: { usedPercent, windowDurationMins: 300, resetsAt },
    secondary: null,
    limitId,
    planType: null,
  };
}
function group(at: number, name: string, pct: number, provider = ACP as string): QuotaSnapshot {
  return {
    provider,
    observedAt: at,
    availability: "available",
    groups: [{ name, windows: [{ label: "5h", usedPct: pct }] }],
  };
}
const currentGroup = (name: string, pct: number, provider?: string) =>
  group(Date.now(), name, pct, provider);
const quotaReader = (name: string, pct: number, provider?: string) =>
  vi.fn(() => Promise.resolve(currentGroup(name, pct, provider)));
const acpRow = (q: Monitor<Readers>) => q.state().rows.find((row) => row.provider === ACP);
const acpOnly = { providers: [ACP] };
const forceAcp = { ...acpOnly, force: true };
const retryableReader = (error = "retryable") =>
  vi.fn<Reader>().mockRejectedValue(new Error(error));

it("merges per group, rejects older reports and keeps independent last-known values when readers disappear", async () => {
  const q = monitor();
  const now = Date.now();
  q.accept(group(now, "A", 31));
  q.accept(group(now - 10, "B", 54));
  q.accept(group(now - 5, "A", 99));
  const native = codexQuota(codexLimits(41, 123, "account"), now);
  await q.refresh(() => [() => Promise.resolve(native)]);
  expect(q.state().rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        provider: NATIVE_CODEX,
        windows: [{ label: "5h", usedPct: 41, resetsAt: 123000 }],
      }),
      expect.objectContaining({
        name: "A",
        observedAt: now,
        availability: "unavailable",
        reason: "not configured",
        windows: [{ label: "5h", usedPct: 31 }],
      }),
      expect.objectContaining({ name: "B", observedAt: now - 10 }),
    ]),
  );
});
it("does not revive an unavailable row with a delayed duplicate", async () => {
  const q = monitor();
  const sample = group(Date.now() - 10, "A", 3);
  q.accept(sample);
  await q.refresh(() => [unavailableCodexReader]);
  q.accept(sample);
  expect(q.state().rows.find((r) => r.name === "A")?.availability).toBe("unavailable");
});
it.each([0, 10])(
  "a reconnected reader can confirm a cached observation (%d ms older) without changing its age or values",
  async (lag) => {
    const q = monitor();
    const now = Date.now();
    const sample = group(now - 10, "A", 3);
    q.accept(sample);
    await q.refresh(() => [unavailableCodexReader]);
    await q.refresh(() => [
      unavailableCodexReader,
      () => Promise.resolve(lag ? group(sample.observedAt - lag, "A", 81) : sample),
    ]);
    expect(q.state().rows.find((r) => r.name === "A")).toMatchObject({
      availability: "available",
      windows: [{ label: "5h", usedPct: 3 }],
      observedAt: now - 10,
    });
  },
);
it("makes room for current groups and providers at capacity", () => {
  const q = monitor();
  const now = Date.now();
  for (let i = 0; i < 32; i++) q.accept(group(now - 1, `g${i}`, 1));
  q.accept(group(now, "new", 1));
  expect(q.state().rows.map((r) => r.name)).toContain("new");
  for (let i = 0; i < 32; i++) q.accept(unavailable(`p${i}`, now));
  expect(q.state().rows.map((r) => r.provider)).toContain("p31");
});
it("merges sparse native windows received from independent sessions", () => {
  const q = monitor();
  const at = Date.now();
  const full = {
    ...codexLimits(13),
    secondary: { usedPercent: 27, windowDurationMins: 10080, resetsAt: null },
  };
  const source = new CodexQuotaSource();
  q.accept(source.snapshot(full, at - 1));
  q.accept(source.snapshot({ ...full, primary: null }, at, true));
  expect(q.state().rows.find((r) => r.provider === NATIVE_CODEX)?.windows).toHaveLength(2);
});
it("refreshes a stale group even with a fresh sibling", async () => {
  const q = monitor(),
    now = Date.now();
  q.accept(group(now - 2 * QUOTA_AUTO_REFRESH_INTERVAL, "old", 5));
  q.accept(group(now, "new", 90));
  const acp = quotaReader("old", 55);
  await q.refresh(() => [unavailableCodexReader, acp]);
  expect(acp).toHaveBeenCalledTimes(1);
});
it("limits refresh to one in flight and one read per auto-refresh interval independently of passive native events", async () => {
  vi.useFakeTimers();
  const q = monitor();
  const codex = vi.fn(unavailableCodexReader);
  const acp = quotaReader("A", 41);
  const readers = () => [codex, acp];
  await Promise.all([q.refresh(readers), q.refresh(readers)]);
  await q.refresh(readers);
  expect(acp).toHaveBeenCalledTimes(1);
  expect(codex).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(QUOTA_AUTO_REFRESH_INTERVAL);
  await q.refresh(readers);
  expect(acp).toHaveBeenCalledTimes(2);
  expect(acpRow(q)?.availability).toBe("available");
});

it("separates the automatic interval from the manual force throttle without no-op broadcasts", async () => {
  vi.useFakeTimers();
  const changed = vi.fn();
  const q = monitor(changed);
  const acp = quotaReader("A", 41);
  const readers = () => [undefined, acp];
  await q.refresh(readers);
  expect(acp).toHaveBeenCalledTimes(1);

  changed.mockClear();
  await q.refresh(readers);
  await q.refresh(readers, forceAcp);
  expect(acp).toHaveBeenCalledTimes(1);
  expect(changed).not.toHaveBeenCalledWith(expect.objectContaining({ refreshing: true }));

  await vi.advanceTimersByTimeAsync(QUOTA_MANUAL_REFRESH_THROTTLE);
  await q.refresh(readers, forceAcp);
  expect(acp).toHaveBeenCalledTimes(2);

  changed.mockClear();
  await q.refresh(readers, acpOnly);
  expect(acp).toHaveBeenCalledTimes(2);
  expect(changed).not.toHaveBeenCalledWith(expect.objectContaining({ refreshing: true }));

  await vi.advanceTimersByTimeAsync(QUOTA_AUTO_REFRESH_INTERVAL);
  await q.refresh(readers, acpOnly);
  expect(acp).toHaveBeenCalledTimes(3);
});

it("keeps a forced provider refresh queued behind an in-flight read", async () => {
  vi.useFakeTimers();
  const q = monitor();
  const { promise, resolve: finish } = deferred<QuotaSnapshot>();
  const acp = vi
    .fn<Reader>()
    .mockReturnValueOnce(promise)
    .mockResolvedValueOnce(currentGroup("A", 22));
  const readers = () => [undefined, acp];
  const active = q.refresh(readers, acpOnly);
  await q.refresh(readers, forceAcp);
  await vi.advanceTimersByTimeAsync(QUOTA_MANUAL_REFRESH_THROTTLE);
  finish(currentGroup("A", 11));
  await active;
  expect(acp).toHaveBeenCalledTimes(2);
});

it("does not upgrade unrelated queued providers to a forced refresh", async () => {
  vi.useFakeTimers();
  const q = monitor();
  const { promise, resolve: finishAcp } = deferred<QuotaSnapshot>();
  const acp = vi.fn<Reader>().mockReturnValueOnce(promise).mockResolvedValue(currentGroup("A", 22));
  const native = quotaReader("Native", 7, NATIVE_CODEX);
  const readers = () => [native, acp];
  await q.refresh(readers, { providers: [NATIVE_CODEX] });
  await vi.advanceTimersByTimeAsync(10_000);

  const active = q.refresh(readers, acpOnly);
  await q.refresh(readers, forceAcp);
  await q.refresh(readers);
  await vi.advanceTimersByTimeAsync(QUOTA_MANUAL_REFRESH_THROTTLE);
  finishAcp(currentGroup("A", 11));
  await active;

  expect(acp).toHaveBeenCalledTimes(2);
  expect(native).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "preserves a full refresh during an ACP-only read (another ACP-only refresh queued last: %s)",
  async (targetedLast) => {
    const q = monitor();
    const { promise, resolve: finishAcp } = deferred<QuotaSnapshot>();
    const acp = vi.fn(() => promise);
    const codex = quotaReader("Codex plan", 7, NATIVE_CODEX);
    const readers = () => [codex, acp];
    const active = q.refresh(readers, acpOnly);
    await q.refresh(readers);
    if (targetedLast) await q.refresh(readers, acpOnly);
    expect(codex).not.toHaveBeenCalled();
    finishAcp(currentGroup("ACP plan", 23));
    await active;
    expect(acp).toHaveBeenCalledTimes(1);
    expect(codex).toHaveBeenCalledTimes(1);
    expect(q.state().rows.every((row) => row.availability === "available")).toBe(true);
  },
);

it("retries only the transient provider after TTL with bounded backoff, preserving its last sample", async () => {
  vi.useFakeTimers();
  const q = monitor();
  const old = Date.now() - QUOTA_AUTO_REFRESH_INTERVAL;
  q.accept(group(old, "ACP plan", 42));
  const codex = quotaReader("Codex plan", 7, NATIVE_CODEX);
  const acp = retryableReader("temporary failure");
  const readers = () => [codex, acp];
  await q.refresh(readers);
  expect(acpRow(q)).toMatchObject({
    observedAt: old,
    reason: "usage unavailable",
    windows: [{ label: "5h", usedPct: 42 }],
  });
  await vi.advanceTimersByTimeAsync(QUOTA_AUTO_REFRESH_INTERVAL - 1);
  await q.refresh(readers);
  expect(acp).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(acp).toHaveBeenCalledTimes(2);
  acp.mockImplementation(() => Promise.resolve(currentGroup("ACP plan", 26)));
  await vi.advanceTimersByTimeAsync(2 * QUOTA_AUTO_REFRESH_INTERVAL - 1);
  expect(acp).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(acp).toHaveBeenCalledTimes(3);
  expect(acpRow(q)).toMatchObject({
    availability: "available",
    windows: [{ label: "5h", usedPct: 26 }],
  });
  await vi.advanceTimersByTimeAsync(10 * QUOTA_AUTO_REFRESH_INTERVAL);
  expect(acp).toHaveBeenCalledTimes(3);
  expect(codex).toHaveBeenCalledTimes(1);
});

it("exhausts transient retries and does not retry an unconfigured provider", async () => {
  vi.useFakeTimers();
  const q = monitor();
  const codex = vi.fn(() =>
    Promise.resolve({ ...unavailable(NATIVE_CODEX), reason: "not configured" as const }),
  );
  const acp = retryableReader();
  await q.refresh(() => [codex, acp]);
  await vi.advanceTimersByTimeAsync(10 * QUOTA_AUTO_REFRESH_INTERVAL);
  expect(codex).toHaveBeenCalledTimes(1);
  expect(acp).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("stops retrying a provider once a passive sample restores it", async () => {
  vi.useFakeTimers();
  const q = monitor();
  const acp = retryableReader();
  await q.refresh(() => [undefined, acp]);
  await vi.advanceTimersByTimeAsync(1);
  q.accept(currentGroup("ACP plan", 23));
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(QUOTA_AUTO_REFRESH_INTERVAL);
  expect(acp).toHaveBeenCalledTimes(1);
});

it("stops scheduled retries, queued refreshes and active registry waits on shutdown", async () => {
  vi.useFakeTimers();
  const codex = retryableReader();
  let signal: AbortSignal | undefined;
  const acp = vi.fn((_ctx: boolean, abort: AbortSignal) => {
    signal = abort;
    return new Promise<QuotaSnapshot>(() => {});
  });
  const source = new QuotaAdapterRegistry<boolean>([
    { id: NATIVE_CODEX, isConfigured: () => true, fetchQuota: codex },
    { id: ACP, isConfigured: (ready) => ready, fetchQuota: acp },
  ]);
  const q = new Monitor(() => {}, source);
  await q.refresh(() => false);
  const active = q.refresh(() => true, { newlyReadable: [ACP] });
  await Promise.resolve();
  await q.refresh(() => true, { newlyReadable: [NATIVE_CODEX] });
  q.stop();
  await active;
  expect(signal?.aborted).toBe(true);
  expect(q.state().refreshing).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10 * QUOTA_AUTO_REFRESH_INTERVAL);
  expect(codex).toHaveBeenCalledTimes(1);
  expect(acp).toHaveBeenCalledTimes(1);
});

it("closes the Codex quota app-server on shutdown without waiting for RPC or timeout", async () => {
  vi.useFakeTimers();
  let reply: ((msg: codexRpc.RpcMessage) => void) | undefined;
  let disconnect: ((reason: string) => void) | undefined;
  const { promise: readStarted, resolve: markReadStarted } = deferred<void>();
  const write = vi.fn((msg: codexRpc.RpcMessage) => {
    if (msg.method === "initialize") reply?.({ id: msg.id, result: {} });
    if (msg.method === "account/rateLimits/read") markReadStarted();
  });
  const close = vi.fn(() => disconnect?.("closed"));
  vi.spyOn(codexRpc, "spawnAppServer").mockReturnValue({
    write,
    close,
    onMessage: (cb) => (reply = cb),
    onClose: (cb) => (disconnect = cb),
  });
  const source = new CodexQuotaSource();
  const q = new Monitor(() => {}, new QuotaAdapterRegistry([source]));
  const ongoing = q.refresh(() => undefined);
  await readStarted;
  expect(close).not.toHaveBeenCalled();
  q.stop();
  await ongoing;
  expect(close).toHaveBeenCalledTimes(1);
  expect(write.mock.calls.map(([msg]) => msg.method)).toEqual([
    "initialize",
    "initialized",
    "account/rateLimits/read",
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not spawn a Codex quota app-server for an already cancelled read", async () => {
  const spawn = vi.spyOn(codexRpc, "spawnAppServer").mockImplementation(() => {
    throw new Error("Unexpected quota app-server spawn");
  });
  await expect(codex.readCodexRateLimits({}, AbortSignal.abort())).resolves.toBeNull();
  expect(spawn).not.toHaveBeenCalled();
});

it("classifies an authenticated Codex read with no rate limit sample as transient", async () => {
  vi.spyOn(codex, "readCodexRateLimits").mockResolvedValue(null);
  expect(
    await new CodexQuotaSource().fetchQuota(undefined, new AbortController().signal),
  ).toMatchObject({
    provider: NATIVE_CODEX,
    availability: "unavailable",
    reason: "usage unavailable",
  });
});

it("gates CodexQuotaSource.isConfigured() on Codex auth state and recovers immediately once enabled", async () => {
  let authed = false;
  const source = new CodexQuotaSource(() => authed);
  const fetchSpy = vi
    .spyOn(source, "fetchQuota")
    .mockResolvedValue(codexQuota(codexLimits(18), Date.now()));
  const registry = new QuotaAdapterRegistry<undefined>([source]);
  const mon = new Monitor(() => {}, registry);

  expect(source.isConfigured()).toBe(false);
  await mon.refresh(() => undefined);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mon.state().rows).toEqual([
    expect.objectContaining({
      provider: NATIVE_CODEX,
      availability: "unavailable",
      reason: "not configured",
    }),
  ]);

  authed = true;
  expect(source.isConfigured()).toBe(true);
  await mon.refresh(() => undefined, { newlyReadable: [NATIVE_CODEX] });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(mon.state().rows).toEqual([
    expect.objectContaining({
      provider: NATIVE_CODEX,
      availability: "available",
      windows: [{ label: "5h", usedPct: 18 }],
    }),
  ]);
});
