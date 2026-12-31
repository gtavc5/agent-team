import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchScrollLag } from "../src/viewport/perfDegrade";

const scroller = document.createElement("div");
let watcher: ReturnType<typeof watchScrollLag>;
let now: number;
let changes: boolean[];
let focused: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  now = 0;
  changes = [];
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("PressureObserver", undefined);
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  document.body.dataset.wallpaper = "";
});

afterEach(() => {
  watcher.disconnect();
  delete document.body.dataset.wallpaper;
  delete document.body.dataset.peek;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function start() {
  watcher = watchScrollLag(scroller, (value) => changes.push(value));
}

function scroll(count: number, gap = 125) {
  for (let i = 0; i < count; i++) {
    scroller.dispatchEvent(new Event("scroll"));
    now += gap;
    vi.advanceTimersToNextFrame();
  }
}

it("requires sustained lag in a sliding window, then respects Restore across tab switches", () => {
  start();
  scroll(1);
  scroll(100, 16);
  scroll(3);
  expect(changes).toEqual([]);
  scroll(1);
  expect(changes).toEqual([true]);
  watcher.restore();
  document.dispatchEvent(new Event("visibilitychange"));
  now += 55_000;
  scroll(6);
  expect(changes).toEqual([true, false]);
  now += 5000;
  scroll(4);
  expect(changes).toEqual([true, false, true]);
});

it("discards hidden, resume, sleep and wallpaper preview samples", () => {
  const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  start();
  scroll(3);
  state.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  now += 3000;
  scroll(6);
  state.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  scroll(6);
  now += 2000;
  scroll(3);
  vi.setSystemTime(Date.now() + 30_000);
  scroll(6);
  now += 2000;
  document.body.dataset.peek = "held";
  scroll(6);
  delete document.body.dataset.peek;
  scroll(3);
  expect(changes).toEqual([]);
  scroll(1);
  expect(changes).toEqual([true]);
});

it.each(["serious", "critical"])("uses %s CPU pressure only with repeated slow frames", (state) => {
  let report: (records: { state: string }[]) => void;
  vi.stubGlobal(
    "PressureObserver",
    class {
      constructor(callback: typeof report) {
        report = callback;
      }
      observe(source: string) {
        expect(source).toBe("cpu");
        return Promise.resolve();
      }
      disconnect() {}
    },
  );
  start();
  scroll(5, 85);
  report!([{ state }]);
  scroll(50, 16);
  scroll(3, 85);
  expect(changes).toEqual([]);
  scroll(1, 85);
  expect(changes).toEqual([true]);
});

it("allows the first scroll after sleep even when there was no pending frame", () => {
  start();
  vi.setSystemTime(Date.now() + 30_000);
  scroll(5);
  expect(changes).toEqual([]);
});

it("detects sustained script-free render delay without double-counting slow paints", () => {
  type Entry = { startTime: number; renderStart: number; scripts: unknown[] };
  type Notify = (list: { getEntries: () => Entry[] }) => void;
  let notify: Notify;
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      static supportedEntryTypes = ["long-animation-frame"];
      constructor(callback: Notify) {
        notify = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  start();
  for (let i = 0; i < 5; i++) {
    // Just the first two delays also produce a slow rAF callback.
    const startTime = now;
    if (i < 2) scroll(1);
    else scroll(8, 16);
    notify!({
      getEntries: () => [{ startTime, renderStart: startTime + 119, scripts: i === 0 ? [{}] : [] }],
    });
    if (i < 4) expect(changes).toEqual([]);
  }
  expect(changes).toEqual([true]);
});

it("ignores streaming tail scrolls in an unfocused but visible window", () => {
  start();
  scroll(3);
  focused = false;
  window.dispatchEvent(new Event("blur"));
  scroll(5);
  focused = true;
  window.dispatchEvent(new Event("focus"));
  scroll(5);
  expect(changes).toEqual([]);
  now += 2000;
  scroll(4);
  expect(changes).toEqual([true]);
});
