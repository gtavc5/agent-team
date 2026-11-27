import { act, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";
import { App } from "../../src/App";
import { useServer } from "../../src/state/useServer";
import { FakeSocket } from "../fakeSocket";

export const latestSocket = () => FakeSocket.instances.at(-1)!;
export const receive = (socket: FakeSocket, frame: unknown) => act(() => socket.receive(frame));
export const advanceTime = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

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

export function mountServerHook(
  snapshot?: unknown,
  wrapper?: ({ children }: { children: ReactNode }) => ReactNode,
) {
  const hook = renderHook(() => useServer(), wrapper ? { wrapper } : undefined);
  const sock = latestSocket();
  act(() => openSocket(sock, snapshot));
  return { ...hook, sock };
}
