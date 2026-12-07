// @vitest-environment node
import { expect, it } from "vitest";
import { message } from "./helpers/fixtures";
import {
  rowAt,
  selectWindowAnchor,
  transcriptGeometry,
  transcriptRange,
  WINDOW_ROWS,
} from "../src/viewport/transcriptWindow";
import { classifyResizeAction, scrollFollowsTail } from "../src/viewport/readingAnchor";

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

it("prioritizes window anchors and classifies scroll and resize reading transitions", () => {
  const index = new Map([
    ["msg-a", 0],
    ["msg-b", 1],
    ["msg-c", 2],
  ]);
  const prepend = { id: "msg-b", offset: -10 };
  const req = { id: "msg-c", offset: -5 };
  const saved = { following: false as const, id: "msg-a", offset: 4 };
  expect(selectWindowAnchor(index, "msg-a", prepend, req, true, saved)).toEqual({
    id: "msg-a",
    offset: 0,
  });
  expect(selectWindowAnchor(index, "missing", prepend, req, true, saved)).toBe(prepend);
  expect(selectWindowAnchor(index, undefined, undefined, req, true, saved)).toBe(req);
  expect(selectWindowAnchor(index, undefined, undefined, req, false, saved)).toBe(saved);
  expect(selectWindowAnchor(index, undefined, undefined, req, false, { following: true })).toBe(
    undefined,
  );

  expect(scrollFollowsTail(true, 90, 100, 10, false, false)).toBe(false);
  expect(scrollFollowsTail(false, 90, 100, 0, true, true)).toBe(false);
  expect(scrollFollowsTail(false, 100, 90, 0, true, false)).toBe(true);
  expect(scrollFollowsTail(true, 105, 100, 160, false, false)).toBe(false);

  expect(classifyResizeAction(false, false, false, 600, 600, 900, 800, 795, 795)).toBe(
    "reattach-bottom",
  );
  expect(classifyResizeAction(false, true, false, 600, 600, 900, 800, 795, 795)).toBe(
    "restore-anchor",
  );
  expect(classifyResizeAction(true, false, false, 600, 560, 400, 440, 400, 400)).toBe("pin-bottom");
  expect(classifyResizeAction(true, false, false, 600, 599, 400, 401, 400, 400)).toBe("none");
  expect(classifyResizeAction(false, false, true, 600, 600, 400, 450, 200, 200)).toBe("none");
});
