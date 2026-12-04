// @vitest-environment node
import { expect, it } from "vitest";
import { message } from "./helpers/fixtures";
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
  for (const [offset, start, end] of [
    [500, 35, 51],
    [undefined, 35, 51],
    [-40, 35, 51],
    [-1990, 50, 50 + WINDOW_ROWS],
    [-2020, 50, 50 + WINDOW_ROWS],
    [-4000, 50, 50 + WINDOW_ROWS],
  ] as const)
    expect(transcriptRange(offsets, 500, 50, offset), `offset ${offset}`).toEqual({ start, end });
  const denseOffsets = Array.from({ length: 101 }, (_, i) => i * 20);
  expect(transcriptRange(denseOffsets, 700, 50)).toEqual({ start: 86 - WINDOW_ROWS, end: 86 });
});

it("uses measured height only for the same row revision at the same width", () => {
  const row = message("m", { content: "x".repeat(100) });
  const measured = new WeakMap([[row, { width: 800, height: 177 }]]);
  const offsets = (revision: typeof row, width: number) =>
    transcriptGeometry([revision], width, measured).offsets;
  expect(offsets(row, 800)).toEqual([0, 177]);
  expect(offsets(row, 390)).toEqual([0, 96]);
  expect(offsets({ ...row, content: "new revision" }, 800)).toEqual([0, 60]);
});
