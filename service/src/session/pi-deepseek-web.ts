import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { PRIVATE_FILE_MODE } from "../storage/layout";

const origin = "https://api.deepseek.com";
const timeoutMs = 15_000;
const retryDelaysMs = [150, 300];
const maxResponseBytes = 8 * 1024 * 1024;
const maxPreviewBytes = 8 * 1024;
const maxFileBytes = 512 * 1024;
const missingKey =
  "No DeepSeek API key found. Set DEEPSEEK_API_KEY in Pi's environment or configure the deepseek provider key in Pi's auth.json.";

const nullableString = Type.Union([Type.String(), Type.Null()]);
const searchResponse = Type.Object({
  results: Type.Array(
    Type.Object({
      rerank_score: Type.Number(),
      title: Type.String(),
      url: Type.String(),
      snippet: Type.String(),
      summary: Type.String(),
      content: Type.String(),
      site_name: nullableString,
      site_icon: Type.Optional(nullableString),
      date: nullableString,
      authority: Type.Integer(),
    }),
    { maxItems: 50 },
  ),
});
const fetchResponse = Type.Object({ title: Type.String(), content: Type.String() });

export default function piDeepSeekWeb(pi: ExtensionAPI): void {
  registerDeepSeekWeb(pi, origin);
}

// Only tests supply an alternate origin; the extension entrypoint always uses DeepSeek.
export function registerDeepSeekWeb(pi: ExtensionAPI, endpoint: string): void {
  const tempDirectories = new Set<string>();
  const shutdown = new AbortController();
  pi.on("session_shutdown", async () => {
    shutdown.abort();
    await Promise.all([...tempDirectories].map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirectories.clear();
  });

  function withShutdown(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
  }

  async function post(
    operation: "search" | "fetch",
    body: object,
    ctx: ExtensionToolContext,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted();
    const key = await ctx.modelRegistry.getApiKeyForProvider("deepseek");
    signal.throwIfAborted();
    if (!key?.trim()) throw new Error(missingKey);

    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = AbortSignal.any([signal, deadline]);
    const url = new URL(`/v1/tools/${operation}`, endpoint);
    const request: RequestInit = {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: requestSignal,
    };
    // A missing response leaves the outcome unknown. Retry only explicit HTTP refusals.
    for (let attempt = 0; ; attempt++) {
      requestSignal.throwIfAborted();
      const response = await fetch(url, request);
      if (response.ok) return readJson(response);
      await response.body?.cancel();
      requestSignal.throwIfAborted();
      const status = response.status;
      const retryDelay = retryDelaysMs[attempt];
      const retryable = status === 408 || status === 429 || (status >= 500 && status <= 599);
      if (retryDelay === undefined || !retryable) {
        throw new Error(`DeepSeek ${operation} failed (HTTP ${status}).`);
      }
      await delay(retryDelay, undefined, { signal: requestSignal });
    }
  }

  pi.registerTool({
    name: "web_search",
    label: "DeepSeek Web Search",
    description:
      'Search the web via DeepSeek. Put site:, -site:, and quoted phrases in the query itself (e.g. site:example.com "exact phrase").',
    annotations: { readOnlyHint: true },
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 128, pattern: "\\S" }),
      count: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      ori_question: Type.Optional(
        Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
      ),
      localization: Type.Optional(
        Type.String({ description: "IP address for localizing results" }),
      ),
      need_content: Type.Optional(Type.Boolean({ description: "Include page content in results" })),
    }),
    async execute(
      _id,
      { query, count, ori_question, localization, need_content },
      signal,
      _onUpdate,
      ctx,
    ) {
      if (!query.trim() || [...query].length > 128) {
        throw new Error(
          "DeepSeek web_search requires a nonblank query of 1 to 128 Unicode characters.",
        );
      }
      if (ori_question != null && (!ori_question || [...ori_question].length > 128)) {
        throw new Error("DeepSeek web_search ori_question must be 1 to 128 Unicode characters.");
      }
      if (localization && !isIP(localization)) {
        throw new Error("DeepSeek web_search localization must be an IP address.");
      }
      const response = await post(
        "search",
        { query, count, ori_question, localization, need_content },
        ctx,
        withShutdown(signal),
      );
      if (!Value.Check(searchResponse, response)) {
        throw new Error("DeepSeek search returned an invalid results payload.");
      }
      const results = response.results.map(
        ({
          rerank_score,
          title,
          url,
          snippet,
          summary,
          content,
          site_name,
          site_icon,
          date,
          authority,
        }) => ({
          rerank_score,
          title,
          url,
          snippet,
          summary,
          content,
          site_name,
          site_icon,
          date,
          authority,
        }),
      );
      return { content: [{ type: "text", text: JSON.stringify({ results }) }], details: {} };
    },
  });

  pi.registerTool({
    name: "fetch_content",
    label: "DeepSeek Fetch Content",
    description:
      "Fetch a public HTTP or HTTPS page as Markdown via DeepSeek. Long pages return a preview and an absolute path for the read tool.",
    annotations: { readOnlyHint: true },
    parameters: Type.Object({ url: Type.String({ minLength: 1, maxLength: 8192 }) }),
    async execute(_id, { url }, signal, _onUpdate, ctx) {
      const page = URL.parse(url);
      if (
        !page ||
        !["http:", "https:"].includes(page.protocol) ||
        !page.hostname ||
        page.username ||
        page.password
      ) {
        throw new Error(
          "DeepSeek fetch_content requires an HTTP or HTTPS URL without credentials.",
        );
      }
      const cancel = withShutdown(signal);
      const response = await post("fetch", { url }, ctx, cancel);
      if (!Value.Check(fetchResponse, response)) {
        throw new Error("DeepSeek fetch returned an invalid Markdown payload.");
      }
      const { content } = response;
      const title = utf8Prefix(Buffer.from(response.title), 512);
      const bytes = Buffer.from(content);
      const heading = title ? `${title}\n\n` : "";
      if (bytes.length <= maxPreviewBytes) {
        return { content: [{ type: "text", text: `${heading}${content}` }], details: { title } };
      }

      cancel.throwIfAborted();
      // mkdtemp creates a private directory on Unix; the file is outside the workspace.
      const dir = await mkdtemp(resolve(tmpdir(), "yaat-deepseek-web-"));
      const path = join(dir, "page.md");
      const truncated = bytes.length > maxFileBytes;
      try {
        await writeFile(path, utf8Prefix(bytes, maxFileBytes), {
          mode: PRIVATE_FILE_MODE,
          flag: "wx",
          signal: cancel,
        });
        cancel.throwIfAborted();
        tempDirectories.add(dir);
      } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
      const note = truncated ? ` (file limited to ${maxFileBytes} UTF-8 bytes)` : "";
      return {
        content: [
          {
            type: "text",
            text: `${heading}${utf8Prefix(bytes, maxPreviewBytes)}\n\n[Markdown preview. Use read on ${path}${note}.]`,
          },
        ],
        details: { title, path, truncated },
      };
    },
  });
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("DeepSeek returned an empty response.");
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel();
        throw new Error(`DeepSeek response exceeds ${maxResponseBytes} bytes.`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    throw new Error("DeepSeek returned invalid JSON.");
  }
}

function utf8Prefix(bytes: Buffer, maxBytes: number): string {
  let end = Math.min(bytes.length, maxBytes);
  // If the first omitted byte is a continuation byte, omit that whole character.
  while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end);
}
