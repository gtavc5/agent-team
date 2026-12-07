// @vitest-environment node
import { it, expect } from "vitest";
import { isImeKeyEvent } from "../src/ui/ime";

it.each([
  ["ordinary Enter", "Enter", 1000, false, false, 0, false],
  ["native composition", "Enter", 1000, true, false, 0, true],
  ["tracked composition", "a", 1000, false, true, 0, true],
  ["Safari confirm after compositionend", "Enter", 1002, false, false, 1000, true],
  ["deliberate Enter after compositionend", "Enter", 2000, false, false, 1000, false],
  ["another key after compositionend", "a", 1002, false, false, 1000, false],
] as const)("guards %s", (_name, key, timeStamp, isComposing, composing, endedAt, blocked) => {
  expect(isImeKeyEvent({ key, timeStamp, nativeEvent: { isComposing } }, composing, endedAt)).toBe(
    blocked,
  );
});
