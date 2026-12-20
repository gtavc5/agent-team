import { expect, it } from "vitest";
import { parseDiff } from "../src/panels/ChangesView";

it("reads a diff's line numbers on both sides", () => {
  expect(parseDiff("@@ -1 +1,2 @@\n-a\n+b\n+c\n")).toEqual([
    { kind: "hunk", text: "@@ -1 +1,2 @@" },
    { kind: "del", old: 1, text: "a" },
    { kind: "add", new: 1, text: "b" },
    { kind: "add", new: 2, text: "c" },
  ]);
});
