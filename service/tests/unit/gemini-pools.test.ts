import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { catalogMatch, dedupeLogicalModels } from "../../../shared/models";
import { FALLBACK_MODELS, resolveAcpModelId } from "../../src/acp-provider/primitives/models";
import {
  clampGeminiEffort,
  DEFAULT_GEMINI_POOL_PRIORITY,
  geminiEffortLevels,
  GeminiPoolRouter,
  type GeminiPool,
} from "../../src/quota/gemini-pools";
import { setupProjects } from "./projectHarness";
import type { QuotaRow, QuotaState } from "../../src/quota/schema";
import { canonicalizeModelId, selectDefaultModel } from "../../src/session/model-selection";
import * as codex from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

const [agy, ultra] = DEFAULT_GEMINI_POOL_PRIORITY;
const slug = "gemini-4-neon";
const a = `${agy}/${slug}`,
  u = `${ultra}/${slug}`;
const models = [agy, ultra].map((provider) => ({
  provider,
  id: `${provider}/${slug}`,
  modelId: slug,
}));
const acpRow = (name: string, pct: number, resetsAt: number): QuotaRow => ({
  provider: agy,
  name,
  windows: [{ label: "5h", usedPct: pct, resetsAt }],
  availability: "available",
  observedAt: Date.now(),
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("keeps Neon and Helium xhigh selectable, clamps minimal to low, and routes to ACP before live discovery", () => {
  const neon = FALLBACK_MODELS.find((model) => model.id === slug)!;
  expect(geminiEffortLevels(a)).toContain("xhigh");
  expect(clampGeminiEffort(a, "xhigh")).toBe("xhigh");
  expect(resolveAcpModelId(neon, "xhigh")).toBe("gemini-4-neon-xhigh");
  expect(clampGeminiEffort(a, "xhigh", ["low", "medium", "high"])).toBe("high");
  expect(clampGeminiEffort(`${agy}/gemini-4-carbon`, "xhigh")).toBe("high");

  const heliumAcp = `${agy}/gemini-helium`;
  const heliumUltra = `${ultra}/gemini-helium`;
  const helium = FALLBACK_MODELS.find((model) => model.id === "gemini-helium")!;
  expect(geminiEffortLevels(heliumAcp)).toEqual(["low", "medium", "high", "xhigh"]);
  expect(geminiEffortLevels(heliumUltra)).toEqual(["low", "medium", "high", "xhigh"]);
  expect(clampGeminiEffort(heliumAcp, "xhigh")).toBe("xhigh");
  expect(clampGeminiEffort(heliumAcp, "minimal")).toBe("low");
  expect(resolveAcpModelId(helium, "xhigh")).toBe("gemini-helium-xhigh");
  expect(resolveAcpModelId(helium, "minimal")).toBe("gemini-helium-low");
  expect(catalogMatch([heliumAcp], heliumUltra)).toBe(heliumAcp);
  expect(catalogMatch([heliumUltra], heliumAcp)).toBe(heliumUltra);
  expect(dedupeLogicalModels([{ id: heliumAcp }, { id: heliumUltra }]).map((m) => m.id)).toEqual([
    heliumAcp,
  ]);
  expect(
    dedupeLogicalModels([{ id: heliumAcp }, { id: heliumUltra }], [heliumUltra]).map((m) => m.id),
  ).toEqual([heliumUltra]);
});

it("selects only catalogued shared models by priority, readiness and the Gemini group quota", () => {
  const now = Date.now();
  vi.useFakeTimers({ now, toFake: ["Date"] });
  const rows = [acpRow("Claude", 100, now + 50000), acpRow("Gemini Models", 99, now + 30000)];
  let priority: readonly GeminiPool[] = DEFAULT_GEMINI_POOL_PRIORITY;
  let ready = true;
  const router = new GeminiPoolRouter({
    priority: () => priority,
    acpReady: () => ready,
    acpRows: () => rows,
    changed: () => {},
  });
  expect(router.catalogKnown).toBe(false);
  for (const id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-helium"]) {
    const acpModel = `${agy}/${id}`;
    const ultraModel = `${ultra}/${id}`;
    router.setModels([{ id: acpModel }, { id: ultraModel }]);
    expect(router.select(ultraModel)).toEqual({ model: acpModel });
    ready = false;
    expect(router.select(ultraModel)).toEqual({ model: ultraModel });
    ready = true;
  }
  router.setModels(models);
  priority = [ultra, agy];
  expect(router.select(a)).toEqual({ model: u });
  ready = false;
  expect(router.select(a, a)).toEqual({ model: u });
  expect(router.select(`${ultra}/gemini-3.5-flash-lite`)).toBeUndefined();
  expect(router.select(`other/${slug}`)).toBeUndefined();
  router.setModels([models[0]]);
  expect(router.select(u)).toBeUndefined();
  expect(selectDefaultModel(["other/model", a], u)).toBe(u);
  expect(catalogMatch([a], `${ultra}/gemini-3.5-flash-lite`)).toBeUndefined();
  expect(clampGeminiEffort(u, "high", ["low", "medium"])).toBe("medium");
  router.setModels(models);
  ready = true;
  priority = DEFAULT_GEMINI_POOL_PRIORITY;
  rows[1].windows[0].usedPct = 100;
  expect(router.select(a)).toEqual({ model: u });
  router.unavailable(u);
  expect(router.select(a)).toEqual({ model: a, retryAt: now + 30000 });
  vi.setSystemTime(now + 30000);
  expect(router.select(a)).toEqual({ model: a });
});

it("canonicalizes legacy ACP variants without changing providers or inventing a canonical default", () => {
  expect(canonicalizeModelId([u, a], `${a}-high`)).toBe(a);
  expect(canonicalizeModelId([a], u)).toBe(u);
  expect(canonicalizeModelId([a], `${a}-high`)).toBe(a);
  expect(canonicalizeModelId([`${a}-medium`], `${a}-medium`)).toBe(`${a}-medium`);
  expect(canonicalizeModelId([`${a}-medium`], `${a}-high`)).toBeUndefined();
  expect(canonicalizeModelId([`${a}-medium`], a)).toBeUndefined();
});

it("keeps a configured project default and named worker preset valid when only the alternate physical pool is advertised", async () => {
  const h = setupProjects();
  h.host.modelOptions = () => [
    { id: a, backend: "pi", label: "Neon", effortLevels: ["low", "medium", "high"] },
  ];
  h.host.projectDefaults = () => ({ model: u, effort: "xhigh", quota_details_in_context: false });
  h.host.agentPresets = () => [
    { name: "Worker", model: u, effort: "xhigh", avatar: "W", color: "red" },
  ];
  const { lead } = h.create("routing");
  expect(lead.resolveAgent()?.info.model).toBe(u);
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "worker",
    task: "review",
    preset: "Worker",
  });
  const worker = h.workers()[0].resolveAgent()!;
  expect(worker.info.model).toBe(u);
  expect(worker.session.getState().config.effort).toBe("xhigh");
});

it("publishes the same Ultra availability, reset and active pool to a live sidebar and reconnecting client", async () => {
  const base = testDirectory("gemini-quota-");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\n[pi.acp.proxy]\nenabled = false\n");
  vi.stubEnv("YAAT_AGY_BIN", "");
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue(models);
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
    cliAvailable: false,
    authenticated: false,
    status: "unavailable",
    checkedAt: 1,
  });
  await using client = await startSeededServer(base);
  const router = client.server["quotaService"].geminiPools;
  const row = (quota: unknown) => (quota as QuotaState).rows.find((r) => r.provider === ultra);
  expect(row(client.init.quota)).toMatchObject({ availability: "available", windows: [] });
  router.activated(u);
  await vi.waitFor(() =>
    expect(row(client.all("quota_snapshot").at(-1)?.quota)).toMatchObject({ active: true }),
  );
  const reset = Date.now() + 3600000;
  router.exhausted(u, reset);
  const reconnect = await connectClient(client.port);
  const fresh = row(reconnect.init.quota);
  expect(fresh).toMatchObject({ windows: [{ usedPct: 100, resetsAt: reset }] });
  expect(fresh?.active).toBeUndefined();
  expect(row(client.all("quota_snapshot").at(-1)?.quota)).toEqual(fresh);
  router.unavailable(u);
  await vi.waitFor(() =>
    expect(row(client.all("quota_snapshot").at(-1)?.quota)).toMatchObject({
      availability: "unavailable",
      windows: [],
    }),
  );
});
