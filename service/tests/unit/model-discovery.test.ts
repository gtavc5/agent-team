import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/config";
import type { RuntimeReport } from "../../src/server/diagnostics";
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
  it.each([
    ["unauthenticated", "codex_unauthenticated", "info"],
    ["unavailable", "codex_cli_missing", "info"],
    ["error", "codex_auth_failed", "warning"],
  ] as const)(
    "classifies Codex probe status %s with usable Pi models",
    async (status, code, severity) => {
      mockPiModels();
      vi.mocked(codex.probeCodexAuth).mockResolvedValue(authState(status));
      const result = await probeModelDiscovery(loadConfig(base), base);
      expect(result.issues).toEqual([expect.objectContaining({ code, severity })]);
    },
  );

  it.each(["default", "override", "OPENAI_API_KEY", "CODEX_API_KEY"])(
    "warns about unauthenticated Codex when local credentials are indicated by %s",
    async (credential) => {
      mockPiModels();
      if (credential === "default" || credential === "override") {
        const home = path.join(base, credential === "default" ? ".codex" : "custom-codex");
        if (credential === "override") vi.stubEnv("CODEX_HOME", home);
        fs.mkdirSync(home);
        fs.writeFileSync(path.join(home, "auth.json"), secret);
      } else {
        vi.stubEnv(credential, secret);
      }
      const result = await probeModelDiscovery(loadConfig(base), base);
      expect(result.issues).toEqual([
        expect.objectContaining({ code: "codex_unauthenticated", severity: "warning" }),
      ]);
      expect(JSON.stringify(result)).not.toContain(secret);
    },
  );

  it.each([
    ["projects.model", '[projects]\nmodel = "gpt-6-astra"'],
    [
      "agent_presets",
      '[[agent_presets]]\nname = "Codex"\navatar = "C"\ncolor = "blue"\nmodel = "gpt-6-astra"',
    ],
  ])("warns when a native Codex model is configured in %s", async (_, config) => {
    mockPiModels();
    fs.writeFileSync(path.join(base, "config.toml"), config);
    const result = await probeModelDiscovery(loadConfig(base), base);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "codex_unauthenticated", severity: "warning" }),
    );
  });

  it("warns when a live agent uses native Codex even without a configured model", async () => {
    mockPiModels();
    const config = loadConfig(base);
    const { models } = await probeModelDiscovery(config, base);
    const result = describeModelDiscovery(config, models, undefined, "unauthenticated", {
      liveBackends: ["codex"],
    });
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "codex_unauthenticated", severity: "warning" }),
    ]);
  });

  it("forwards distinct preset models to Pi discovery without treating Pi Codex as native Codex", async () => {
    const discoverPiModels = mockPiModels();
    const model = "openai-codex/gpt-6.3-astra";
    const preset = (name: string, id?: string) =>
      `[[agent_presets]]\nname = "${name}"\navatar = "A"\ncolor = "blue"\n${id ? `model = "${id}"\n` : ""}`;
    fs.writeFileSync(
      path.join(base, "config.toml"),
      [
        '[projects]\nmodel = "openai-codex/gpt-6-astra"',
        preset("A", model),
        preset("B"),
        preset("C", model),
      ].join("\n"),
    );
    const result = await probeModelDiscovery(loadConfig(base), base);
    expect(discoverPiModels).toHaveBeenCalledWith(
      expect.objectContaining({
        piPresetModels: [model],
        piSubagents: {
          delegation: "proactive",
          advertise: ["scout", "worker", "reviewer", "oracle"],
        },
      }),
    );
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "codex_unauthenticated", severity: "info" }),
    );
  });

  it("only treats disabled Pi as informational when native Codex works and Pi is not referenced", async () => {
    fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
    vi.mocked(codex.probeCodexAuth).mockResolvedValue(authState("authenticated"));
    const config = loadConfig(base);
    const result = await probeModelDiscovery(config, base);
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "pi_disabled", severity: "info" }),
    ]);
    const live = describeModelDiscovery(config, result.models, result.issues[0], "authenticated", {
      liveBackends: ["pi"],
    });
    expect(live.issues[0].severity).toBe("warning");
    config.projects.model = piModel.id;
    const configured = await probeModelDiscovery(config, base);
    expect(configured.issues[0].severity).toBe("warning");
  });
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

  it("enables Pi discovery by default when [pi] is omitted and skips it when [pi].enabled = false", async () => {
    fs.writeFileSync(path.join(base, "config.toml"), "");
    mockPiModels();
    const enabled = await probeModelDiscovery(loadConfig(base), base);
    expect(enabled.models.map((m) => m.id)).toContain(piModel.id);

    fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
    const catalog = vi.spyOn(LocalHost.prototype, "discoverPiModels");
    catalog.mockClear();
    const result = await probeModelDiscovery(loadConfig(base), base);
    expect(catalog).not.toHaveBeenCalled();
    expect(result.defaultModel).toBeNull();
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "pi_disabled",
      "codex_unauthenticated",
    ]);
    expect(result.issues.map((issue) => issue.severity)).toEqual(["warning", "warning"]);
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

describe("Server model discovery", () => {
  it("retains a warning after observing Codex authentication and then losing it", async () => {
    mockPiModels();
    const auth = vi.mocked(codex.probeCodexAuth);
    await using server = await startSeededServer(base);
    const url = `http://127.0.0.1:${server.port}/api/diagnostics`;
    const text = await (await fetch(`${url}?format=text`)).text();
    expect(text).toContain("[info] [model-discovery/codex_unauthenticated]");
    expect(text).toContain("Next: Run npx codex login");
    const issues = async () => ((await (await fetch(url)).json()) as RuntimeReport).issues;
    const unauthenticated = (severity: string) =>
      expect.objectContaining({ code: "codex_unauthenticated", severity }) as unknown;
    expect(await issues()).toContainEqual(unauthenticated("info"));
    for (const status of ["authenticated", "unauthenticated"] as const) {
      const authenticated = status === "authenticated";
      auth.mockResolvedValue(authState(status));
      server.send({ type: "recheck_codex_auth" });
      expect(await server.next("codex_auth_update")).toMatchObject({
        codexAuth: { authenticated },
      });
    }
    expect(await issues()).toContainEqual(unauthenticated("warning"));
  });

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

  it("preserves pi_disabled on the model-less project error path when Codex is unauthenticated", async () => {
    fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
    const catalog = vi.spyOn(LocalHost.prototype, "discoverPiModels");
    vi.mocked(codex.probeCodexAuth).mockResolvedValue(authState("unauthenticated"));
    await using client = await startSeededServer(base);
    expect(catalog).not.toHaveBeenCalled();
    const snapshot = client.server.modelDiscoverySnapshot();
    expect(snapshot).toMatchObject({ models: [], defaultModel: null });
    expect(snapshot.issues.map((issue) => issue.code)).toEqual([
      "pi_disabled",
      "codex_unauthenticated",
    ]);
    client.send({ type: "create_project", root: null, cwd: base, name: "disabled-pi" });
    expect(await client.next("error")).toMatchObject({ issue: { code: "pi_disabled" } });
    expect(client.all("workspace_created")).toEqual([]);
  });
});
