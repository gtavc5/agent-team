import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { onTestFinished, test, expect, vi } from "vitest";
import { registerDeepSeekWeb } from "../../src/session/pi-deepseek-web";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Request = {
  method: string | undefined;
  path: string | undefined;
  authorization: string | undefined;
  contentType: string | undefined;
  body: unknown;
  time: number;
};

async function mockDeepSeek(reply: (request: Request, response: ServerResponse) => void) {
  const calls: Request[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const call: Request = {
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        contentType: request.headers["content-type"],
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
        time: performance.now(),
      };
      calls.push(call);
      reply(call, response);
    });
  });
  server.listen(0, "127.0.0.1");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected mock HTTP server address");
  return { calls, endpoint: `http://127.0.0.1:${address.port}` };
}

function sendJson(response: ServerResponse, body: unknown) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function register(
  endpoint: string,
  getKey = () => Promise.resolve<string | undefined>("fixture-key"),
) {
  const tools = new Map<string, Tool>();
  let shutdown: (() => Promise<void>) | undefined;
  registerDeepSeekWeb(
    {
      registerTool: (tool: Tool) => tools.set(tool.name, tool),
      on: (_event: string, handler: () => Promise<void>) => (shutdown = handler),
    } as unknown as ExtensionAPI,
    endpoint,
  );
  onTestFinished(() => shutdown?.());
  const getApiKeyForProvider = vi.fn(getKey);
  const ctx = { modelRegistry: { getApiKeyForProvider } } as unknown as ExtensionToolContext;
  return {
    tools,
    getApiKeyForProvider,
    shutdown: () => shutdown?.(),
    invoke: (name: string, params: object, signal?: AbortSignal) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      return tool.execute("fixture-call", params, signal, undefined, ctx);
    },
  };
}

const result = {
  rerank_score: 2.4,
  title: "Example News",
  url: "https://example.test/news",
  snippet: "Short excerpt",
  summary: "Expanded excerpt",
  content: "# Story",
  site_name: null,
  site_icon: "https://example.test/icon.png",
  date: null,
  authority: 3,
};
const url = "https://example.test/page";

test("web_search sends the documented fields and resolves DeepSeek credentials on each call", async () => {
  const server = await mockDeepSeek((_request, response) => {
    sendJson(response, { results: [{ ...result, unknown: "not a result field" }] });
  });
  let key = "first-key";
  const { tools, invoke, getApiKeyForProvider } = register(server.endpoint, () =>
    Promise.resolve(key),
  );
  expect([...tools.keys()]).toEqual(["web_search", "fetch_content"]);
  for (const tool of tools.values()) expect(tool.annotations?.readOnlyHint).toBe(true);

  const query = 'site:example.test -site:other.test "语句"';
  const params = {
    query,
    count: 4,
    ori_question: "What happened?",
    localization: "203.0.113.7",
    need_content: true,
  };
  const search = await invoke("web_search", params);
  expect(search.content).toEqual([{ type: "text", text: JSON.stringify({ results: [result] }) }]);
  key = "second-key";
  await invoke("web_search", { query });
  expect(getApiKeyForProvider.mock.calls).toEqual([["deepseek"], ["deepseek"]]);
  expect(server.calls).toHaveLength(2);
  expect(server.calls[0]).toMatchObject({
    method: "POST",
    path: "/v1/tools/search",
    authorization: "Bearer first-key",
    contentType: "application/json",
  });
  expect(server.calls[0].body).toEqual(params);
  expect(server.calls[1].body).toEqual({ query });
  expect(server.calls[1].authorization).toBe("Bearer second-key");
});

test("both tools report how to configure a missing key without making a request", async () => {
  const server = await mockDeepSeek((_request, response) => sendJson(response, {}));
  const { invoke } = register(server.endpoint, () => Promise.resolve(undefined));
  await expect(invoke("web_search", { query: "example" })).rejects.toThrow(
    /DEEPSEEK_API_KEY.*auth\.json/,
  );
  await expect(invoke("fetch_content", { url })).rejects.toThrow(/DEEPSEEK_API_KEY.*auth\.json/);
  expect(server.calls).toHaveLength(0);
});

test("fetch_content sends only the URL and returns Markdown without billing claims", async () => {
  const markdown = "# Example\n\nA [link](https://example.test).";
  const server = await mockDeepSeek((_request, response) => {
    sendJson(response, { title: "Example page", content: markdown });
  });
  const { invoke } = register(server.endpoint);
  const page = await invoke("fetch_content", { url });
  expect(page).toEqual({
    content: [{ type: "text", text: `Example page\n\n${markdown}` }],
    details: { title: "Example page" },
  });
  expect(server.calls).toHaveLength(1);
  expect(server.calls[0]).toMatchObject({
    method: "POST",
    path: "/v1/tools/fetch",
    authorization: "Bearer fixture-key",
    contentType: "application/json",
    body: { url },
  });
});

test.each([
  { size: 12_000, truncated: false },
  { size: 600_000, truncated: true },
])(
  "fetch_content provides a bounded private Markdown file for $size bytes",
  async ({ size, truncated }) => {
    const markdown = `# 文件\n\n${"中".repeat(Math.ceil(size / 3))} END`;
    const server = await mockDeepSeek((_request, response) =>
      sendJson(response, { title: "", content: markdown }),
    );
    const { invoke, shutdown } = register(server.endpoint);
    const page = await invoke("fetch_content", { url });
    expect(page.details).toMatchObject({ truncated });
    const { path } = page.details as { path: string };
    expect(isAbsolute(path)).toBe(true);
    const [preview] = page.content;
    if (preview.type !== "text") throw new Error("Expected Markdown preview");
    expect(preview.text).toContain(path);
    expect(preview.text).toContain("Use read");
    expect(preview.text).not.toContain(" END");
    expect(preview.text).not.toContain("\uFFFD");
    expect(Buffer.byteLength(preview.text)).toBeLessThan(9 * 1024);
    const saved = await readFile(path, "utf8");
    expect(markdown.startsWith(saved)).toBe(true);
    expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(512 * 1024);
    if (!truncated) expect(saved).toBe(markdown);
    else expect(Buffer.byteLength(saved)).toBeGreaterThan(511 * 1024);
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    }
    await shutdown();
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("invalid sensitive URLs, blank queries, and invalid localization never reach DeepSeek", async () => {
  const server = await mockDeepSeek((_request, response) => sendJson(response, {}));
  const { invoke } = register(server.endpoint);
  for (const invalid of ["file:///tmp/page", "https://user:secret@example.test", "not a URL"]) {
    await expect(invoke("fetch_content", { url: invalid })).rejects.toThrow(
      /HTTP or HTTPS URL without credentials/,
    );
  }
  await expect(invoke("web_search", { query: "  " })).rejects.toThrow(/nonblank query/);
  await expect(invoke("web_search", { query: "example", localization: "London" })).rejects.toThrow(
    /IP address/,
  );
  expect(server.calls).toHaveLength(0);
});

test.each([408, 429, 503])("explicit HTTP %i gets a delayed retry", async (status) => {
  let attempts = 0;
  const server = await mockDeepSeek((_request, response) => {
    if (++attempts === 1) response.writeHead(status).end();
    else sendJson(response, { results: [] });
  });
  const { invoke } = register(server.endpoint);
  const found = await invoke("web_search", { query: "retry" });
  expect(found.content).toEqual([{ type: "text", text: '{"results":[]}' }]);
  expect(server.calls).toHaveLength(2);
  expect(server.calls[1].time - server.calls[0].time).toBeGreaterThan(100);
});

test("repeated explicit 5xx stops after the bounded backoff", async () => {
  const server = await mockDeepSeek((_request, response) => response.writeHead(502).end());
  const { invoke } = register(server.endpoint);
  await expect(invoke("fetch_content", { url })).rejects.toThrow(/HTTP 502/);
  expect(server.calls).toHaveLength(3);
  expect(server.calls[2].time - server.calls[1].time).toBeGreaterThan(250);
});

test("permanent HTTP errors and network disconnects do not retry", async () => {
  const server = await mockDeepSeek(({ path }, response) => {
    if (path === "/v1/tools/search") response.writeHead(401).end("fixture-only error body");
    else response.destroy();
  });
  const { invoke } = register(server.endpoint);
  await expect(invoke("web_search", { query: "example" })).rejects.toThrow(
    /^DeepSeek search failed \(HTTP 401\)\.$/,
  );
  await expect(invoke("fetch_content", { url })).rejects.toThrow(/fetch failed/);
  expect(server.calls.map(({ path }) => path)).toEqual(["/v1/tools/search", "/v1/tools/fetch"]);
});

test("a request deadline expiring during the response body does not retry", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  onTestFinished(() => {
    timeout.mockRestore();
  });
  const server = await mockDeepSeek((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).flushHeaders();
    response.write('{"title":"Pending"');
    setImmediate(() =>
      deadline.abort(new DOMException("Fixture request timed out", "TimeoutError")),
    );
  });
  const { invoke } = register(server.endpoint);
  await expect(invoke("fetch_content", { url })).rejects.toMatchObject({ name: "TimeoutError" });
  expect(server.calls).toHaveLength(1);
});

test("user abort cancels an in-flight request without retrying", async () => {
  const abort = new AbortController();
  const server = await mockDeepSeek(() => abort.abort());
  const { invoke } = register(server.endpoint);
  await expect(invoke("web_search", { query: "cancel" }, abort.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(server.calls).toHaveLength(1);
});

test("an oversized HTTP response is rejected without retry", async () => {
  const server = await mockDeepSeek((_request, response) => {
    sendJson(response, { title: "", content: "x".repeat(8 * 1024 * 1024) });
  });
  const { invoke } = register(server.endpoint);
  await expect(invoke("fetch_content", { url })).rejects.toThrow(/response exceeds/);
  expect(server.calls).toHaveLength(1);
});
