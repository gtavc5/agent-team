// @vitest-environment node
import { expect, it } from "vitest";
import type { Message } from "../src/state/useServer";
import {
  rowAt,
  transcriptGeometry,
  transcriptRange,
  WINDOW_ROWS,
} from "../src/viewport/transcriptWindow";

it("chooses the next row at its exact boundary and clamps outside the transcript", () => {
  const offsets = [0, 40, 110, 160];
  expect([-1, 0, 39.9, 40, 109.9, 110, 160, 1_000].map((y) => rowAt(offsets, y))).toEqual([
    0, 0, 0, 1, 1, 2, 2, 2,
  ]);
  expect(rowAt([0], 100)).toBe(0);
});

it("changes both ends of the range with the viewport's position inside a tall anchor", () => {
  const offsets = Array.from({ length: 101 }, (_, i) => i * 20 + (i > 50 ? 2000 : 0));
  expect(transcriptRange(offsets, 500, 50, -40)).toEqual({ start: 35, end: 51 });
  expect(transcriptRange(offsets, 500, 50, -1990)).toEqual({ start: 50, end: 50 + WINDOW_ROWS });
  expect(transcriptRange(offsets, 500, 50, -4000)).toEqual(
    transcriptRange(offsets, 500, 50, -2020),
  );
  expect(transcriptRange(offsets, 500, 50, 500)).toEqual(transcriptRange(offsets, 500, 50));
  const denseOffsets = Array.from({ length: 101 }, (_, i) => i * 20);
  expect(transcriptRange(denseOffsets, 700, 50)).toEqual({ start: 86 - WINDOW_ROWS, end: 86 });
});

it("uses measured height only for the same row revision at the same width", () => {
  const row: Message = {
    id: "m",
    kind: "agent",
    agentId: "a",
    content: "x".repeat(100),
    timestamp: 0,
    status: "done",
  };
  const measured = new WeakMap([[row, { width: 800, height: 177 }]]);
  const offsets = (message: Message, width: number) =>
    transcriptGeometry([message], width, measured).offsets;
  expect(offsets(row, 800)).toEqual([0, 177]);
  expect(offsets(row, 390)).toEqual([0, 96]);
  expect(offsets({ ...row, content: "new revision" }, 800)).toEqual([0, 60]);
});
