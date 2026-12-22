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

// Inspect only the envelope and its direct request object. Everything below
// them (including prompt text and tool arguments) costs a depth counter, not a
// parse tree. Keep at most one escaped 96-character ASCII identifier.
export class CcpaRequest {
  private state: "start" | "key" | "colon" | "value" | "scalar" | "after" | "done" | "opaque" =
    "start";
  private inRequest = false;
  private hasRequest = false;
  private checkTools = false;
  private tools = false;
  private depth = 0;
  private quoted = false;
  private escape = false;
  private token?: string;
  private key?: string;
  private id?: string;

  write(chunk: Buffer) {
    if (this.state === "opaque") return;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (this.quoted) {
        if (this.token !== undefined) {
          if (this.token.length > 1 + 96 * 6) this.token = undefined;
          else this.token += String.fromCharCode(byte);
        }
        if (this.escape) this.escape = false;
        else if (byte === 92) this.escape = true;
        else if (byte === 34) {
          this.quoted = false;
          if (!this.depth && (this.state === "key" || this.state === "value")) {
            let value: string | undefined;
            try {
              if (this.token) value = JSON.parse(this.token) as string;
            } catch {
              this.state = "opaque";
              return;
            }
            if (this.state === "key") {
              this.key = value;
              this.state = "colon";
            } else {
              if (value && modelId.test(value)) this.id = value;
              this.state = "after";
            }
          }
        }
        continue;
      }
      if (byte === 32 || byte === 9 || byte === 10 || byte === 13) continue;
      const c = String.fromCharCode(byte);
      if (this.checkTools) {
        this.tools = c !== "]";
        this.checkTools = false;
      }
      if (this.depth) {
        if (c === '"') {
          this.quoted = true;
          this.token = undefined;
        } else if (c === "{" || c === "[") this.depth++;
        else if (c === "}" || c === "]") this.depth--;
        continue;
      }
      if (this.state === "scalar") {
        if (c !== "," && c !== "}") continue;
        this.state = "after";
      }
      if (this.state === "start" && c === "{") this.state = "key";
      else if (this.state === "key" && c === '"') {
        this.quoted = true;
        this.token = c;
      } else if (this.state === "colon" && c === ":") this.state = "value";
      else if (this.state === "value") {
        const model = !this.inRequest && this.key === "model";
        if (model) this.id = undefined;
        if (!this.inRequest && this.key === "request") {
          this.hasRequest = c === "{";
          if (this.hasRequest) {
            this.inRequest = true;
            this.state = "key";
            continue;
          }
        }
        if (this.inRequest && this.key === "tools") {
          this.checkTools = c === "[";
          this.tools = false;
        }
        this.state = "after";
        if (c === '"') {
          this.quoted = true;
          this.token = model ? c : undefined;
          if (model) this.state = "value";
        } else if (c === "{" || c === "[") this.depth = 1;
        else if (/[0-9tfn-]/.test(c)) this.state = "scalar";
        else {
          this.state = "opaque";
          return;
        }
      } else if (this.state === "after" && c === ",") this.state = "key";
      else if ((this.state === "key" || this.state === "after") && c === "}") {
        this.state = this.inRequest ? "after" : "done";
        this.inRequest = false;
      } else {
        this.state = "opaque";
        return;
      }
    }
  }

  details(activeModel?: string) {
    const model = this.id;
    if (!model || this.state !== "done") return;
    const monitor =
      model !== activeModel &&
      (model === flashLite || model === sonar) &&
      this.hasRequest &&
      !this.tools;
    return { model, monitor };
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
  const cap = 1024 * 1024;
  let buffer = Buffer.allocUnsafe(sse ? 64 * 1024 : cap);
  let length = 0;
  let skipped = false;
  const flush = () => {
    if (length && length <= buffer.length) onLine(buffer.subarray(0, length));
    length = 0;
  };
  return {
    get skipped() {
      return skipped;
    },
    write(chunk: Buffer) {
      for (let offset = 0; offset < chunk.length;) {
        const lf = sse ? chunk.indexOf(10, offset) : -1;
        const end = lf < 0 ? chunk.length : lf;
        const required = length + end - offset;
        // thoughtSignature alone can exceed 142 KiB. Grow only the passive copy;
        // if even its hard cap is insufficient, absence of a terminal is unknowable.
        if (required > buffer.length && required <= cap) {
          const larger = Buffer.allocUnsafe(Math.min(cap, Math.max(required, buffer.length * 2)));
          buffer.copy(larger, 0, 0, length);
          buffer = larger;
        }
        if (required <= buffer.length && length <= cap) {
          chunk.copy(buffer, length, offset, end);
          length += end - offset;
        } else {
          length = cap + 1;
          skipped = true;
        }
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
  complete: (timestamp: number | undefined, inspected: boolean) => void,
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
    complete(valid ? timestamp : undefined, valid && !sample.skipped);
    finishDrain?.();
  };
  decoder?.on("data", (chunk: Buffer) => sample.write(chunk));
  decoder?.once("error", () => done());
  // A padded compressed member can reach readable EOF before its HTTP stream
  // closes. The transport, not the codec, owns the final outcome/timestamp.
  decoder?.once("end", () => {
    if (timestamp !== undefined) done(true);
  });
  return {
    get abandoned() {
      return finished && timestamp === undefined;
    },
    get draining() {
      return !finished ? drained : undefined;
    },
    write(chunk: Buffer, track = false) {
      if (finished || decoder?.readableEnded) return;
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
      if (decoder && !decoder.readableEnded) decoder.end();
      else done(true);
    },
    // The HTTP stream broke, not necessarily the decoder. Flush queued writes
    // without requiring a gzip trailer / Brotli end marker that may never arrive.
    cut() {
      if (finished) return;
      if (decoder && !decoder.readableEnded) decoder.flush(() => done(true));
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
