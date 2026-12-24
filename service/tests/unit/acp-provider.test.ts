import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { testDirectory } from "./helpers/temp-directory";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import { resolveSupervisorEntry } from "../../src/acp-provider/acp/process";
import { ACP_PROTOCOL_VERSION, ACP_SDK_VERSION } from "../../src/acp-provider/primitives/constants";
import {
  acpRetryStatus,
  contextOverflow,
  parseAcpRetry,
  quotaExhaustion,
  ResourceExhaustionTracker,
} from "../../src/acp-provider/acp/quota";
import { decodeSessionState } from "../../src/acp-provider/acp/session-state";
import {
  costRatesFor,
  FALLBACK_MODELS,
  projectModels,
  PROVIDER_ID,
  resolveAcpModelId,
  restoreModels,
} from "../../src/acp-provider/primitives/models";
import { identifyAcpRoots } from "../../src/session/acp/process-exit";

it("projects sanitized native retry status until progress or prompt disposal", () => {
  const statuses: Array<string | undefined> = [];
  const exhausted: string[] = [];
  const retry =
    "I1210 14:03:41.126281 112132 machine_generate.go:597] Run: attempt 1 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s";
  const eof =
    'I1210 14:22:15.786070 114224 machine_generate.go:597] Run: attempt 2 failed (request failed: Post "https://example.invalid/private?value=sensitive": EOF), retrying in 5.236609016s';
  const tracker = new ResourceExhaustionTracker(
    (error) => exhausted.push(error),
    (status) => statuses.push(status),
  );
  expect(
    acpRetryStatus("I1210 14:21:30.403 http_helpers.go:818] URL: https://example.invalid"),
  ).toBeUndefined();
  expect(
    acpRetryStatus("Run: attempt 1 failed (429 RESOURCE_EXHAUSTED), retrying in 4s"),
  ).toBeUndefined();
  tracker.noteStderrLine(retry);
  tracker.noteStderrLine(retry);
  tracker.noteProgress();
  tracker.noteStderrLine(eof);
  tracker.dispose();
  tracker.noteStderrLine(retry);
  expect(statuses).toEqual([
    "Antigravity retry #1 in 4s · stream idle timeout",
    undefined,
    "Antigravity retry #2 in 5s · connection closed",
    undefined,
  ]);
  expect(exhausted).toEqual([]);
  expect(tracker.retryCount).toBe(0);
});

describe("absorbed ACP provider", () => {
  it("reports ACP SDK metadata from service/package.json and the protocol version used at initialize", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    expect(ACP_SDK_VERSION).toBe(manifest.dependencies["@agentclientprotocol/sdk"]);
    expect(ACP_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
    const dist = path.dirname(resolveSupervisorEntry());
    const entry = fs.readFileSync(path.join(dist, "pi-antigravity-acp.mjs"), "utf8");
    expect(entry).toContain(`"@agentclientprotocol/sdk":"${ACP_SDK_VERSION}"`);
  });

  it("keeps the native SDK out of the Pi loader and usable outside the checkout", () => {
    const dist = path.dirname(resolveSupervisorEntry());
    const entry = fs.readFileSync(path.join(dist, "pi-antigravity-acp.mjs"));
    const name = "pi-antigravity-acp-sdk.mjs";
    expect(entry.includes(name)).toBe(true);
    const dir = testDirectory("acp-sdk-");
    fs.copyFileSync(path.join(dist, name), path.join(dir, name));
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { planToolProjection } from './${name}'; console.log(JSON.stringify(planToolProjection([])))`,
      ],
      { cwd: dir, encoding: "utf8", timeout: 5000 },
    );
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout.trim()).toBe("[]");
  });

  it("requires an explicit native command at the supervisor boundary", () => {
    const result = spawnSync(
      process.execPath,
      [path.resolve("src/acp-provider/acp/supervisor.mjs"), "unused.mjs"],
      { timeout: 5000 },
    );
    expect(result.status).toBe(64);
  });

  it("resolves the bundled agy-acp-supervisor.mjs artifact and matches ACP process-tree isolation", () => {
    const supervisor = resolveSupervisorEntry();
    expect(path.basename(supervisor)).toBe("agy-acp-supervisor.mjs");
    expect(fs.existsSync(supervisor)).toBe(true);

    const rows = [
      { pid: 100, parent: 1, group: 100, zombie: false, command: "pi --mode rpc" },
      {
        pid: 200,
        parent: 100,
        group: 200,
        zombie: false,
        command: `${process.execPath} ${supervisor} --command /usr/local/bin/agy acp`,
      },
      {
        pid: 201,
        parent: 100,
        group: 100,
        zombie: false,
        command: `${process.execPath} /other/worker.mjs`,
      },
    ];
    expect([...identifyAcpRoots(rows, 100, { providerDir: path.dirname(supervisor) })]).toEqual([
      200,
    ]);
    expect([...identifyAcpRoots(rows, 100)]).toEqual([200]);
    const dir = path.dirname(supervisor);
    const alias = path.join(path.dirname(dir), path.basename(dir).toUpperCase());
    expect([...identifyAcpRoots(rows, 100, { providerDir: alias })]).toEqual(
      fs.existsSync(alias) ? [200] : [],
    );
  });

  it("resolves only Helium variants from the offline and discovered catalogs", () => {
    const efforts = ["low", "medium", "high", "xhigh"] as const;
    const discovered = projectModels(
      efforts.map((effort) => ({ modelId: `gemini-helium-${effort}`, name: "Gemini Helium" })),
    );
    expect(discovered).toHaveLength(1);
    const helium = FALLBACK_MODELS.find((model) => model.id === "gemini-helium")!;
    for (const model of [helium, discovered[0]]) {
      expect(model).toMatchObject({
        id: "gemini-helium",
        name: "Gemini Helium",
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
      for (const effort of efforts) {
        expect(resolveAcpModelId(model, effort)).toBe(`gemini-helium-${effort}`);
      }
    }
    const hydrogen = FALLBACK_MODELS.find((model) => model.id === "gemini-4-hydrogen")!;
    expect(resolveAcpModelId({ ...hydrogen, id: helium.id }, "xhigh")).toBe(helium.id);
  });

  it("projects Antigravity Claude Opus 5.5 and Sonnet 5.5 effort variants into canonical models and restores persisted catalogs", () => {
    const upstream = [
      { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
      { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
      { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
      { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
      { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
      { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    ];
    const projected = projectModels(upstream);
    expect(projected.map((m) => [m.id, m.name, m.reasoning])).toEqual([
      ["claude-opus-5-5", "Claude Opus 5.5", true],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5", true],
    ]);
    const [opus, sonnet] = projected;
    expect(opus.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "claude-opus-5-5-low",
      medium: "claude-opus-5-5-medium",
      high: "claude-opus-5-5-high",
      xhigh: null,
      max: null,
    });
    expect(opus.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
    expect(sonnet.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "claude-sonnet-5-5-low",
      medium: "claude-sonnet-5-5-medium",
      high: "claude-sonnet-5-5-high",
      xhigh: null,
      max: null,
    });

    for (const [model, base] of [
      [opus, "claude-opus-5-5"],
      [sonnet, "claude-sonnet-5-5"],
    ] as const) {
      expect(resolveAcpModelId(model, "low")).toBe(`${base}-low`);
      expect(resolveAcpModelId(model, "medium")).toBe(`${base}-medium`);
      expect(resolveAcpModelId(model, "high")).toBe(`${base}-high`);
      expect(resolveAcpModelId(model, undefined)).toBe(`${base}-medium`);
      expect(resolveAcpModelId(model, "minimal")).toBe(`${base}-low`);
      expect(resolveAcpModelId(model, "xhigh")).toBe(`${base}-high`);
    }
    // Cross-family stale thinkingLevelMap must not leak Opus variants onto Sonnet.
    expect(resolveAcpModelId({ ...opus, id: sonnet.id }, "high")).toBe(sonnet.id);

    // Round-trip restore of the canonical persisted catalog preserves exact variants & rates.
    expect(restoreModels(projected)).toEqual(projected);

    // Offline restore of a pre-fix persisted catalog (where Claude variants were saved as
    // separate reasoning:false models) collapses them into canonical reasoning models.
    const legacyStored = upstream.map(({ modelId, name }) => ({
      id: modelId,
      name,
      api: PROVIDER_ID,
      provider: PROVIDER_ID,
      reasoning: false,
    }));
    expect(restoreModels(legacyStored)).toEqual(projected);
  });

  it("groups non-parenthesized effort variants by ID base while keeping parenthesized special variants together", () => {
    const nonParenthesized = [
      { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 Low" },
      { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 Medium" },
      { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 High" },
    ];
    const projected = projectModels(nonParenthesized);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "claude-opus-5-5-low",
        medium: "claude-opus-5-5-medium",
        high: "claude-opus-5-5-high",
        xhigh: null,
        max: null,
      },
    });
    expect(
      restoreModels(
        nonParenthesized.map(({ modelId, name }) => ({
          id: modelId,
          name,
          api: PROVIDER_ID,
          provider: PROVIDER_ID,
          reasoning: false,
        })),
      ),
    ).toEqual(projected);

    const specialVariant = projectModels([
      { modelId: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
      { modelId: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
    ]);
    expect(specialVariant).toHaveLength(1);
    expect(specialVariant[0]).toMatchObject({
      id: "gemini-3.1-pro",
      name: "Gemini 3.1 Pro",
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "gemini-3.1-pro-low",
        medium: null,
        high: "gemini-pro-agent",
        xhigh: null,
        max: null,
      },
    });
  });

  it("projects discovered ACP models and tracks 429 retries, quota notices, and context overflow", () => {
    const state = decodeSessionState({
      sessionId: "acp-1",
      models: {
        currentModelId: "gemini-4-carbon-high",
        availableModels: [
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
        ],
      },
    });
    const projected = projectModels(state.models?.availableModels ?? []);
    expect(projected[0]).toMatchObject({
      id: "gemini-4-carbon",
      provider: PROVIDER_ID,
      reasoning: true,
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
    });
    expect(projected[1]).toMatchObject({
      id: "gemini-4-neon-medium",
      reasoning: true,
      cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
      thinkingLevelMap: { low: null, medium: "gemini-4-neon-medium", high: null },
    });
    for (const [id, input, output, cacheRead, cacheWrite] of [
      ["gemini-4-hydrogen-xhigh", 1.5, 7.5, 0.075, 0],
      ["gemini-2.5-flash-lite", 0.1, 0.4, 0.01, 0],
      ["claude-opus-5-5", 4, 20, 0.2, 5],
      ["gemini-4-argon", 0, 0, 0, 0],
    ] as const) {
      expect(costRatesFor(id)).toEqual({ input, output, cacheRead, cacheWrite });
    }
    expect(FALLBACK_MODELS.map(({ id }) => id)).not.toContain("gemini-4-argon");
    expect(FALLBACK_MODELS[0]?.id).toBe("gemini-3.8-flash");

    expect(
      quotaExhaustion(
        "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 2 hours, 30 minutes.",
        Date.UTC(2026, 11, 12, 0, 0, 0),
      ),
    ).toEqual({ resetAt: "2026-12-12T02:30:00.000Z" });
    expect(
      contextOverflow("The input token count exceeds the maximum number of tokens allowed (1000)."),
    ).toContain("Antigravity context overflow:");
    expect(parseAcpRetry("Encountered retryable api error. retrying in 1.5s")).toEqual({
      delayMs: 1500,
    });

    const fired: string[] = [];
    const tracker = new ResourceExhaustionTracker((msg) => fired.push(msg));
    for (let i = 0; i < 3; i++) {
      tracker.noteStderrLine("Error 429, Message: rate limited, Status: RESOURCE_EXHAUSTED");
      tracker.noteStderrLine("Encountered retryable api error. retrying in 2s");
    }
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain("Antigravity quota exceeded");
  });
});
