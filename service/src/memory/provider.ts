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

// Retry only explicit throttling/server failures, never an ambiguous transport failure.
// The deadline covers the whole operation, including any Retry-After wait.
export async function postMemoryBatch(
  endpoint: string,
  key: string | null,
  payload: object,
  signal: AbortSignal,
): Promise<Response> {
  const body = JSON.stringify(payload);
  for (let attempt = 0; ; attempt++) {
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
    void response.body?.cancel().catch(() => undefined);
    if (attempt >= 2 || (response.status !== 429 && response.status < 500)) return response;
    const header = response.headers.get("retry-after")?.trim();
    let delay = 250 * 2 ** attempt;
    if (header) {
      const ms = /^\d+(?:\.\d+)?$/.test(header)
        ? Number(header) * 1000
        : Date.parse(header) - Date.now();
      if (ms > 10_000) return response;
      if (Number.isFinite(ms)) delay = Math.max(0, ms);
    }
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
): Promise<unknown> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    const response = await postMemoryBatch(
      `${target.baseUrl}/chat/completions`,
      key,
      { model: target.model, messages },
      deadline,
    );
    if (!response.ok) {
      const fatal = response.status !== 429 && response.status < 500;
      throw new MemoryDraftError(`Memory provider HTTP ${response.status}`, fatal);
    }
    const result = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = result?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new MemoryDraftError("Invalid memory provider response");
    const text = content.trim();
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    return JSON.parse(fenced?.[1] ?? text) as unknown;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MemoryDraftError) throw error;
    throw new MemoryDraftError(
      deadline.aborted
        ? "Memory provider timeout"
        : error instanceof SyntaxError
          ? "Invalid memory provider JSON"
          : "Memory provider request failed",
    );
  }
}
