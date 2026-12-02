import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { LfJsonLineDecoder } from "./lf-json";
import type { PanelOp, PanelRequest, PanelToolsetFrame } from "./panel-dispatch";

const limit = 1024 * 1024;
export type Auth = { kind: "auth"; key: string; token: string };
export type Reply = { id: string; result?: unknown; error?: string };
export type ToHost = Auth | PanelOp | { kind: "cancel"; id: string };
export type ToPi =
  | PanelToolsetFrame
  | (PanelRequest & { id: string })
  | ({ kind: "call_reply" } & Reply)
  | { kind: "auth_error"; code: "unauthorized" };

/** One connection owns both its outstanding requests and their replies. Never replay a call. */
export class PanelSocket {
  private readonly life = new AbortController();
  readonly signal = this.life.signal;
  private readonly replies = new EventEmitter().setMaxListeners(0);

  constructor(readonly socket: Socket) {
    socket.setNoDelay(true).setKeepAlive(true, 30_000);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => this.life.abort(new Error("Panel connection closed")));
  }

  static connect(port: number, key: string, token: string) {
    const peer = new PanelSocket(createConnection({ host: "127.0.0.1", port }));
    peer.send({ kind: "auth", key, token });
    return peer;
  }

  read<T extends ToPi | ToHost>(frame: (value: T) => void, invalid = () => this.close()) {
    const decoder = new LfJsonLineDecoder(limit);
    this.socket.on("data", (chunk: Buffer) => {
      try {
        for (const value of decoder.push(chunk)) {
          if (this.signal.aborted) break;
          frame(value as T);
        }
      } catch {
        invalid();
      }
    });
  }

  close(unauthorized = false) {
    if (this.signal.aborted) return;
    if (unauthorized && this.socket.writable) {
      this.send({ kind: "auth_error", code: "unauthorized" });
      // Flush the terminal frame, but never wait for a stalled reader at shutdown.
      const deadline = setTimeout(() => this.socket.destroy(), 250).unref();
      this.socket.once("close", () => clearTimeout(deadline));
      this.socket.destroySoon();
    } else this.socket.destroy();
    this.life.abort(new Error("Panel connection closed"));
  }

  send(frame: object) {
    this.signal.throwIfAborted();
    const line = JSON.stringify(frame);
    if (Buffer.byteLength(line) > limit) throw new Error("Panel frame exceeds 1 MiB");
    this.socket.write(line + "\n");
  }

  async request<T extends { kind: string }>(frame: T, cancel?: AbortSignal) {
    const id = randomUUID();
    const signal = cancel ? AbortSignal.any([this.signal, cancel]) : this.signal;
    signal.throwIfAborted();
    this.send({ ...frame, id });
    const cancelled = () => {
      if (frame.kind === "call" && !this.signal.aborted) this.send({ kind: "cancel", id });
    };
    cancel?.addEventListener("abort", cancelled, { once: true });
    try {
      const [reply] = (await once(this.replies, `reply:${id}`, { signal })) as [Reply];
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.result;
    } finally {
      cancel?.removeEventListener("abort", cancelled);
    }
  }

  resolve(reply: Reply) {
    this.replies.emit(`reply:${reply.id}`, reply);
  }
}
