import { expect, it, vi } from "vitest";
import { readViewportFacts } from "../src/ui/viewportFacts";
import { fitComposer } from "../src/viewport/fitComposer";
import {
  fullHeight,
  isStandaloneIosViewport,
  keyboardOpen,
  readSafeTop,
  viewportVars,
} from "../src/viewport/viewport";

const browser = {
  vvHeight: 844,
  vvOffsetTop: 0,
  vvScale: 1,
  innerHeight: 844,
  screenHeight: 844,
  safeTop: 0,
  standalone: false,
};
// iPhone 16 Pro home-screen snapshot, 62px short of the screen.
const shrunk = {
  ...browser,
  vvHeight: 812,
  innerHeight: 812,
  screenHeight: 874,
  safeTop: 62,
  standalone: true,
};

const typing = { ...shrunk, vvHeight: 420, vvOffsetTop: 12 };

it.each([
  ["browser", browser, null, null, null, false],
  ["toolbar", { ...browser, vvHeight: 810 }, null, null, null, false],
  ["keyboard", { ...browser, vvHeight: 500, vvOffsetTop: 20 }, null, "500px", "20px", true],
  ["zoom", { ...browser, vvHeight: 500, vvOffsetTop: 20, vvScale: 1.02 }, null, null, null, false],
  ["standalone zoom", { ...typing, vvScale: 1.02 }, 874, "874px", null, false],
  ["scale tolerance", { ...typing, vvScale: 1.01 }, 874, "420px", "12px", true],
  ["short standalone", shrunk, 874, "874px", null, false],
  ["standalone keyboard", typing, 874, "420px", "12px", true],
  ["recovered", { ...shrunk, innerHeight: 874 }, null, null, null, false],
  ["tab", { ...shrunk, standalone: false }, null, null, null, false],
  ["no inset", { ...shrunk, safeTop: 0 }, null, null, null, false],
  ["landscape", { ...shrunk, innerHeight: 402 }, null, null, null, false],
] as const)("sizes the app for %s", (_, metrics, full, height, offset, keyboard) => {
  expect(fullHeight(metrics)).toBe(full);
  expect(keyboardOpen(metrics)).toBe(keyboard);
  expect(viewportVars(metrics)).toEqual({ height, offset });
});

it.each([
  [browser, false],
  [{ ...shrunk, standalone: false }, false],
  [{ ...shrunk, safeTop: 0 }, false],
  [shrunk, true],
  [{ ...shrunk, innerHeight: shrunk.screenHeight }, true],
] as const)(
  "requires standalone display and a positive top inset for recovery (%j)",
  (f, eligible) => {
    expect(isStandaloneIosViewport(f)).toBe(eligible);
  },
);

it.each([
  ["4097 characters", "x".repeat(4097), "short draft"],
  ["six newlines", "line\n".repeat(6), ""],
])("fitComposer clamps %s without layout and shrinks after editing", (_, value, shortened) => {
  const input = document.createElement("textarea");
  input.value = value;
  using height = vi.spyOn(input.style, "height", "set");
  using measure = vi.spyOn(input, "scrollHeight", "get").mockImplementation(() => {
    expect(input.style.height).toBe("36px");
    return 36;
  });
  fitComposer(input);
  expect(height).toHaveBeenCalledExactlyOnceWith("120px");
  expect(input.style.height).toBe("120px");
  expect(measure).not.toHaveBeenCalled();
  input.value = shortened;
  fitComposer(input);
  expect(measure).toHaveBeenCalledOnce();
  expect(input.style.height).toBe("36px");
});

it("reads window facts and unsupported safe areas without leaking either probe", () => {
  expect(readSafeTop()).toBe(0);
  expect(document.body.childElementCount).toBe(0);
  const facts = readViewportFacts();
  expect(document.body.childElementCount).toBe(0);
  expect(facts.inner).toBe(window.innerHeight);
  expect(typeof facts.standalone).toBe("boolean");
});
