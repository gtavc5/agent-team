import { agyStubEnv, installAgyStub } from "../agy-stub";
import { resolveAgyCliBinary } from "../../src/acp-provider/agy";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi, afterEach } from "vitest";
import { ACP } from "../../src/acp-provider/primitives/constants";
import {
  AcpQuotaSource,
  parseAgyUsageQuota,
  readAgyUsage,
} from "../../src/server/acp-quota-source";

import { NATIVE_CODEX, unavailable, type QuotaSnapshot } from "../../src/quota/schema";
import { QuotaMonitor as Monitor } from "../../src/quota/monitor";
import { codexQuota, CodexQuotaSource } from "../../src/server/native-codex-quota";
import { ServerQuotaService } from "../../src/server/quota-service";
import * as codex from "../../src/session/codex";
import * as codexRpc from "../../src/session/codex-rpc";
import { QuotaAdapterRegistry } from "../../src/quota/registry";
import { deferred } from "./helpers/async";
import { setupProjects } from "./projectHarness";
import { testDirectory } from "./helpers/temp-directory";
import { appServerConnection } from "../snap/app-server-connection";
import { codexFields, codexFrames } from "./fixtures/codex-wire";

type Reader = () => Promise<QuotaSnapshot>;
type Readers = (Reader | undefined)[];
function monitor() {
  return new Monitor(
    () => {},
    new QuotaAdapterRegistry<Readers>(
      [NATIVE_CODEX, ACP].map((id, i) => ({
        id,
        isConfigured: (ctx) => !!ctx[i],
        fetchQuota: (ctx) => ctx[i]!(),
      })),
    ),
  );
}

// Recorded real `agy usage --json` output shape from agy 1.5.29 (`>= 1.5.28`).
function recordedAgyUsageJson(
  groups: Array<{
    name: string;
    buckets: Array<{
      id?: string;
      name?: string;
      window: string;
      remaining_fraction?: number;
      reset_time?: string;
    }>;
  }> = [
    {
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remaining_fraction: 0.053215865045785904,
          reset_time: "2026-12-13T00:32:57Z",
        },
        {
          id: "gemini-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remaining_fraction: 0.8877576589584351,
          reset_time: "2026-12-12T06:54:52Z",
        },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        {
          id: "3p-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remaining_fraction: 0.28585776686668396,
          reset_time: "2026-12-15T05:21:47Z",
        },
        {
          id: "3p-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remaining_fraction: 1,
        },
      ],
    },
  ],
) {
  return {
    conversation_id: "00000000-0000-0000-0000-000000000000",
    status: "SUCCESS" as const,
    response: "",
    duration_seconds: 0.41,
    num_turns: 0,
    usage: {},
    command: {
      name: "usage" as const,
      data: {
        description: "Account usage summary",
        groups,
      },
    },
  };
}

it("skips agy buckets without a fraction and drops empty groups, preserving explicit zero", () => {
  const raw = recordedAgyUsageJson([
    { name: "A", buckets: [{ window: "weekly" }, { window: "5h", remaining_fraction: 0 }] },
    { name: "B", buckets: [{ window: "weekly" }] },
  ]);
  expect(parseAgyUsageQuota(raw)).toMatchObject({
    availability: "available",
    groups: [{ name: "A", windows: [{ label: "5h", usedPct: 100 }] }],
  });
});

it("reports unavailable when agy omits every fraction", () => {
  const raw = recordedAgyUsageJson([{ name: "A", buckets: [{ window: "weekly" }] }]);
  expect(parseAgyUsageQuota(raw)).toMatchObject({ availability: "unavailable", groups: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("preserves setup status, recorded agy balances and distinct Pi groups in project status", async () => {
  let hasAcpModels = false;
  const env = agyStubEnv(testDirectory("quota-runtime-"));
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  expect(resolveAgyCliBinary()).toBeUndefined();

  const source = new AcpQuotaSource(() => hasAcpModels);
  const registry = new QuotaAdapterRegistry([source], 250);
  // When no ACP models are configured, reason is "not configured" and agy is never spawned.
  expect(await registry.read(ACP, undefined)).toMatchObject({
    availability: "unavailable",
    reason: "not configured",
  });

  // When ACP models are configured but the native agy runtime is missing, reason is "waiting for provider setup".
  hasAcpModels = true;
  expect(await registry.read(ACP, undefined)).toMatchObject({
    availability: "unavailable",
    reason: "waiting for provider setup",
  });

  installAgyStub(env.YAAT_AGY_BIN);
  expect(resolveAgyCliBinary()).toBe(env.YAAT_AGY_BIN);
  const a = parseAgyUsageQuota(recordedAgyUsageJson());
  expect(a.groups).toEqual([
    {
      name: "Gemini Models",
      windows: [
        { label: "weekly", usedPct: 95, resetsAt: Date.parse("2026-12-13T00:32:57Z") },
        { label: "5h", usedPct: 11, resetsAt: Date.parse("2026-12-12T06:54:52Z") },
      ],
    },
    {
      name: "Claude",
      windows: [
        { label: "weekly", usedPct: 71, resetsAt: Date.parse("2026-12-15T05:21:47Z") },
        { label: "5h", usedPct: 0 },
      ],
    },
  ]);

  // Preserves distinct colliding "Claude" group names without merging them.
  const collision = parseAgyUsageQuota(
    recordedAgyUsageJson([
      { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.6 }] },
      { name: "Claude", buckets: [{ window: "5h", remaining_fraction: 0.4 }] },
    ]),
  );
  expect(collision.groups.map((g) => g.name)).toEqual(["Claude and GPT models", "Claude"]);

  // Pi publishes normalized group keys to the monitor, which project status then reads.
  const service = new ServerQuotaService({
    geminiPriority: () => undefined,
    hasCodexQuota: () => false,
    hasAcpQuota: () => true,
    dispatchAllowed: () => true,
    isClosing: () => false,
    hasClients: () => false,
    piHomeDir: testDirectory("quota-pi-auth-"),
    broadcastQuota: () => {},
  });
  const receive = service.hostCallbacks()!.pi;
  const now = Date.now();
  const sample = group(now, "Claude and GPT models", 35, ACP);
  receive(sample);
  const acpRows = () => service.monitor.state().rows.filter((row) => row.provider === ACP);
  expect(acpRows().map((row) => row.name)).toEqual(["Claude"]);
  expect(sample.groups[0].name).toBe("Claude and GPT models");

  receive({
    ...sample,
    groups: [
      { name: "Claude and GPT models", windows: [{ label: "5h", usedPct: 30 }] },
      { name: "Claude", windows: [{ label: "5h", usedPct: 40 }] },
    ],
  });
  expect(acpRows()).toMatchObject([
    { name: "Claude", windows: [{ label: "5h", usedPct: 40 }] },
    { name: "Claude and GPT models", windows: [{ label: "5h", usedPct: 30 }] },
  ]);

  const h = setupProjects();
  h.host.projectDefaults = () => ({ quota_details_in_context: true });
  const { lead } = h.create("project");
  h.host.quotaState = () => service.state();
  const collisionStatus = await h.call(lead, "project_status");
  expect(collisionStatus).toContain("- antigravity-acp/Claude and GPT: 5h 70% left");
  expect(collisionStatus).toContain("- antigravity-acp/Claude: 5h 60% left");

  // Rounding keeps non-zero remainder below 100%.
  for (const [remaining_fraction, usedPct] of [
    [0.004, 99],
    [0, 100],
  ] as const) {
    expect(
      parseAgyUsageQuota(
        recordedAgyUsageJson([{ name: "A", buckets: [{ window: "5h", remaining_fraction }] }]),
      ).groups[0].windows[0].usedPct,
    ).toBe(usedPct);
  }

  expect(
    parseAgyUsageQuota(
      recordedAgyUsageJson([{ name: "bad", buckets: [{ window: "5h", remaining_fraction: -1 }] }]),
    ),
  ).toMatchObject({ availability: "unavailable", groups: [] });
  await expect(readAgyUsage(process.env, AbortSignal.abort())).resolves.toBeNull();
  expect((await registry.read("other", undefined)).availability).toBe("unsupported");
});

it("spawns agy usage --json from a path with spaces while clearing GEMINI_HOME unless opted in", async () => {
  const spacedDir = testDirectory("agy quota space ");
  const isWin = process.platform === "win32";
  const scriptJs = path.join(spacedDir, "probe.js");
  fs.writeFileSync(
    scriptJs,
    `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), geminiHome: process.env.GEMINI_HOME ?? null }));\n`,
  );
  const cli = path.join(spacedDir, isWin ? "agy.cmd" : "agy");
  if (isWin) {
    fs.writeFileSync(cli, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`);
  } else {
    fs.writeFileSync(cli, `#!${process.execPath}\nrequire(${JSON.stringify(scriptJs)});\n`, {
      mode: 0o755,
    });
  }

  expect(
    await readAgyUsage({
      ...process.env,
      YAAT_AGY_BIN: cli,
      GEMINI_HOME: "/tmp/isolated-acp-store",
      YAAT_AGY_USAGE_KEEP_GEMINI_HOME: undefined,
    }),
  ).toEqual({ args: ["usage", "--json"], geminiHome: null });

  expect(
    await readAgyUsage({
      ...process.env,
      YAAT_AGY_BIN: cli,
      GEMINI_HOME: "/tmp/isolated-acp-store",
      YAAT_AGY_USAGE_KEEP_GEMINI_HOME: "1",
    }),
  ).toEqual({ args: ["usage", "--json"], geminiHome: "/tmp/isolated-acp-store" });

  // Epoch-zero reset_time is omitted rather than surfaced as 1970.
  expect(
    parseAgyUsageQuota(
      recordedAgyUsageJson([
        {
          name: "Gemini Models",
          buckets: [{ window: "5h", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" }],
        },
      ]),
    ).groups[0].windows[0],
  ).toEqual({ label: "5h", usedPct: 50 });
});

function recordedLimits(name: string) {
  const limits = codexFrames(name).find((frame) => frame.method === "account/rateLimits/updated")
    ?.params.rateLimits;
  if (!limits) throw new Error(`No rate limits recorded in ${name}`);
  return limits;
}

const usageLimitWindows = [
  { label: "5h", usedPct: 100, resetsAt: 1795957200000 },
  { label: "weekly", usedPct: 41, resetsAt: 1796475600000 },
];

function group(at: number, name: string, pct: number, provider = ACP as string): QuotaSnapshot {
  const groups = [{ name, windows: [{ label: "5h", usedPct: pct }] }];
  return { provider, observedAt: at, availability: "available", groups };
}
const currentGroup = (name: string, pct: number, provider?: string) =>
  group(Date.now(), name, pct, provider);
it("keeps groups and providers independent and never revives an unavailable row from passive evidence", async () => {
  const q = monitor();
  const now = Date.now();
  const sample = group(now, "A", 31);
  q.accept(sample);
  q.accept(group(now - 10, "B", 54));
  q.accept(group(now - 5, "A", 99));
  const native = codexQuota({ ...recordedLimits("usage-limit"), limitId: "account" }, now);
  const nativeReader = () => Promise.resolve(native);
  await q.refresh(() => [nativeReader]);
  q.accept(sample);
  const row = (name: string) => q.state().rows.find((row) => row.name === name);
  expect(row("A")).toMatchObject({
    observedAt: now,
    availability: "unavailable",
    windows: [{ label: "5h", usedPct: 31 }],
  });
  expect(row("B")).toMatchObject({ observedAt: now - 10, windows: [{ usedPct: 54 }] });
  expect(row("account")?.provider).toBe(NATIVE_CODEX);
  expect(row("account")?.windows).toEqual(usageLimitWindows);
  await q.refresh(() => [nativeReader, () => Promise.resolve(group(now - 1, "A", 81))], {
    newlyReadable: [ACP],
  });
  expect(row("A")).toMatchObject({
    availability: "available",
    observedAt: now,
    windows: [{ usedPct: 31 }],
  });
});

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
  const full = recordedLimits("usage-limit");
  const weekly = recordedLimits("steer");
  const source = new CodexQuotaSource();
  q.accept(source.snapshot(full, at - 1));
  // Inject a missing primary while updating the weekly slot from the other session.
  q.accept(source.snapshot({ ...weekly, primary: null, secondary: weekly.primary }, at, true));
  expect(q.state().rows.find((r) => r.provider === NATIVE_CODEX)?.windows).toEqual([
    usageLimitWindows[0],
    { label: "weekly", usedPct: 12, resetsAt: 1794204562000 },
  ]);
});
it("closes the Codex quota app-server on shutdown without waiting for RPC or timeout", async () => {
  vi.useFakeTimers();
  const { promise: readStarted, resolve: markReadStarted } = deferred<void>();
  const write = vi.fn((msg: codexRpc.RpcMessage) => {
    if (msg.method === "initialize")
      conn.deliver({ id: msg.id, result: codexFields("initialize") });
    if (msg.method === "account/rateLimits/read") markReadStarted();
  });
  const conn = appServerConnection(write);
  const close = vi.spyOn(conn.transport, "close");
  vi.spyOn(codexRpc, "spawnAppServer").mockReturnValue(conn.transport);
  const q = new Monitor(() => {}, new QuotaAdapterRegistry([new CodexQuotaSource()]));
  const ongoing = q.refresh(() => undefined);
  await q.refresh(() => undefined, { newlyReadable: [NATIVE_CODEX] });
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
  expect(write.mock.lastCall?.[0].params).toEqual({ excludeResetCreditDetails: true });
  expect(vi.getTimerCount()).toBe(0);
});

it("does not spawn a Codex quota app-server for an already cancelled read", async () => {
  const spawn = vi.spyOn(codexRpc, "spawnAppServer").mockImplementation(() => {
    throw new Error("Unexpected quota app-server spawn");
  });
  await expect(codex.readCodexRateLimits({}, AbortSignal.abort())).resolves.toBeNull();
  expect(spawn).not.toHaveBeenCalled();
});

it("gates CodexQuotaSource.isConfigured() on Codex auth state and recovers immediately once enabled", async () => {
  let authed = false;
  const source = new CodexQuotaSource(() => authed);
  vi.spyOn(codex, "readCodexRateLimits").mockResolvedValue(recordedLimits("usage-limit"));
  const fetchSpy = vi.spyOn(source, "fetchQuota");
  const registry = new QuotaAdapterRegistry<undefined>([source]);
  const mon = new Monitor(() => {}, registry);

  expect(source.isConfigured()).toBe(false);
  await mon.refresh(() => undefined);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mon.state().rows[0]).toMatchObject({ provider: NATIVE_CODEX, reason: "not configured" });

  authed = true;
  expect(source.isConfigured()).toBe(true);
  await mon.refresh(() => undefined, { newlyReadable: [NATIVE_CODEX] });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(mon.state().rows[0]).toMatchObject({
    availability: "available",
    windows: usageLimitWindows,
  });
});

it("deduplicates Codex rows in ServerQuotaService.state() while preserving providerForModel", () => {
  let nativeConfigured = false;
  const piHomeDir = testDirectory("quota-pi-");
  const auth = path.join(piHomeDir, "auth.json");
  const service = new ServerQuotaService({
    geminiPriority: () => undefined,
    hasCodexQuota: () => nativeConfigured,
    dispatchAllowed: () => true,
    isClosing: () => false,
    hasClients: () => false,
    piHomeDir,
    hostPiAgentDir: piHomeDir,
    broadcastQuota: () => {},
  });
  const codexProviders = () =>
    service
      .state()
      .rows.filter((r) => r.provider === NATIVE_CODEX || r.provider === "openai-codex")
      .map((r) => r.provider);

  // Cold start with neither Codex configured keeps native-codex as the sole unconfigured row.
  expect(codexProviders()).toEqual([NATIVE_CODEX]);
  expect(service.providerForModel("openai-codex/gpt-5.4")).toBe("openai-codex");

  // Cold start / unconfigured native-codex falls back to openai-codex once Pi openai-codex is configured or observed.
  fs.writeFileSync(
    auth,
    JSON.stringify({
      "openai-codex": { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
    }),
  );
  expect(codexProviders()).toEqual(["openai-codex"]);
  service.onCodexQuotaChanged(false, false);
  service.monitor.accept(currentGroup("Codex", 25, "openai-codex"));
  fs.unlinkSync(auth);
  expect(codexProviders()).toEqual(["openai-codex"]);

  // Once native-codex is configured, it wins over openai-codex while providerForModel stays intact.
  nativeConfigured = true;
  service.monitor.accept(codexQuota(recordedLimits("steer")));
  expect(codexProviders()).toEqual([NATIVE_CODEX]);
  expect(service.providerForModel("openai-codex/gpt-5.4")).toBe("openai-codex");
});
