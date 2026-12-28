import { expect, it } from "vitest";
import { isTranscriptTailAhead, visibleAsideReplies } from "../src/viewport/jumpLatest";
import { fullHeight, keyboardOpen, viewportVars } from "../src/viewport/viewport";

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

it("measures the tail after a trailing Aside without losing its visible reply", () => {
  const host = document.createElement("div");
  host.setAttribute("data-transcript-scroller", "");
  const message = document.createElement("div");
  message.id = "msg-latest";
  const reply = document.createElement("div");
  reply.dataset.asideReply = "advisor-reply";
  const tail = document.createElement("div");
  host.append(message, reply, tail);
  document.body.append(host);
  host.getBoundingClientRect = () => new DOMRect(0, 0, 800, 400);
  message.getBoundingClientRect = () => new DOMRect(0, 0, 800, 100);
  reply.getBoundingClientRect = () => new DOMRect(0, 100, 800, 500);
  tail.getBoundingClientRect = () => new DOMRect(0, 600, 800, 0);
  try {
    expect(isTranscriptTailAhead(host, tail, "latest")).toBe(true);
    expect(visibleAsideReplies()).toEqual(new Set(["advisor-reply"]));
  } finally {
    host.remove();
  }
});
