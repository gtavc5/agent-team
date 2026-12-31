import { setTimeout as wait } from "node:timers/promises";
import type { MemoryTarget } from "../../../shared/memory";
import type {
  MemoryUsageContext,
  MemoryUsageEvent,
  MemoryUsageRecording,
  MemoryUsageRole,
  MemoryUsageSink,
} from "../../../shared/usage";
import { MemoryStateConflictError } from "./store";

export type {
  MemoryUsageContext,
  MemoryUsageEvent,
  MemoryUsageRecording,
  MemoryUsageRole,
  MemoryUsageSink,
};

interface ParsedTokenCounts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseNonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const truncated = Math.trunc(value);
  return Number.isSafeInteger(truncated) ? truncated : undefined;
}

export function parseChatCompletionUsage(usage: unknown): ParsedTokenCounts | null {
  if (!isRecord(usage)) return null;
  const dsHit = parseNonNegInt(usage.prompt_cache_hit_tokens);
  const promptTotal = parseNonNegInt(usage.prompt_tokens);
  const output = parseNonNegInt(usage.completion_tokens);

  if (dsHit !== undefined) {
    const dsMiss = parseNonNegInt(usage.prompt_cache_miss_tokens);
    return {
      input: dsMiss ?? Math.max(0, (promptTotal ?? 0) - dsHit),
      cacheRead: dsHit,
      cacheWrite: 0,
      output: output ?? 0,
    };
  }

  const cached = isRecord(usage.prompt_tokens_details)
    ? parseNonNegInt(usage.prompt_tokens_details.cached_tokens)
    : undefined;
  if (promptTotal === undefined && output === undefined && cached === undefined) return null;
  const cacheRead = cached ?? 0;
  return {
    input: Math.max(0, (promptTotal ?? 0) - cacheRead),
    cacheRead,
    cacheWrite: 0,
    output: output ?? 0,
  };
}

export function parseEmbeddingUsage(usage: unknown): ParsedTokenCounts | null {
  if (!isRecord(usage)) return null;
  const input = parseNonNegInt(usage.prompt_tokens) ?? parseNonNegInt(usage.total_tokens);
  if (input === undefined) return null;
  return {
    input,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  };
}

export function emitMemoryUsage(
  recording: MemoryUsageRecording | undefined,
  metrics: { baseUrl: string; model: string | null } & ParsedTokenCounts,
): void {
  if (!recording) return;
  try {
    recording.sink({
      ...recording.context,
      baseUrl: metrics.baseUrl,
      model: metrics.model,
      input: metrics.input,
      cacheRead: metrics.cacheRead,
      cacheWrite: metrics.cacheWrite,
      output: metrics.output,
    });
  } catch {
    // Usage accounting must never break provider calls.
  }
}

// Pin only the non-secret destination. The caller resolves credentials at launch.
export function memoryJobTarget(
  { mode, baseUrl, model }: MemoryTarget,
  expected?: MemoryTarget,
): MemoryTarget {
  if (
    expected !== undefined &&
    (!expected ||
      expected.mode !== mode ||
      expected.baseUrl !== baseUrl ||
      expected.model !== model)
  )
    throw new MemoryStateConflictError("Memory target changed; refresh settings and try again");
  // Endpoint syntax and credentials are validated by settings on every load.
  if (mode === "openai-compatible" && (!baseUrl || !model))
    throw new RangeError("Invalid memory endpoint or model");
  return { mode, baseUrl, model };
}

// Only negotiate JSON mode after an explicit rejection, never after ambiguous delivery.
// The deadline covers the whole operation, including any Retry-After wait.
export async function postMemoryBatch(
  endpoint: string,
  key: string | null,
  payload: object,
  signal: AbortSignal,
  retries = 2,
  jsonObject = false,
): Promise<Response> {
  let body = JSON.stringify(
    jsonObject ? { ...payload, response_format: { type: "json_object" } } : payload,
  );
  let attempt = 0;
  for (;;) {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body,
    });
    if (response.ok) return response;
    if (jsonObject && (response.status === 400 || response.status === 422)) {
      const reason = await response.text();
      if (
        !/response_format|json_object/i.test(reason) ||
        !/unsupported|not supported|does not support|unknown (?:field|parameter)|unrecognized|not permitted/i.test(
          reason,
        )
      )
        return response;
      jsonObject = false;
      body = JSON.stringify(payload);
      continue;
    }
    void response.body?.cancel().catch(() => undefined);
    if (attempt >= retries || (response.status !== 429 && response.status < 500)) return response;
    const header = response.headers.get("retry-after")?.trim();
    let delay = 250 * 2 ** attempt;
    if (header) {
      const ms = /^\d+(?:\.\d+)?$/.test(header)
        ? Number(header) * 1000
        : Date.parse(header) - Date.now();
      if (ms > 10_000) return response;
      if (Number.isFinite(ms)) delay = Math.max(0, ms);
    }
    attempt++;
    await wait(delay, undefined, { signal });
  }
}

export class MemoryDraftError extends Error {
  constructor(
    message: string,
    readonly fatal = false,
  ) {
    super(message);
  }
}

export async function requestMemoryDraft(
  target: MemoryTarget,
  key: string | null,
  messages: { role: string; content: string }[],
  signal: AbortSignal,
  { interactive = false, usage }: { interactive?: boolean; usage?: MemoryUsageRecording } = {},
): Promise<unknown> {
  // Interactive calls may negotiate format, but never retry throttling or server failures.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(interactive ? 15_000 : 60_000)]);
  try {
    const response = await postMemoryBatch(
      `${target.baseUrl}/chat/completions`,
      key,
      { model: target.model, messages },
      deadline,
      interactive ? 0 : 2,
      true,
    );
    // Quarantine invalid individual drafts, not provider outages: switching to
    // the next chunk would bypass Retry-After and restart the retry budget.
    if (!response.ok) throw new MemoryDraftError(`Memory provider HTTP ${response.status}`, true);
    const result = (await response.json()) as {
      model?: unknown;
      usage?: unknown;
      choices?: { message?: { content?: unknown } }[];
    };
    // Record usage before content/JSON validation because malformed drafts are still paid API calls.
    const counts = usage ? parseChatCompletionUsage(result?.usage) : null;
    if (counts) {
      emitMemoryUsage(usage, {
        baseUrl: target.baseUrl,
        model: target.model || (typeof result?.model === "string" ? result.model : null),
        ...counts,
      });
    }
    const content = result?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new MemoryDraftError("Invalid memory provider response");
    const text = content.trim();
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    const json = (fenced?.[1] ?? text).trim();
    return json === "NO_MEMORY" ? json : (JSON.parse(json) as unknown);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MemoryDraftError) throw error;
    if (deadline.aborted) throw new MemoryDraftError("Memory provider timeout", true);
    if (error instanceof SyntaxError) throw new MemoryDraftError("Invalid memory provider JSON");
    throw new MemoryDraftError("Memory provider request failed", true);
  }
}
