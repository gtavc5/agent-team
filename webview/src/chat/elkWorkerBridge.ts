import ElkApi, { type ElkLayoutArguments, type ElkNode } from "elkjs/lib/elk-api.js";
import workerUrl from "elkjs/lib/elk-worker.min.js?url";

// Mermaid spreads its measured SVG nodes and callbacks into ELK's JSON graph.
// Drop back-edges, not repeated children: two edges may share the same metadata.
function layoutData(value: unknown, ancestors = new Set<object>()): unknown {
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value === null || typeof value !== "object") return value;
  if ((typeof Node !== "undefined" && value instanceof Node) || ancestors.has(value)) {
    return undefined;
  }
  ancestors.add(value);
  const data: unknown = Array.isArray(value)
    ? value.map((child) => layoutData(child, ancestors)).filter((child) => child !== undefined)
    : Object.fromEntries(
        Object.entries(value)
          .map(([key, child]) => [key, layoutData(child, ancestors)])
          .filter(([, child]) => child !== undefined),
      );
  ancestors.delete(value);
  return data;
}

function offlineWorker(): Worker {
  // Node/jsdom only. A static JS import here would also bundle the GWT engine
  // into the webview, even though the browser only needs its asset URL.
  if (typeof process === "undefined" || !process.getBuiltinModule) {
    throw new Error("ELK layout requires a Web Worker");
  }
  const require = process.getBuiltinModule("module").createRequire(import.meta.url);
  const { Worker: OfflineWorker } = require("elkjs/lib/elk-worker.min.js") as {
    Worker: new () => Worker;
  };
  const worker = new OfflineWorker();
  // The synchronous stand-in owns no thread and has no terminate method.
  if (typeof worker.terminate !== "function") worker.terminate = () => {};
  return worker;
}

const idleMs = 30_000;
let current: ElkSession | undefined;

class ElkSession {
  private readonly pending = new Set<(error: Error) => void>();
  private idle?: ReturnType<typeof setTimeout>;
  private readonly client = new ElkApi({
    workerFactory: () => {
      if (typeof Worker === "undefined") return offlineWorker();
      const worker = new Worker(workerUrl);
      const fail = (event: Event) => {
        event.preventDefault();
        const reason = new Error(
          `ELK worker ${event.type}: ${(event as ErrorEvent).message || "communication failed"}`,
        );
        for (const reject of this.pending) reject(reason);
        this.close();
      };
      worker.addEventListener("error", fail);
      worker.addEventListener("messageerror", fail);
      return worker;
    },
  });

  private close() {
    if (current !== this) return;
    current = undefined;
    clearTimeout(this.idle);
    this.client.terminateWorker();
  }

  async layout(graph: ElkNode, options?: ElkLayoutArguments): Promise<ElkNode> {
    clearTimeout(this.idle);
    let cancel!: (error: Error) => void;
    try {
      return await new Promise<ElkNode>((resolve, reject) => {
        cancel = reject;
        this.pending.add(cancel);
        this.client.layout(layoutData(graph) as ElkNode, options).then(resolve, reject);
      });
    } finally {
      this.pending.delete(cancel);
      if (current === this && !this.pending.size) {
        this.idle = setTimeout(() => this.close(), idleMs);
        this.idle.unref?.(); // The offline idle timer must not keep Node alive.
      }
    }
  }
}

// Mermaid constructs one adapter per render. Share the *client* so elk-api's
// PromisedWorker owns one message dispatcher and one sequence of request IDs.
export default class ElkWorkerBridge {
  async layout(graph: ElkNode, options?: ElkLayoutArguments) {
    return (current ??= new ElkSession()).layout(graph, options);
  }
}
