import type { RpcExtensionUIResponse, RpcResponse } from "@earendil-works/pi-coding-agent";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { retireOnEof } from "./retire";
import { windowsPiEntry } from "./pi-package-entry";
import { parseJson, optional } from "./pi-values";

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
export type PiRpcImage = { type: "image"; data: string; mimeType: string };
type PromptOptions = {
  timeoutMs?: number;
  images?: PiRpcImage[];
  onBeforeWrite?: () => void;
  onStarted?: () => void;
};
export type PiTransport = {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  child?: ChildProcess;
};
type ClientOptions = { requestTimeoutMs?: number; maxFrameBytes?: number };
export type PiRpcSpawnOptions = ClientOptions & {
  binary?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  detached?: boolean;
};
export class PiRpcResponseError extends Error {}
type Fields = Record<string, unknown>;
type Success = Extract<RpcResponse, { success: true }>;
export type Command = Success["command"];
export type Payload<C extends Command> =
  Extract<Success, { command: C }> extends { data: infer T } ? T : void;
type Pending = { command: string; finish: (error?: Error, data?: unknown) => void };
const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

export class PiRpcClient extends EventEmitter {
  private readonly pending = new Map<string, Pending>();
  private readonly closed = new AbortController();
  private writes = Promise.resolve();
  private nextId = 0;
  private stderrTail = "";
  retire() {
    const { child, stdin } = this.transport;
    return child ? retireOnEof(child, stdin) : this.shutdown();
  }
  constructor(
    private readonly transport: PiTransport,
    private readonly options: ClientOptions = {},
  ) {
    super();
    const { stdin, stdout, stderr, child } = transport;
    const decoder = new LfJsonLineDecoder(options.maxFrameBytes);
    const read = (decode: () => unknown[]) => {
      let frames: unknown[];
      try {
        frames = decode();
      } catch (error) {
        return this.fail(asError(error));
      }
      for (const frame of frames) this.dispatch(frame);
    };
    stdout.on("data", (chunk: Buffer | string) => read(() => decoder.push(chunk)));
    stdout.on("end", () => {
      read(() => decoder.end());
      const exit = child?.exitCode ?? child?.signalCode;
      this.fail(new Error(exit != null ? `Pi process exited (${exit})` : "Pi RPC stdout ended"));
    });
    for (const [name, stream] of Object.entries({ stdin, stdout })) {
      stream.on("error", (error: unknown) => this.fail(asError(error)));
      stream.on("close", () => {
        if (name !== "stdin" || !stdin.writableEnded) this.fail(new Error(`Pi RPC ${name} closed`));
      });
    }
    stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2048);
      this.emit("stderr", chunk.toString());
    });
    stderr?.on("error", (error) => this.emit("stderr", error.message));
    child?.on("error", (error) => this.fail(error));
    // Child exit can precede buffered stdout; close cannot.
    child?.once("close", (code, signal) =>
      this.fail(new Error(`Pi process exited (${code ?? signal ?? "unknown"})`)),
    );
  }
  static spawn(options: PiRpcSpawnOptions = {}): PiRpcClient {
    const { binary = "pi", args = ["--mode", "rpc"], cwd, env, detached = true } = options;
    const entry = windowsPiEntry(binary, env);
    const config = { cwd, env, detached, windowsHide: true, stdio: "pipe" as const };
    const child = entry
      ? spawn(process.execPath, [entry, ...args], config)
      : spawn(binary, args, config);
    const { stdin, stdout, stderr } = child;
    return new PiRpcClient({ stdin, stdout, stderr, child }, options);
  }
  input<C extends "prompt" | "steer">(command: C, message: string, options: PromptOptions = {}) {
    return this.call(command, { message, images: options.images }, options);
  }
  getSessionStats = async (): Promise<Fields> => ({ ...(await this.call("get_session_stats")) });
  sendExtensionUIResponse = (response: RpcExtensionUIResponse) => this.write(response);
  call<C extends Command>(
    command: C,
    fields?: Fields,
    options: PromptOptions = {},
  ): Promise<Payload<C>> {
    const signal = this.closed.signal;
    if (signal.aborted) return Promise.reject(asError(signal.reason));
    const id = `req-${++this.nextId}`;
    const timeout = options.timeoutMs ?? this.options.requestTimeoutMs ?? 30_000;
    return new Promise<Payload<C>>((resolve, reject) => {
      const expire = () => finish(new Error(`Pi RPC ${command} timed out after ${timeout}ms`));
      const timer = setTimeout(expire, timeout).unref();
      const finish = (error?: Error, data?: unknown) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        if (error) return reject(error);
        // A prompt's started receipt must be visible to the next stdout frame.
        if ((data as Fields | undefined)?.disposition === "started") options.onStarted?.();
        resolve(data as Payload<C>);
      };
      this.pending.set(id, { command, finish });
      void this.write({ id, type: command, ...fields }, () => {
        if (!this.pending.has(id)) throw new Error("Pi request expired before write");
        options.onBeforeWrite?.();
      }).catch((error) => finish(asError(error)));
    });
  }
  private write(message: Fields, beforeWrite?: () => void): Promise<void> {
    const signal = this.closed.signal;
    const write = this.writes.then(async () => {
      signal.throwIfAborted();
      const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
      beforeWrite?.();
      if (!this.transport.stdin.write(bytes)) await once(this.transport.stdin, "drain", { signal });
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
  private dispatch(frame: unknown): void {
    const response = frame as Fields | null;
    if (response?.type !== "response") {
      this.emit("event", frame);
      return;
    }
    const { id, command, success, data, error } = response;
    const pending = typeof id === "string" && this.pending.get(id);
    if (!pending) return;
    // Only explicit, well-formed rejection makes a second steer safe.
    const rejected = success === false && typeof error === "string";
    if (command !== pending.command || (success !== true && !rejected))
      pending.finish(new Error(`Malformed Pi ${pending.command} response`));
    else if (success === true) pending.finish(undefined, data);
    else pending.finish(new PiRpcResponseError(String(error)));
  }
  private fail(error: Error): void {
    if (this.closed.signal.aborted) return;
    const reason = this.stderrTail
      ? new Error(`${error.message}: ${this.stderrTail.trim()}`)
      : error;
    this.closed.abort(reason);
    for (const pending of this.pending.values()) pending.finish(reason);
    this.emit("closed", reason);
  }
  async shutdown(totalTimeoutMs = 10_000): Promise<void> {
    const { child, stdin } = this.transport;
    const alive = () => child?.exitCode === null && child.signalCode === null;
    const wait = (ms: number) =>
      child && alive() && ms > 0
        ? once(child, "exit", { signal: AbortSignal.timeout(Math.ceil(ms)) }).catch(() => undefined)
        : undefined;
    const deadline = Date.now() + totalTimeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    if (!stdin.destroyed) stdin.end();
    // Windows must start taskkill and enumerate the tree before the same deadline.
    const grace = process.platform === "win32" ? 0.25 : 0.75;
    await wait(Math.min(4500, totalTimeoutMs * grace));
    const pid = child?.pid;
    if (!child || !pid || !alive()) return;
    if (process.platform === "win32") {
      const args = ["/PID", String(pid), "/T", "/F"];
      try {
        await promisify(execFile)("taskkill", args, { timeout: Math.max(1, remaining()) });
      } catch (error) {
        if (alive()) throw error;
      }
    } else {
      const signal = (name: NodeJS.Signals) =>
        optional(
          () => process.kill(-pid, name),
          () => alive() && child.kill(name),
        );
      signal("SIGTERM");
      await wait(Math.min(1500, remaining() / 2));
      if (alive()) signal("SIGKILL");
    }
    await wait(remaining());
    if (alive()) throw Error("Pi process did not exit");
  }
}
