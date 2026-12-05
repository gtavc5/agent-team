// @vitest-environment jsdom
import { expect, it } from "vitest";
import {
  findLatestMessageElement,
  isMessageRectVisible,
  shouldShowJumpToLatest,
} from "../src/viewport/jumpLatest";

it.each([
  [-1000, 900, true], // Tall row spans the viewport.
  [580, 1200, true],
  [600, 900, false], // Touching the edge is not visible.
  [0, 100, false],
  [200, 200, false],
])("checks overlap and nonzero layout for rect %i..%i", (top, bottom, visible) => {
  expect(
    isMessageRectVisible(
      new DOMRect(0, 100, 800, 500),
      new DOMRect(0, top, bottom === top ? 0 : 700, bottom - top),
    ),
  ).toBe(visible);
});

it("prefers the exact message, falls back to the last system row, and ignores HistoryHint", () => {
  const scroller = document.createElement("div");
  scroller.innerHTML = `
    <div class="messages-content">
      <div class="message" id="msg-m1"></div>
      <div class="system-message"></div>
      <div class="history-hint"></div>
    </div>`;
  document.body.append(scroller);
  try {
    expect(findLatestMessageElement(scroller, "m1")).toBe(scroller.querySelector("#msg-m1"));
    const system = scroller.querySelector(".system-message")!;
    expect(findLatestMessageElement(scroller, "missing")).toBe(system);
    system.remove();
    scroller.querySelector(".message")!.remove();
    expect(findLatestMessageElement(scroller, "missing")).toBeNull();
  } finally {
    scroller.remove();
  }
});

it("offers Jump to latest only when loaded history is off-screen and not following", () => {
  const ready = { following: false, messagesLoaded: true, messageCount: 3, latestVisible: false };
  expect(shouldShowJumpToLatest(ready)).toBe(true);
  for (const patch of [
    { following: true },
    { messagesLoaded: false },
    { messageCount: 0 },
    { latestVisible: true },
  ]) {
    expect(shouldShowJumpToLatest({ ...ready, ...patch })).toBe(false);
  }
});
