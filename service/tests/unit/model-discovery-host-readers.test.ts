import { afterEach, describe, expect, it, vi } from "vitest";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { CodexSession } from "../../src/session/codex";
import { PiSession } from "../../src/session/pi";
import { testDirectory } from "./helpers/temp-directory";

describe("LocalHost reader aggregation", () => {
  const hosts: LocalHost[] = [];
  afterEach(async () => {
    await Promise.allSettled(hosts.splice(0).map((h) => h.close()));
  });

  it("aggregates available models, live backends, and setPiConfig by workspace filter", async () => {
    const cwd = testDirectory("yaat-host-readers-");
    const host = new LocalHost("local", "Local");
    hosts.push(host);
    const registry = new HostRegistry();
    registry.register(host);

    const pi = host.createSession("a-pi", {
      backend: "pi",
      cwd,
      workspaceId: "ws-open",
      model: "openai-codex/gpt-6.2-sol",
    }) as PiSession;
    const codex = host.createSession("a-codex", {
      backend: "codex",
      cwd,
      workspaceId: "ws-sealed",
      model: "gpt-5",
    }) as CodexSession;

    vi.spyOn(pi, "getAvailableModels").mockReturnValue([
      { id: "openai-codex/gpt-6.2-sol", modelId: "gpt-6.2-sol", provider: "openai-codex" },
    ]);

    expect([...registry.getLiveBackends()]).toEqual(expect.arrayContaining(["pi", "codex"]));
    expect([...registry.getLiveBackends((wsId) => wsId === "ws-open")]).toEqual(["pi"]);
    expect([...registry.getLiveBackends((wsId) => wsId === "ws-sealed")]).toEqual(["codex"]);

    expect(registry.getAvailableModels((wsId) => wsId === "ws-open")).toEqual([
      { id: "openai-codex/gpt-6.2-sol", modelId: "gpt-6.2-sol", provider: "openai-codex" },
    ]);
    expect(registry.getAvailableModels((wsId) => wsId === "ws-sealed")).toEqual([]);

    registry.setPiConfig({ piOffline: false });
    expect(pi.getState().config.piOffline).toBe(false);

    await host.destroySession("a-pi");
    expect([...registry.getLiveBackends()]).toEqual(["codex"]);
    expect(registry.getAvailableModels()).toEqual([]);
    expect(codex.getState().config.backend).toBe("codex");
  });
});
