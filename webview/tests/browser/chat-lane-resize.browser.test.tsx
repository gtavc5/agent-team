import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { setLocaleOverride } from "../../src/ui/i18n";
import { CHAT_WIDTH_STORAGE_KEY } from "../../src/workspace/chatWidth";
import { initFrame } from "../fakeSocket";
import { cleanupSocketApp, get, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { agent, workspace } from "../helpers/fixtures";
import { stubHealth } from "../helpers/sidebar";
import "../../src/styles.css";

const leadAgent = agent("chat-width-agent");
const lead = workspace("lead", { agents: [leadAgent] });

beforeEach(() => {
  localStorage.clear();
  stubHealth();
});

afterEach(() => {
  setLocaleOverride(null);
  cleanupSocketApp();
});

function mountLead() {
  const result = mountSocketApp(lead.id, initFrame([lead]));
  socketReceiver(result.sock).historyPage(lead.id, [], { hasMore: false });
  return result;
}

const laneRect = () => get(".chat-lane").getBoundingClientRect();
const rightHandle = () => get<HTMLElement>(".chat-lane-resize-right");
const leftHandle = () => get<HTMLElement>(".chat-lane-resize-left");
const handleCenter = (el: HTMLElement) => {
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
};

async function dragBy(fromX: number, toX: number, y: number) {
  const session = cdp();
  const frame = window.frameElement!.getBoundingClientRect();
  const point = (x: number) => ({
    x: frame.x + (x * frame.width) / innerWidth,
    y: frame.y + (y * frame.height) / innerHeight,
  });
  await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point(fromX) });
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    ...point(fromX),
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...point(fromX + ((toX - fromX) * i) / steps),
      button: "left",
      buttons: 1,
    });
  }
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    ...point(toX),
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

it("drags the right handle to a persisted custom width and full width, then resets", async () => {
  await themedViewport(1600, 900, "dark");
  const first = mountLead();
  await expect.poll(() => laneRect().width).toBeGreaterThan(0);
  const initial = laneRect();
  expect(initial.width).toBeGreaterThan(890);
  expect(initial.width).toBeLessThan(900);

  // Separators are out-of-flow absolute handles and never cover the scrollbar center.
  for (const handle of [leftHandle(), rightHandle()]) {
    expect(getComputedStyle(handle).position).toBe("absolute");
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.title).toBe("Drag to resize · Double-click to reset");
  }
  const messages = get(".messages");
  const scrollbarX = messages.getBoundingClientRect().right - 5;
  const laneMidY = (initial.top + initial.bottom) / 2;
  expect(document.elementFromPoint(scrollbarX, laneMidY)).toBe(messages);

  const grab = handleCenter(rightHandle());
  const deltaX = 120;
  await dragBy(grab.x, grab.x + deltaX, grab.y);
  await expect.poll(() => laneRect().width).toBeGreaterThan(initial.width + 80);
  const widened = laneRect().width;
  // The right edge follows the pointer 1:1 whether centered or flush-left.
  expect(laneRect().right - initial.right).toBeCloseTo(deltaX, 0);
  const stored = localStorage.getItem(CHAT_WIDTH_STORAGE_KEY);
  expect(stored).toMatch(/^\d+$/);
  expect(Math.round(widened)).toBe(Number(stored));

  // Remount without clearing storage: the custom pixel width survives.
  first.view.unmount();
  document.getElementById("root")?.remove();
  mountLead();
  await expect.poll(() => Math.abs(laneRect().width - widened)).toBeLessThan(2);

  // Dragging near the column's right edge snaps to dynamic full width.
  const col = get(".chat-column");
  const colStyle = getComputedStyle(col);
  const colContentWidth =
    col.clientWidth - parseFloat(colStyle.paddingLeft) - parseFloat(colStyle.paddingRight);
  const secondGrab = handleCenter(rightHandle());
  await dragBy(secondGrab.x, get(".chat-column").getBoundingClientRect().right, secondGrab.y);
  await expect.poll(() => localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBe("full");
  await expect.poll(() => rightHandle().getAttribute("aria-valuetext")).toBe("Full width");
  await nextPaint();
  expect(laneRect().width).toBeCloseTo(colContentWidth - 6, 0);

  // Full mode tracks later column width changes dynamically.
  await page.viewport(1400, 900);
  await nextPaint();
  const narrowerColWidth =
    col.clientWidth -
    parseFloat(getComputedStyle(col).paddingLeft) -
    parseFloat(getComputedStyle(col).paddingRight);
  expect(laneRect().width).toBeCloseTo(narrowerColWidth - 6, 0);
  await page.viewport(1600, 900);
  await nextPaint();
  expect(laneRect().width).toBeCloseTo(colContentWidth - 6, 0);

  fireEvent.dblClick(rightHandle());
  await expect.poll(() => localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBeNull();
  await expect.poll(() => Math.abs(laneRect().width - 896)).toBeLessThan(2);
  expect(rightHandle().getAttribute("aria-valuetext")).toBe("Default");
});

it("resizes from the left handle and supports keyboard width controls", async () => {
  await themedViewport(1600, 900, "light");
  mountLead();
  await expect.poll(() => laneRect().width).toBeGreaterThan(890);

  // Default lane is centered on 1600px: dragging the left edge outward moves left 1:1.
  const initial = laneRect();
  const leftGrab = handleCenter(leftHandle());
  await dragBy(leftGrab.x, leftGrab.x - 60, leftGrab.y);
  await expect.poll(() => laneRect().width).toBeGreaterThan(initial.width + 100);
  expect(laneRect().left - initial.left).toBeCloseTo(-60, 0);
  expect(Number(localStorage.getItem(CHAT_WIDTH_STORAGE_KEY))).toBeCloseTo(laneRect().width, 0);

  // Narrower on mobile: custom width ignored, handles hidden.
  const widened = laneRect().width;
  await page.viewport(390, 844);
  await nextPaint();
  expect(getComputedStyle(leftHandle()).display).toBe("none");
  expect(getComputedStyle(rightHandle()).display).toBe("none");
  expect(laneRect().width).toBeLessThan(widened);
  expect(laneRect().width).toBeCloseTo(get(".chat-column").clientWidth - 6, 0);
  await page.viewport(1600, 900);
  await nextPaint();

  // Keyboard: outward widens, inward narrows, End fills, Home resets.
  leftHandle().focus();
  const beforeLeftArrow = laneRect().width;
  await userEvent.keyboard("{ArrowLeft}");
  await expect.poll(() => laneRect().width).toBeCloseTo(beforeLeftArrow + 24, 0);
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(() => laneRect().width).toBeCloseTo(beforeLeftArrow, 0);

  rightHandle().focus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.poll(() => laneRect().width).toBeCloseTo(beforeLeftArrow - 24, 0);
  await userEvent.keyboard("{End}");
  await expect.poll(() => localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBe("full");
  expect(leftHandle().getAttribute("aria-valuetext")).toBe("Full width");
  await userEvent.keyboard("{Home}");
  await expect.poll(() => localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBeNull();
  await expect.poll(() => Math.abs(laneRect().width - 896)).toBeLessThan(2);

  setLocaleOverride("zh-CN");
  await expect.poll(() => rightHandle().title).toBe("拖动调整宽度 · 双击重置");
  expect(rightHandle().getAttribute("aria-label")).toBe("聊天宽度");
  expect(rightHandle().getAttribute("aria-valuetext")).toBe("默认");
  setLocaleOverride("en");
  fireEvent.dblClick(leftHandle());
  await expect.poll(() => localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBeNull();
});
