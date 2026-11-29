import { act, cleanup, fireEvent } from "@testing-library/react";
import { expect, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import type { Message } from "../../src/state/useServer";
import { FakeSocket, messagePage } from "../fakeSocket";
import { paintedContrast } from "./contrast";
import { mountFixedApp } from "./browser";

export function mountSocketApp(activeWorkspace?: string, snapshot?: unknown) {
  if (activeWorkspace !== undefined) localStorage.setItem("activeWsId", activeWorkspace);
  vi.stubGlobal("WebSocket", FakeSocket);
  const view = mountFixedApp();
  const sock = FakeSocket.instances.at(-1)!;
  if (snapshot !== undefined)
    act(() => {
      sock.open();
      sock.receive(snapshot);
    });
  return { view, sock };
}

export function cleanupSocketApp() {
  cleanup();
  document.getElementById("root")?.remove();
  delete document.documentElement.dataset.theme;
  localStorage.clear();
  sessionStorage.clear();
  FakeSocket.instances = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

export function socketReceiver(sock: FakeSocket, defaultWorkspace?: string) {
  const receive = (frame: object) =>
    act(() => sock.receive(defaultWorkspace ? { workspaceId: defaultWorkspace, ...frame } : frame));
  return {
    receive,
    historyPage: (
      workspaceId: string,
      messages: Message[],
      paging?: Parameters<typeof messagePage>[2],
    ) => receive(messagePage(workspaceId, messages, paging)),
    append: (message: Message, fields?: { workspaceId?: string; queued?: boolean }) =>
      receive({ type: "new_message", message, ...fields }),
    streamText: (messageId: string, content: string, workspaceId?: string) =>
      receive({
        type: "stream_event",
        messageId,
        event: { kind: "text_delta", content },
        ...(workspaceId && { workspaceId }),
      }),
  };
}

export const get = <T extends HTMLElement = HTMLElement>(
  selector: string,
  root: ParentNode = document,
) => root.querySelector<T>(selector)!;

export const styleOf = (element: Element) => getComputedStyle(element);
export const foregroundContrast = (element: Element, layers: Element[]) =>
  paintedContrast(
    styleOf(element).color,
    layers.map((layer) => styleOf(layer).backgroundColor),
  );

export const openMobileSidebar = () => fireEvent.click(get(".mobile-menu-btn"));
export const hover = (element: Element) => page.elementLocator(element).hover();
export const box = (target: Element | string) =>
  (typeof target === "string" ? get(target) : target).getBoundingClientRect();
export const centerY = ({ top, bottom }: DOMRect) => (top + bottom) / 2;

export function contentsRange(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  return range;
}

export const themes = ["light", "dark"] as const;
export const useTheme = (theme: string) => (document.documentElement.dataset.theme = theme);

export async function tapCenter(element: Element, checkHit = false, session = cdp()) {
  const { x, y, width, height } = box(element);
  const point = { x: x + width / 2, y: y + height / 2 };
  if (checkHit) expect(element.contains(document.elementFromPoint(point.x, point.y))).toBe(true);
  // The runner scales the test iframe; CDP takes outer viewport coordinates.
  const frame = window.frameElement!.getBoundingClientRect();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      {
        x: frame.x + (point.x * frame.width) / innerWidth,
        y: frame.y + (point.y * frame.height) / innerHeight,
      },
    ],
  });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

export const emulateTouch = (enabled: boolean) =>
  cdp().send("Emulation.setTouchEmulationEnabled", { enabled });
export const emulateMotion = (motion?: string) =>
  cdp().send("Emulation.setEmulatedMedia", {
    features: motion ? [{ name: "prefers-reduced-motion", value: motion }] : [],
  });
