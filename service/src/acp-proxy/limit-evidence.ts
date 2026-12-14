import type { IncomingHttpHeaders } from "node:http";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { futureReset, headerReset, notRecoverable } from "../quota/reset";

export type CcpaOperation =
  "streamGenerateContent" | "fetchAvailableModels" | "retrieveUserQuotaSummary" | "loadCodeAssist";
export type ProxyFailure = {
  kind: "proxy_error";
  operation: CcpaOperation;
  model: string;
  errorClass: string;
  attempts: number;
} & ({ status: 502 } | { status: 503; retryAfterMs: number });
export type CcpaObservation =
  | ProxyFailure
  | { kind: "probing"; model: string }
  | { kind: "streaming" | "interrupted" | "unobserved"; model: string }
  | { kind: "decoding"; model: string; drained: Promise<void> }
  | { kind: "rejected"; model: string; status: number; streamMessage?: string }
  | { kind: "quota"; exhausted: Map<string, number> }
  | { kind: "response"; model: string; limited: boolean; resetsAt?: number };
export type ObserveRequest = (
  operation: CcpaOperation,
) => ((response: CcpaObservation) => void) | undefined;
export const observationCap = 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function decode(bytes: Buffer | undefined, encoding: unknown): unknown {
  if (!bytes?.length) return;
  try {
    const opts = { maxOutputLength: observationCap };
    if (encoding === "gzip") bytes = gunzipSync(bytes, opts);
    else if (encoding === "deflate") bytes = inflateSync(bytes, opts);
    else if (encoding === "br") bytes = brotliDecompressSync(bytes, opts);
    else if (encoding && encoding !== "identity") return;
    return JSON.parse(bytes.toString()) as unknown;
  } catch {
    return;
  }
}

// localharness_external 1.5.2, genai iterateResponseStream (api_client_g3.go:494–513,
// 552–563): both a data: payload and a standalone scanner line decode responseWithError.
// This is SDK decoder evidence, not a recording of the incident's HTTP body.
export function streamEvidence(line: Buffer, model: string): CcpaObservation | undefined {
  if (
    !line.includes('"error"') &&
    !line.includes('"finishReason"') &&
    !line.includes('"promptFeedback"')
  )
    return;
  const data = line.toString().trim();
  const sse = data.startsWith("data:");
  try {
    const payload = record(JSON.parse(sse ? data.slice(5) : data));
    // agy's ccpa_connection/proxy_server.py unwraps exactly one response on data: lines.
    const response = sse && "response" in payload ? record(payload.response) : payload;
    const { code, message } = record(response.error);
    if (
      typeof code === "number" &&
      Number.isInteger(code) &&
      code >= 400 &&
      code < 600 &&
      typeof message === "string" &&
      message.length > 0
    )
      return { kind: "rejected", model, status: code, streamMessage: message };
    if (!sse) return;
    // googleapis/js-genai e7366108, Chats_Tests_sendMessage_Google_AI_with_text_stream:
    // usageMetadata also appears mid-stream; the last candidate carries finishReason: STOP.
    // Prompt blocking can instead yield only first-chunk feedback (GenerateContentResponse).
    const candidates = response.candidates;
    const blocked = record(response.promptFeedback).blockReason;
    if (
      (Array.isArray(candidates) &&
        candidates.length &&
        candidates.every((candidate) => {
          const r = record(candidate).finishReason;
          return (
            typeof r === "string" &&
            !!r &&
            r !== "CONTINUATION" &&
            r !== "FINISH_REASON_UNSPECIFIED"
          );
        })) ||
      ((!candidates || (Array.isArray(candidates) && !candidates.length)) &&
        typeof blocked === "string" &&
        !!blocked &&
        blocked !== "BLOCKED_REASON_UNSPECIFIED")
    )
      return { kind: "response", model, limited: false };
  } catch {
    /* Incomplete or non-JSON lines are not API errors. */
  }
}

export function ccpaObservation(
  op: CcpaOperation,
  model: string,
  status: number,
  headers: IncomingHttpHeaders,
  bytes?: Buffer,
): CcpaObservation {
  if (op === "loadCodeAssist") return { kind: "response", model, limited: false };
  const body = record(decode(bytes, headers["content-encoding"]));
  if (op !== "streamGenerateContent") {
    const exhausted = new Map<string, number>();
    const add = (id: unknown, quota: Record<string, unknown>) => {
      const at = futureReset(Date.parse(String(quota.resetTime)) / 1000);
      if (typeof id === "string" && quota.remainingFraction === 0 && at)
        exhausted.set(id, Math.max(exhausted.get(id) ?? 0, at));
    };
    if (status === 200 && op === "fetchAvailableModels") {
      for (const [id, row] of Object.entries(record(body.models)))
        add(id, record(record(row).quotaInfo));
    } else if (status === 200) {
      // Group labels and matching timestamps do not identify a model. Only
      // use buckets that explicitly name one; a group-only summary is inert.
      for (const group of Array.isArray(body.groups) ? body.groups : []) {
        const buckets = record(group).buckets;
        for (const bucket of Array.isArray(buckets) ? buckets : []) {
          const row = record(bucket);
          if (!row.disabled) add(row.modelId, row);
        }
      }
    }
    return { kind: "quota", exhausted };
  }

  if (model !== "unknown" && status >= 400 && status < 600 && status !== 429)
    return { kind: "rejected", model, status };
  const response = { kind: "response" as const, model, limited: false };
  if (status !== 429 || model === "unknown") return response;

  const error = record(body.error);
  const details = Array.isArray(error.details) ? error.details.map(record) : [];
  if (
    (error.status && error.status !== "RESOURCE_EXHAUSTED") ||
    [error.message, ...details.map((d) => d.reason)].some(
      (v) => typeof v === "string" && notRecoverable(v.replaceAll("_", " ")),
    )
  )
    return response;
  const info = details.find((d) => d["@type"] === "type.googleapis.com/google.rpc.ErrorInfo");
  if (info && !["QUOTA_EXHAUSTED", "RATE_LIMIT_EXCEEDED"].includes(String(info.reason)))
    return response;
  const metadata = record(info?.metadata);
  const at = futureReset(Date.parse(String(metadata.quotaResetTimeStamp)) / 1000);
  // agy's ErrorInfo metadata uses Go durations (e.g. 119h36m35.419s).
  const resetDelay = metadata.quotaResetDelay;
  const units: Record<string, number> = {
    h: 3600,
    m: 60,
    s: 1,
    ms: 0.001,
    us: 1e-6,
    µs: 1e-6,
    μs: 1e-6,
    ns: 1e-9,
  };
  const delaySeconds =
    typeof resetDelay === "string" && /^(?:\d+(?:\.\d+)?(?:ns|[µμu]s|ms|h|m|s))+$/.test(resetDelay)
      ? Array.from(
          resetDelay.matchAll(/(\d+(?:\.\d+)?)(ns|[µμu]s|ms|h|m|s)/g),
          ([, n, u]) => Number(n) * units[u],
        ).reduce((a, b) => a + b, 0)
      : 0;
  // google.rpc.RetryInfo carries a protobuf Duration (seconds), not an epoch.
  const delay = details.find(
    (d) => d["@type"] === "type.googleapis.com/google.rpc.RetryInfo",
  )?.retryDelay;
  const seconds =
    typeof delay === "string" && /^(?:\d+)(?:\.\d+)?s$/.test(delay)
      ? Number(delay.slice(0, -1))
      : 0;
  return {
    ...response,
    limited: true,
    resetsAt:
      at ??
      futureReset(Date.now() / 1000 + delaySeconds) ??
      headerReset(headers) ??
      futureReset(Date.now() / 1000 + seconds),
  };
}
