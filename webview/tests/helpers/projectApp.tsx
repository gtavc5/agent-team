import { act, render } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { App } from "../../src/App";
import type { Project, Workspace } from "../../src/domain/client";
import { FakeSocket, initFrame, messagePage } from "../fakeSocket";

// App mirrors selection to the URL. Each test starts in a fresh browser tab.
afterEach(() => {
  const url = new URL(location.href);
  url.searchParams.delete("ws");
  history.replaceState(history.state, "", url);
});

function receive(socket: FakeSocket, ...frames: unknown[]) {
  act(() => {
    for (const frame of frames) socket.receive(frame);
  });
}

export function bootProjectApp(
  workspaces: Workspace[],
  projects: Project[],
  active: string,
  fields: Record<string, unknown> = {},
) {
  window.history.replaceState(null, "", `?ws=${encodeURIComponent(active)}`);
  const view = render(<App />);
  const sock = FakeSocket.instances.at(-1)!;
  act(() => sock.open());
  receive(sock, initFrame(workspaces, { projects, ...fields }));
  const recv = (frame: unknown) => receive(sock, frame);
  const history = (...args: Parameters<typeof messagePage>) => recv(messagePage(...args));
  return { ...view, sock, recv, history };
}

export function setupProjectApp() {
  vi.useFakeTimers();
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
}

export function resetProjectApp() {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}
