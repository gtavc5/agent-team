import type { IncomingHttpHeaders } from "node:http";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { UsageObservation } from "../../../shared/usage";

type Tokens = Pick<UsageObservation, "input" | "output" | "cacheRead" | "cacheWrite">;
export type MonitorUsage = Tokens & { reqId: string; model: string; timestamp: number };
export type MonitorObserver = {
  activeModel(): string | undefined;
  record(usage: MonitorUsage): void;
};

const flashLite = "gemini-2.5-flash-lite";
const sonar = "gemini-4-hydrogen-sonar";
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function ccpaRequest(body: Buffer): { model: string; monitor: boolean } | undefined {
  if (body.length > 1024 * 1024) {
    // The native CCPA client writes project and model before request, even for a large trajectory.
    const model =
      /^\s*\{\s*"project"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*"model"\s*:\s*"([\w.-]{1,96})"\s*,\s*"request"\s*:/.exec(
        body.toString("utf8", 0, 1024),
      )?.[1];
    if (model && modelId.test(model)) return { model, monitor: model === sonar };
    return;
  }
  if (!body.length) return;
  try {
    const payload = record(JSON.parse(body.toString()));
    const model = payload?.model;
    if (typeof model !== "string" || !modelId.test(model)) return;
    const request = record(payload?.request);
    const tools = request?.tools;
    // These exact native monitor IDs are not conversation models. Refuse tool-bearing requests
    // as well: child conversations may share the parent's route and use a different model.
    const monitor =
      (model === flashLite || model === sonar) &&
      !!request &&
      (!Array.isArray(tools) || !tools.length);
    return { model, monitor };
  } catch {
    // Opaque request bodies are valid.
  }
}

function usage(bytes: Buffer): Tokens | undefined {
  if (!bytes.includes('"usageMetadata"')) return;
  try {
    const envelope = record(JSON.parse(bytes.toString()));
    const metadata = record(record(envelope?.response)?.usageMetadata ?? envelope?.usageMetadata);
    if (!metadata) return;
    const count = (key: string) => {
      const n = metadata[key] ?? 0;
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
        throw new Error("Invalid token count");
      return n;
    };
    const cacheRead = count("cachedContentTokenCount");
    const input = Math.max(0, count("promptTokenCount") - cacheRead);
    const output = count("candidatesTokenCount") + count("thoughtsTokenCount");
    if (Number.isSafeInteger(output)) return { input, output, cacheRead, cacheWrite: 0 };
  } catch {
    // A partial or non-CCPA event is not usage evidence.
  }
}

function sampleResponse(sse: boolean, onLine: (line: Buffer) => void) {
  const buffer = Buffer.allocUnsafe(sse ? 64 * 1024 : 1024 * 1024);
  let length = 0;
  const flush = () => {
    if (length && length <= buffer.length) onLine(buffer.subarray(0, length));
    length = 0;
  };
  return {
    write(chunk: Buffer) {
      for (let offset = 0; offset < chunk.length;) {
        const lf = sse ? chunk.indexOf(10, offset) : -1;
        const end = lf < 0 ? chunk.length : lf;
        if (length + end - offset <= buffer.length) {
          chunk.copy(buffer, length, offset, end);
          length += end - offset;
        } else length = buffer.length + 1;
        if (lf < 0) break;
        flush();
        offset = end + 1;
      }
    },
    finish: flush,
  };
}

/** Observe a bounded copy without adding backpressure to the forwarded stream. */
export function observeResponse(
  headers: IncomingHttpHeaders,
  sse: boolean,
  onLine: (line: Buffer) => void,
  complete: (timestamp?: number) => void,
) {
  const encoding = headers["content-encoding"];
  const decoder =
    encoding === "gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : undefined;
  if (encoding && encoding !== "identity" && !decoder) return;
  const sample = sampleResponse(sse, onLine);
  let finishDrain: (() => void) | undefined;
  const drained =
    decoder &&
    new Promise<void>((resolve) => {
      finishDrain = resolve;
    });
  let finished = false;
  let timestamp: number | undefined;
  const done = (valid = false) => {
    if (finished) return;
    finished = true;
    decoder?.destroy();
    if (valid) sample.finish();
    complete(valid ? timestamp : undefined);
    finishDrain?.();
  };
  decoder?.on("data", (chunk: Buffer) => sample.write(chunk));
  decoder?.once("error", () => done());
  decoder?.once("end", () => done(true));
  return {
    get abandoned() {
      return finished && timestamp === undefined;
    },
    get draining() {
      return !finished ? drained : undefined;
    },
    write(chunk: Buffer, track = false) {
      if (finished) return;
      if (!decoder) sample.write(chunk);
      else if (decoder.writableLength + chunk.length > 128 * 1024) done();
      else if (track)
        return new Promise<void>((resolve) => {
          decoder.write(chunk, () => resolve());
        });
      else decoder.write(chunk);
    },
    end(at: number) {
      if (finished) return;
      timestamp = at;
      if (decoder) decoder.end();
      else done(true);
    },
    abort: () => done(),
  };
}

export function monitorResponse(
  headers: IncomingHttpHeaders,
  stream: boolean,
  complete: (tokens?: Tokens, timestamp?: number) => void,
) {
  const sse = !!(
    headers["content-type"]?.startsWith("text/event-stream") ||
    (stream && !headers["content-type"]?.startsWith("application/json"))
  );
  let last: Tokens | undefined;
  return observeResponse(
    headers,
    sse,
    (line) => {
      if (!sse || line.subarray(0, 5).toString() === "data:")
        last = usage(sse ? line.subarray(5) : line) ?? last;
    },
    (at) => complete(last, at),
  );
}
