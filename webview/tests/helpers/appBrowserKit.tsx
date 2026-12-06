import { act, cleanup } from "@testing-library/react";
import { expect, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import type { Message } from "../../src/domain/client";
import { FakeSocket, messagePage } from "../fakeSocket";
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

export const button = (name: string | RegExp, scope: Pick<typeof page, "getByRole"> = page) =>
  scope.getByRole("button", { name, exact: true });

export const get = <T extends HTMLElement = HTMLElement>(
  selector: string,
  root: ParentNode = document,
) => root.querySelector<T>(selector)!;

export const styleOf = (element: Element) => getComputedStyle(element);
export const hover = (element: Element) => page.elementLocator(element).hover();
export const box = (target: Element | string) =>
  (typeof target === "string" ? get(target) : target).getBoundingClientRect();
export const centerY = ({ top, bottom }: DOMRect) => (top + bottom) / 2;
export function bounds(element: Element | string) {
  const { x, y, width, height } = box(element);
  return { x, y, width, height };
}

export function expectInViewport(element: Element, slack = 0) {
  const { left, right, top, bottom } = box(element);
  expect(Math.min(left, top)).toBeGreaterThanOrEqual(-slack);
  expect(right).toBeLessThanOrEqual(innerWidth + slack);
  expect(bottom).toBeLessThanOrEqual(innerHeight + slack);
}

export function expectNoHorizontalOverflow(slack: number, ...regions: Element[]) {
  for (const region of regions) {
    expect(region.scrollWidth, region.className).toBeLessThanOrEqual(region.clientWidth + slack);
  }
}
export const centerX = ({ left, right }: DOMRect) => (left + right) / 2;
export const hits = (element: Element, rect = box(element), dx = 0, dy = 0) =>
  element.contains(document.elementFromPoint(centerX(rect) + dx, centerY(rect) + dy));

export function expectTouchCorners(element: Element, width: number, height: number) {
  const mark = box(element);
  const dx = width / 2 - 0.25;
  const dy = height / 2 - 0.25;
  for (const x of [-dx, dx])
    for (const y of [-dy, dy]) expect(hits(element, mark, x, y)).toBe(true);
}

export function contentsRange(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  return range;
}

export const themes = ["light", "dark"] as const;
export const useTheme = (theme: string) => (document.documentElement.dataset.theme = theme);

export async function tapCenter(element: Element, checkHit = false, session = cdp()) {
  const rect = box(element);
  if (checkHit) expect(hits(element, rect)).toBe(true);
  await tapPoint({ x: centerX(rect), y: centerY(rect) }, session);
}

export async function tapPoint(point: { x: number; y: number }, session = cdp()) {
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

export async function emulateTouch(enabled: boolean, session = cdp()) {
  await session.send("Emulation.setTouchEmulationEnabled", { enabled });
  if (enabled) return;
  // Blink's GestureTap arms a ~150ms EventHandler::active_interval_timer_ that
  // survives early :active clears (e.g. a BeginMainFrame fake mousemove) and
  // later clears :hover in the next test. An off-screen mouse press/release
  // stops that timer without clicking test DOM, and moving across the iframe
  // corner back off-screen clears stale inner :active/:hover.
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: -1,
    y: -1,
    button: "left",
    clickCount: 1,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: -1,
    y: -1,
    button: "left",
    clickCount: 1,
  });
  const frame = window.frameElement?.getBoundingClientRect();
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: frame ? Math.ceil(frame.x) : 0,
    y: frame ? Math.ceil(frame.y) : 0,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: -1,
    y: -1,
  });
}
export const emulateMotion = (motion?: string) =>
  cdp().send("Emulation.setEmulatedMedia", {
    features: motion ? [{ name: "prefers-reduced-motion", value: motion }] : [],
  });
