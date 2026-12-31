import {
  ModelRegistry,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished, test, expect, vi } from "vitest";
import { registerDeepSeekWeb } from "../../src/session/pi-deepseek-web";

import { offlineRuntime } from "./helpers/pi-compaction";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

async function register() {
  vi.stubEnv("DEEPSEEK_API_KEY", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const modelRegistry = new ModelRegistry(await offlineRuntime());
  const getApiKeyForProvider = vi.spyOn(modelRegistry, "getApiKeyForProvider");
  const ctx = { modelRegistry } as ExtensionToolContext;
  const tools = new Map<string, Tool>();
  let shutdown: (() => Promise<void>) | undefined;
  registerDeepSeekWeb(
    {
      registerTool: (tool: Tool) => tools.set(tool.name, tool),
      on: (_event: string, handler: () => Promise<void>) => (shutdown = handler),
    } as unknown as ExtensionAPI,
    "http://127.0.0.1:0",
  );
  onTestFinished(() => shutdown?.());
  return {
    tools,
    getApiKeyForProvider,
    invoke: (name: string, params: object) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      return tool.execute("fixture-call", params, undefined, undefined, ctx);
    },
  };
}

const url = "https://example.test/page";

test("both tools report how to configure a missing key without making a request", async () => {
  const { invoke, tools, getApiKeyForProvider } = await register();
  expect([...tools.keys()]).toEqual(["web_search", "fetch_content"]);
  for (const tool of tools.values()) expect(tool.annotations?.readOnlyHint).toBe(true);
  await expect(invoke("web_search", { query: "example" })).rejects.toThrow(
    /DEEPSEEK_API_KEY.*auth\.json/,
  );
  await expect(invoke("fetch_content", { url })).rejects.toThrow(/DEEPSEEK_API_KEY.*auth\.json/);
  expect(getApiKeyForProvider).toHaveBeenCalledWith("deepseek");
});

test("invalid sensitive URLs, blank queries, and invalid localization never reach DeepSeek", async () => {
  const { invoke, getApiKeyForProvider } = await register();
  for (const invalid of ["file:///tmp/page", "https://user:secret@example.test", "not a URL"]) {
    await expect(invoke("fetch_content", { url: invalid })).rejects.toThrow(
      /HTTP or HTTPS URL without credentials/,
    );
  }
  await expect(invoke("web_search", { query: "  " })).rejects.toThrow(/nonblank query/);
  await expect(invoke("web_search", { query: "example", localization: "London" })).rejects.toThrow(
    /IP address/,
  );
  expect(getApiKeyForProvider).not.toHaveBeenCalled();
});
