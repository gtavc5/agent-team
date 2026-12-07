import { act, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { App } from "../../src/App";
import { ServerProvider, useServerClient, useServerSelector } from "../../src/state/serverContext";
import { FakeSocket } from "../fakeSocket";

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

function useTestServer() {
  const client = useServerClient();
  const state = useServerSelector((s) => s);
  return { ...client, ...state };
}

export type TestServerHandle = ReturnType<typeof useTestServer>;

export function mountServerHook(
  snapshot?: unknown,
  wrapper?: ({ children }: { children: ReactNode }) => ReactNode,
) {
  const ProviderWrapper = ({ children }: { children: ReactNode }) => {
    const content = <ServerProvider>{children}</ServerProvider>;
    return wrapper ? wrapper({ children: content }) : content;
  };
  const hook = renderHook(() => useTestServer(), { wrapper: ProviderWrapper });
  const sock = latestSocket();
  act(() => openSocket(sock, snapshot));
  return { ...hook, sock };
}
