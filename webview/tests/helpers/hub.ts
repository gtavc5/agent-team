import { on } from "node:events";
import { vi } from "vitest";
import { PilotSocket } from "../../../service/tests/e2e/pilot-server";

export function connectHub(origin: string, firstId: string) {
  // Node's native WebSocket emits events from a different realm in jsdom.
  const sockets: PilotSocket[] = [];
  const hydrated = new Set<PilotSocket>();
  const completed = new Map<PilotSocket, Set<string>>();
  let onNextSocket: ((socket: PilotSocket) => void) | undefined;
  const nativeFetch = fetch;
  // Socket updates come from actual I/O; synchronize on rendered outcomes.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  vi.stubGlobal(
    "WebSocket",
    class extends PilotSocket {
      constructor(url: string) {
        super(new URL(new URL(url).pathname, origin.replace(/^http/, "ws")).href);
        sockets.push(this);
        onNextSocket?.(this);
        onNextSocket = undefined;
        const replies = new Set<string>();
        completed.set(this, replies);
        this.on("message", (data) => {
          if (!Buffer.isBuffer(data)) return;
          const frame = JSON.parse(data.toString()) as {
            type: string;
            workspaceId?: string;
            before?: string | null;
            status?: string;
            content?: string;
          };
          if (frame.workspaceId !== firstId) return;
          if (frame.type === "workspace_messages" && frame.before === null) hydrated.add(this);
          if (frame.type === "message_done" && frame.status === "done" && frame.content)
            replies.add(frame.content);
        });
      }
    },
  );
  vi.stubGlobal("fetch", (url: string, options?: RequestInit) =>
    nativeFetch(new URL(url, origin).href, options),
  );
  const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
  localStorage.setItem("activeWsId", firstId);
  return {
    sockets,
    completed,
    hydrated,
    nextSocket: () =>
      new Promise<PilotSocket>((resolve) => {
        onNextSocket = resolve;
      }),
    close() {
      localStorage.clear();
      if (scroll) Object.defineProperty(Element.prototype, "scrollIntoView", scroll);
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      vi.unstubAllGlobals();
    },
  };
}

export async function reconnectHub(socket: PilotSocket) {
  const closed = new Promise<void>((resolve) => socket.once("close", resolve));
  socket.close();
  await closed;
  document.dispatchEvent(new Event("visibilitychange"));
}

// Delay one genuine reply without blocking later frames on the same connection.
export function holdHubReply(
  socket: PilotSocket,
  matches: (frame: Record<string, unknown>) => boolean,
) {
  return new Promise<(target?: PilotSocket) => void>((resolve) => {
    const deliver = socket.onmessage!;
    socket.onmessage = (event) => {
      if (
        typeof event.data !== "string" ||
        !matches(JSON.parse(event.data) as Record<string, unknown>)
      )
        return deliver.call(socket, event);
      socket.onmessage = deliver;
      resolve((target = socket) => target.onmessage!.call(target, event));
    };
  });
}

// Wait on the real socket without intercepting delivery or polling the DOM.
export async function waitForHubReply(
  socket: PilotSocket,
  matches: (frame: Record<string, unknown>) => boolean,
  label: string,
) {
  try {
    for await (const [data] of on(socket, "message", {
      close: ["close"],
      signal: AbortSignal.timeout(4000),
    })) {
      if (Buffer.isBuffer(data) && matches(JSON.parse(data.toString()) as Record<string, unknown>))
        return;
    }
  } catch (error) {
    throw new Error(`Waiting for Hub reply: ${label}`, { cause: error });
  }
  throw new Error(`Hub disconnected before sending ${label}`);
}
