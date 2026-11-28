import { expect, it } from "vitest";
import {
  formatSize,
  formatDuration,
  formatRunTime,
  formatRelative,
  formatTokens,
  shortModel,
} from "../src/format";

it("formats past activity while clamping future clock skew", () => {
  const now = 1_800_000_000_000;
  expect(formatRelative(now + 60_000, now)).toBe("just now");
  expect(formatRelative(now - 300_000, now)).toBe("5m ago");
  expect(formatRelative(now - 70 * 86_400_000, now)).toBe("2mo ago");
});

it.each([
  ["claude-fable-5-1[1m]", "fable 5.1 [1m]"],
  ["claude-haiku-4-5-20251001", "haiku 4.5"],
  ["gpt-5.6-sol", "gpt 5.6 sol"],
  ["deepseek-v4-pro", "deepseek v4 pro"],
  ["cursor/composer-2.5", "composer 2.5"],
  ["agy/gemini-4-carbon", "gemini 4 carbon"],
])("shortens %s to %s", (id, label) => {
  expect(shortModel(id)).toBe(label);
});

it("abbreviates token counts and file sizes at their unit boundaries", () => {
  expect([999, 1_000, 1_000_000, 1_200_000].map(formatTokens)).toEqual(["999", "1k", "1M", "1.2M"]);
  expect([812, 2048, 3.4 * 1024 * 1024].map(formatSize)).toEqual(["812 B", "2.0 KB", "3.4 MB"]);
});

it("selects duration units after rounding and uses milliseconds for quick runs", () => {
  expect([4_200, 59_960, 3_900_000].map(formatDuration)).toEqual(["4.2s", "1m 0s", "1h 5m"]);
  expect([0, 999, 1000, 3_600_000].map(formatRunTime)).toEqual(["0ms", "999ms", "1s", "1h 0m"]);
});
