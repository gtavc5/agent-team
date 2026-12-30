import type { RpcExtensionUIResponse, RpcResponse } from "@earendil-works/pi-coding-agent";
import {
  execFile,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter, once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { LfJsonLineDecoder } from "./lf-json";
import { promisify } from "node:util";
import {
  AcpProcessStillRunningError,
  captureAcpExit,
  type AcpProcessTarget,
} from "./acp/process-exit";
import { retireOnEof } from "./retire";
import { explainSpawnError } from "./spawn-error";
import { windowsPiEntry } from "./pi-package-entry";
export { LfJsonLineDecoder, MAX_FRAME_BYTES, PiRpcFrameError } from "./lf-json";

export type PiRpcImage = { type: "image"; data: string; mimeType: string };

type PromptOptions = {
  timeoutMs?: number;
  images?: PiRpcImage[];
  onBeforeWrite?: () => void;
  onStarted?: () => void;
  onResponse?: (data: unknown, rejected: boolean) => void;
};

export type PiTransport = {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  child?: ChildProcess;
};

type ClientOptions = { requestTimeoutMs?: number; maxFrameBytes?: number; cwd?: string };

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
type Pending = {
  command: string;
  finish: (error?: Error, data?: unknown) => void;
  onResponse?: PromptOptions["onResponse"];
  preflight?: (active: boolean) => void;
};

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

export class PiRpcClient extends EventEmitter {
  private readonly pending = new Map<string, Pending>();
  private readonly closed = new AbortController();
  private writes = Promise.resolve();
  private nextId = 0;
  private stderrTail = "";

  get hasPendingRequests(): boolean {
    return this.pending.size > 0;
  }

  get stdinEnded(): boolean {
    return this.transport.stdin.writableEnded;
  }

  async retire() {
    await this.writes.catch(() => undefined);
    const { child, stdin } = this.transport;
    if (child) {
      if (this.closed.signal.aborted || stdin.writableEnded)
        throw new Error("Pi retirement unavailable");
      return retireOnEof(child, stdin);
    }
    return this.shutdown();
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
        // Closing stdin intentionally during shutdown (`writableEnded`) is not a transport failure.
        if (name !== "stdin" || !stdin.writableEnded) this.fail(new Error(`Pi RPC ${name} closed`));
      });
    }

    stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2048);
      this.emit("stderr", chunk.toString());
    });
    stderr?.on("error", (error) => this.emit("stderr", error.message));
    child?.on("error", (error) => this.fail(explainSpawnError(error, this.options.cwd)));
    // Child exit can precede buffered stdout; close cannot.
    child?.once("close", (code, signal) =>
      this.fail(new Error(`Pi process exited (${code ?? signal ?? "unknown"})`)),
    );
  }

  // Make Pi its own POSIX process-group leader so shutdown's `kill(-pid)` reaps foreground
  // tool descendants without signaling YAAT or separately-detached `pi-subagents` runners.
  static spawn(options: PiRpcSpawnOptions = {}): PiRpcClient {
    const { binary = "pi", args = ["--mode", "rpc"], cwd, env, detached = true } = options;
    const entry = windowsPiEntry(binary, env);
    const config = {
      cwd,
      env,
      // Unix shutdown signals a process group; Windows taskkill follows the tree by PID.
      detached: process.platform === "win32" ? false : detached,
      windowsHide: true,
      stdio: "pipe" as const,
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = entry
        ? spawn(process.execPath, [entry, ...args], config)
        : spawn(binary, args, config);
    } catch (error) {
      throw explainSpawnError(error, cwd);
    }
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
      let budget = timeout;
      const expire = () => finish(new Error(`Pi RPC ${command} timed out after ${budget}ms`));
      let timer = setTimeout(expire, timeout).unref();
      // Never let repeated compaction notifications renew a prompt indefinitely.
      const deadline = performance.now() + 15 * 60_000;
      let compacting = false;
      const preflight = (active: boolean) => {
        if (compacting === active) return;
        compacting = active;
        clearTimeout(timer);
        budget = Math.max(
          1,
          Math.ceil(Math.min(active ? Infinity : timeout, deadline - performance.now())),
        );
        timer = setTimeout(expire, budget).unref();
      };
      const finish = (error?: Error, data?: unknown) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        if (error) return reject(error);
        // A prompt's started receipt must be visible to the next stdout frame.
        if ((data as Fields | undefined)?.disposition === "started") options.onStarted?.();
        resolve(data as Payload<C>);
      };
      this.pending.set(id, { command, finish, onResponse: options.onResponse });
      void this.write({ id, type: command, ...fields }, () => {
        if (!this.pending.has(id)) throw new Error("Pi request expired before write");
        options.onBeforeWrite?.();
        if (command === "prompt") this.pending.get(id)!.preflight = preflight;
        if (command === "abort") {
          for (const pending of this.pending.values()) {
            pending.preflight?.(false);
            delete pending.preflight;
          }
        }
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
      if (response?.type === "compaction_start" || response?.type === "compaction_end") {
        for (const pending of this.pending.values())
          pending.preflight?.(response.type === "compaction_start");
      }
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
    else {
      // Apply native receipts before processing any later agent_settled frame.
      pending.onResponse?.(data, rejected);
      if (success === true) pending.finish(undefined, data);
      else pending.finish(new PiRpcResponseError(String(error)));
    }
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

  async isolateAcp(target?: AcpProcessTarget): Promise<void> {
    const child = this.transport.child;
    let captured: Awaited<ReturnType<typeof captureAcpExit>> | undefined;
    try {
      if (child && !child.pid) throw Error("Pi process identity unavailable");
      if (child?.pid) captured = await captureAcpExit(child.pid, target);
    } finally {
      try {
        await this.shutdown();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const piAlive = !!child && child.exitCode === null && child.signalCode === null;
        if (captured) {
          const checkExited = captured.checkExited;
          const probe = async () =>
            (!child || child.exitCode !== null || child.signalCode !== null) &&
            (await checkExited());
          throw new AcpProcessStillRunningError(probe, message);
        }
        if (piAlive) {
          throw new AcpProcessStillRunningError(
            () => Promise.resolve(child.exitCode !== null || child.signalCode !== null),
            message,
            true,
          );
        }
        throw error;
      }
    }
    await captured?.confirm();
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
        await promisify(execFile)("taskkill", args, {
          timeout: Math.max(1, remaining()),
          windowsHide: true,
        });
      } catch (error) {
        if (alive()) throw error;
      }
    } else {
      const signal = (name: NodeJS.Signals) => {
        try {
          process.kill(-pid, name);
        } catch {
          if (alive()) child.kill(name);
        }
      };
      signal("SIGTERM");
      await wait(Math.min(1500, remaining() / 2));
      if (alive()) signal("SIGKILL");
    }
    await wait(remaining());
    if (alive()) throw Error("Pi process did not exit");
  }
}
