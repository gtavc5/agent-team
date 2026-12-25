import { beforeEach, describe, expect, it } from "vitest";
import {
  CHAT_MIN_WIDTH,
  CHAT_WIDTH_STORAGE_KEY,
  chatLaneMarginLeft,
  chatLaneRightOffset,
  chatReadingWidthValue,
  clampChatPixelWidth,
  leftChatDragWidth,
  parseChatWidth,
  readChatWidth,
  rightChatDragWidth,
  stepChatWidth,
  writeChatWidth,
  type ChatLaneGeometry,
} from "../src/workspace/chatWidth";

const geometry: ChatLaneGeometry = {
  colLeft: 268,
  colWidth: 1300,
  floatInset: 6,
  reserve: 268,
};
// K = 1038, maxW = 1294.
const K = geometry.colWidth + geometry.floatInset - geometry.reserve;
const maxW = geometry.colWidth - geometry.floatInset;

describe("chatWidth preference parsing and persistence", () => {
  beforeEach(() => localStorage.clear());

  it("parses null, full, pixel values, and ignores corrupt settings", () => {
    expect(parseChatWidth(null)).toBeNull();
    expect(parseChatWidth("full")).toBe("full");
    expect(parseChatWidth("1280")).toBe(1280);
    expect(parseChatWidth("960.4")).toBe(960);
    for (const bad of [
      "",
      "   ",
      "0",
      "0.4",
      "-12",
      "NaN",
      "Infinity",
      "auto",
      "50%",
      "full-ish",
      "1e3px",
    ]) {
      expect(parseChatWidth(bad)).toBeNull();
    }
  });

  it("persists via localStorage and maps to --reading-width values", () => {
    expect(readChatWidth()).toBeNull();
    expect(chatReadingWidthValue(null)).toBe("56rem");
    expect(chatReadingWidthValue("full")).toBe("100%");
    expect(chatReadingWidthValue(1024)).toBe("1024px");

    writeChatWidth(1180);
    expect(localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBe("1180");
    expect(readChatWidth()).toBe(1180);

    writeChatWidth("full");
    expect(localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBe("full");
    expect(readChatWidth()).toBe("full");

    writeChatWidth(null);
    expect(localStorage.getItem(CHAT_WIDTH_STORAGE_KEY)).toBeNull();
    expect(readChatWidth()).toBeNull();
  });
});

describe("chatWidth drag geometry", () => {
  it("inverts the right edge with zero jump across marginLeft > 0, W = K, and marginLeft = 0", () => {
    for (const w of [CHAT_MIN_WIDTH, 640, 896, K - 1, K, K + 1, 1150, maxW - 32]) {
      const pointerX = geometry.colLeft + chatLaneRightOffset(w, K);
      const next = rightChatDragWidth(pointerX, geometry);
      expect(next).not.toBe("full");
      const nextW = next as number;
      expect(nextW).toBeCloseTo(w, 6);
      expect(chatLaneRightOffset(nextW, K)).toBeCloseTo(chatLaneRightOffset(w, K), 6);
    }
    // The inverse is continuous right where margin-left clamps to 0 (slope 2 → 1).
    const atKLeft = rightChatDragWidth(geometry.colLeft + K - 0.01, geometry) as number;
    const atKRight = rightChatDragWidth(geometry.colLeft + K + 0.01, geometry) as number;
    expect(atKLeft).toBeCloseTo(K, 6);
    expect(atKRight).toBeCloseTo(K, 6);
    expect(atKLeft - atKRight).toBe(0);
    expect(chatLaneMarginLeft(atKRight, K)).toBe(0);
  });

  it("snaps to full within 16px of maxW and transitions back to pixels when pulled inward", () => {
    expect(rightChatDragWidth(geometry.colLeft + maxW - 15.9, geometry)).toBe("full");
    expect(rightChatDragWidth(geometry.colLeft + maxW - 16, geometry)).toBe("full");
    const inward = rightChatDragWidth(geometry.colLeft + maxW - 40, geometry);
    expect(inward).toBe(maxW - 40);
  });

  it("clamps pixel widths to CHAT_MIN_WIDTH and respects a smaller maxW", () => {
    expect(rightChatDragWidth(geometry.colLeft + 10, geometry)).toBe(CHAT_MIN_WIDTH);
    expect(clampChatPixelWidth(100, 200)).toBe(200);
    expect(clampChatPixelWidth(500, 300)).toBe(300);
    const narrow: ChatLaneGeometry = { ...geometry, colWidth: 306, reserve: 0 };
    // maxW = 300 < CHAT_MIN_WIDTH: maxW wins over the minimum.
    expect(rightChatDragWidth(narrow.colLeft + 100, narrow)).toBe(300);
  });

  it("tracks the left edge continuously for centered starts, including outward past colLeft", () => {
    const startW = 800;
    const startPointerX = geometry.colLeft + chatLaneMarginLeft(startW, K);
    expect(leftChatDragWidth(startPointerX, startW, startPointerX, geometry)).toBe(startW);

    for (const targetLeft of [240, 119, 10, 0, -15, -60]) {
      const pointerX = geometry.colLeft + targetLeft;
      const next = leftChatDragWidth(pointerX, startW, startPointerX, geometry) as number;
      expect(next).toBe(K - 2 * targetLeft);
      expect(chatLaneMarginLeft(next, K)).toBe(Math.max(0, targetLeft));
    }
  });

  it("keeps flush-left starts jump-free at grab and tracks pointer delta both ways", () => {
    const startW = 1200; // > K, so marginLeft is already 0.
    const startPointerX = geometry.colLeft + 2;
    expect(leftChatDragWidth(startPointerX, startW, startPointerX, geometry)).toBe(startW);
    expect(leftChatDragWidth(startPointerX + 100, startW, startPointerX, geometry)).toBe(
      startW - 100,
    );
    expect(leftChatDragWidth(startPointerX - 40, startW, startPointerX, geometry)).toBe(
      startW + 40,
    );
    expect(leftChatDragWidth(geometry.colLeft - 500, startW, startPointerX, geometry)).toBe("full");
  });

  it("steps keyboard width in pixels with direction-aware deltas and caps at full", () => {
    expect(stepChatWidth(1000, 24, maxW)).toBe(1024);
    expect(stepChatWidth(1000, -24, maxW)).toBe(976);
    expect(stepChatWidth(CHAT_MIN_WIDTH, -24, maxW)).toBe(CHAT_MIN_WIDTH);
    expect(stepChatWidth(maxW, 24, maxW)).toBe("full");
  });
});
