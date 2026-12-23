import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/config";
import { describeModelDiscovery, probeModelDiscovery } from "../../src/server/model-discovery";
import * as codex from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import { startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

const secret = "test-credential-never-returned-by-model-discovery";
let base: string;

const authState = (
  status: codex.CodexAuthState["status"],
  extra: Partial<codex.CodexAuthState> = {},
): codex.CodexAuthState => ({
  cliAvailable: status !== "unavailable",
  authenticated: status === "authenticated",
  status,
  checkedAt: 1,
  ...extra,
});

beforeEach(() => {
  base = testDirectory("yaat-model-discovery-test-");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\n");
  vi.stubEnv("HOME", base);
  vi.stubEnv("USERPROFILE", base);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("OPENAI_API_KEY", undefined);
  vi.stubEnv("CODEX_API_KEY", undefined);
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue(authState("unauthenticated"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const piModel = { id: "demo/model", provider: "demo", modelId: "model" };

function mockPiModels() {
  return vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([piModel]);
}

describe("probeModelDiscovery", () => {
  it("distinguishes an actual Pi spawn ENOENT from an unauthenticated Codex CLI", async () => {
    vi.stubEnv("PATH", base);
    vi.stubEnv("YAAT_PI_BIN", undefined);
    const result = await probeModelDiscovery(loadConfig(base), base);
    expect(result.models).toEqual([]);
    expect(result.defaultModel).toBeNull();
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "pi_cli_missing",
      "codex_unauthenticated",
    ]);
    expect(result.issues[0].nextStep).toContain("scripts/yaat-service.sh install");
    expect(result.issues[0]).toMatchObject({
      stage: "model-discovery",
      code: "pi_cli_missing",
      value: "pi",
      source: "pi-cli",
      impact: "The service could not start Pi: the executable was not found.",
    });
  });

  it("preserves the available fallback for a stale configured default without echoing its value", async () => {
    fs.writeFileSync(path.join(base, "config.toml"), `[projects]\nmodel = "${secret}"\n`);
    mockPiModels();
    const result = await probeModelDiscovery(loadConfig(base), base);
    expect(result.defaultModel).toBe("demo/model");
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "configured_model_unavailable",
        source: "projects.model",
        value: null,
      }),
    );
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe("describeModelDiscovery", () => {
  it("does not claim a canonical default when only a single physical ACP variant exists", () => {
    const canonical = "antigravity-acp/gemini-4-neon";
    const physical = `${canonical}-medium`;
    fs.writeFileSync(path.join(base, "config.toml"), `[projects]\nmodel = "${canonical}"\n`);
    const result = describeModelDiscovery(
      loadConfig(base),
      [{ id: physical, label: "Neon", backend: "pi", effortLevels: ["medium"] }],
      undefined,
      "authenticated",
    );
    expect(result.defaultModel).toBe(physical);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "configured_model_unavailable", source: "projects.model" }),
    );
  });
});

describe("Server model discovery", () => {
  it.each([
    ["pi_unauthenticated", undefined],
    ["pi_catalog_failed", Object.assign(new Error(secret), { code: "ENOENT", syscall: "open" })],
  ])("reports %s for a default and rejects an explicit unknown model", async (code, failure) => {
    const catalog = vi.spyOn(LocalHost.prototype, "discoverPiModels");
    if (failure) catalog.mockRejectedValue(failure);
    else catalog.mockResolvedValue([]);
    vi.mocked(codex.probeCodexAuth).mockResolvedValue(authState("error", { error: secret }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await using client = await startSeededServer(base);
    const snapshot = client.server.modelDiscoverySnapshot();
    expect(snapshot).toMatchObject({ models: [], defaultModel: null });
    expect(snapshot.issues.map((issue) => issue.code)).toEqual([code, "codex_auth_failed"]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    for (const [model, expected] of [
      [undefined, code],
      [secret, "invalid_explicit_model"],
    ]) {
      client.send({ type: "create_project", root: null, cwd: base, name: "default", model });
      expect(await client.next("error")).toMatchObject({ issue: { code: expected } });
    }
    expect(client.all("workspace_created")).toEqual([]);
    expect(JSON.stringify(client.frames)).not.toContain(secret);
    expect(JSON.stringify(client.frames)).not.toContain("gpt-6.2-sol[1m]");
  });
});
