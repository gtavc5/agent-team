import { StringDecoder } from "node:string_decoder";

export function parseJson<T = unknown>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}
export type Row = Record<string, unknown>;
export const row = (v: unknown): Row => (v && typeof v === "object" ? (v as Row) : {});
export const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.map(row) : []);
export const string = (v: unknown) => (typeof v === "string" ? v : undefined);

export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
type FrameErrorCode = "frame_too_large" | "invalid_json" | "incomplete_tail_frame";

export class PiRpcFrameError extends Error {
  constructor(
    readonly code: FrameErrorCode,
    message: string,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}
/** LF frames are bounded in bytes, before decoding UTF-8. */
export class LfJsonLineDecoder {
  private utf8 = new StringDecoder("utf8");
  private partial = "";
  private size = 0;
  private failure?: PiRpcFrameError;

  constructor(readonly maxFrameBytes = MAX_FRAME_BYTES) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 0)
      throw new RangeError("maxFrameBytes must be a non-negative safe integer");
  }

  push(chunk: Buffer | Uint8Array | string): unknown[] {
    // Latch protocol framing errors permanently so callers cannot resume mid-frame after corruption.
    if (this.failure) throw this.failure;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const frames: unknown[] = [];
    for (let start = 0; start < bytes.length;) {
      const lf = bytes.indexOf(0x0a, start);
      const part = bytes.subarray(start, lf < 0 ? bytes.length : lf);
      this.size += part.length;
      if (this.size > this.maxFrameBytes)
        this.fail("frame_too_large", `Pi RPC frame exceeds the ${this.maxFrameBytes}-byte limit`);
      this.partial += this.utf8.write(part);
      if (lf < 0) break;
      const text = this.partial + this.utf8.end();
      this.partial = "";
      this.size = 0;
      if (text.trim()) {
        const frame = parseJson(text);
        if (frame === undefined) this.fail("invalid_json", "Invalid Pi RPC JSON frame");
        frames.push(frame);
      }
      start = lf + 1;
    }
    return frames;
  }

  end(): unknown[] {
    if (this.failure) throw this.failure;
    if ((this.partial + this.utf8.end()).trim())
      this.fail("incomplete_tail_frame", "Pi RPC ended with an incomplete tail frame");
    return [];
  }

  private fail(code: FrameErrorCode, message: string): never {
    this.partial = "";
    throw (this.failure = new PiRpcFrameError(code, message));
  }
}
