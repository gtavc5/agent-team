import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { Writable } from "node:stream";

// Own only this spawned process. A broken stdin or a recorder failure must
// not leave Pi running after its scratch home has been removed.
export function trackCaptureChild(
  child: ChildProcess & { stdin: Writable },
  killAfter: number,
  terminateAfter?: number,
) {
  const closed = once(child, "close");
  void closed.catch(() => {}); // Report spawn errors on cleanup even if stdout ended first.
  const terminate = () => child.kill("SIGTERM");
  const kill = () => child.kill("SIGKILL");
  child.stdin.on("error", terminate);
  const terminateTimer =
    terminateAfter === undefined ? undefined : setTimeout(terminate, terminateAfter);
  const killTimer = setTimeout(kill, killAfter);
  return async () => {
    clearTimeout(terminateTimer);
    clearTimeout(killTimer);
    child.stdin.end();
    const reap = setTimeout(kill, 3000);
    try {
      await closed;
    } finally {
      clearTimeout(reap);
    }
  };
}
