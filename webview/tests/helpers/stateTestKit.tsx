import { act, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { App } from "../../src/App";
import { ServerProvider, useServerClient } from "../../src/state/serverContext";
import { FakeSocket } from "../fakeSocket";
import { afterEach } from "vitest";

// App mirrors selection to the URL. Each test starts in a fresh browser tab.
afterEach(() => {
  const url = new URL(location.href);
  url.searchParams.delete("ws");
  history.replaceState(history.state, "", url);
});

export const latestSocket = () => FakeSocket.instances.at(-1)!;
export const receive = (socket: FakeSocket, ...frames: unknown[]) =>
  act(() => {
    for (const frame of frames) socket.receive(frame);
  });
export { advanceTime } from "./appTestKit";

export function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

export function openSocket(socket: FakeSocket, snapshot?: unknown) {
  socket.open();
  if (snapshot !== undefined) socket.receive(snapshot);
}

export function mountStateApp(snapshot?: unknown) {
  const view = render(<App />);
  const sock = latestSocket();
  act(() => openSocket(sock));
  if (snapshot !== undefined) receive(sock, snapshot);
  return { view, sock };
}

export function mountServerHook(snapshot: unknown) {
  const hook = renderHook(useServerClient, {
    wrapper: ({ children }: { children: ReactNode }) => <ServerProvider>{children}</ServerProvider>,
  });
  const sock = latestSocket();
  act(() => openSocket(sock, snapshot));
  return { ...hook, sock };
}
