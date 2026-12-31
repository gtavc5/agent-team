import { setTimeout as wait } from "node:timers/promises";
import type { MemoryTarget } from "../../../shared/memory";
import { MemoryStateConflictError } from "./store";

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
  { interactive = false } = {},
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
    const result = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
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
