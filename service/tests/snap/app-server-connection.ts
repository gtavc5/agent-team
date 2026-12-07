import { EventEmitter } from "node:events";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
export function appServerConnection(write: Transport["write"]) {
  const wire = new EventEmitter<{ message: [RpcMessage]; close: [string] }>();
  const deliver = (m: RpcMessage) => {
    wire.emit("message", m);
  };
  const exit = (reason: string) => {
    wire.emit("close", reason);
  };
  const transport: Transport = {
    write,
    onMessage: (cb) => wire.on("message", cb),
    onClose: (cb) => wire.once("close", cb),
    close: () => queueMicrotask(() => exit("codex app-server exited (SIGTERM)")),
    retireProcess: () => {
      exit("codex app-server exited (0)");
      return Promise.resolve();
    },
  };
  return { deliver, exit, transport };
}
