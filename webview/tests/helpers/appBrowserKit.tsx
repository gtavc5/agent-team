import { act, fireEvent } from "@testing-library/react";
import { vi } from "vitest";
import { cdp, page } from "vitest/browser";
import type { Message } from "../../src/state/useServer";
import { FakeSocket, messagePage } from "../fakeSocket";
import { paintedContrast } from "./contrast";
import { mountFixedApp } from "./browser";

export function mountSocketApp(activeWorkspace?: string) {
  if (activeWorkspace !== undefined) localStorage.setItem("activeWsId", activeWorkspace);
  vi.stubGlobal("WebSocket", FakeSocket);
  const view = mountFixedApp();
  return { view, sock: FakeSocket.instances.at(-1)! };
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

export const emulateTouch = (enabled: boolean) =>
  cdp().send("Emulation.setTouchEmulationEnabled", { enabled });
export const emulateMotion = (motion?: string) =>
  cdp().send("Emulation.setEmulatedMedia", {
    features: motion ? [{ name: "prefers-reduced-motion", value: motion }] : [],
  });
