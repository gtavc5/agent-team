import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MessageItem } from "../src/chat/messages";
import { LocalDayProvider } from "../src/chat/localDay";
import { agent, message } from "./helpers/fixtures";

const author = agent("a");
function messages(ts: Date) {
  return render(
    <LocalDayProvider>
      <MessageItem msg={message("m1", { timestamp: ts.getTime() })} agents={[author]} />
      <MessageItem msg={message("m2", { timestamp: ts.getTime() })} agents={[author]} compact />
    </LocalDayProvider>,
  );
}
function visibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { value, configurable: true });
  void act(() => document.dispatchEvent(new Event("visibilitychange")));
}
const clock = { hour: "2-digit", minute: "2-digit" } as const;
const date = { month: "short", day: "numeric", ...clock } as const;
function expectTime(container: HTMLElement, ts: Date, options: Intl.DateTimeFormatOptions) {
  const label = ts.toLocaleString([], options);
  const title = ts.toLocaleString();
  const times = [...container.querySelectorAll(".message-time")];
  expect(times.map((time) => [time.textContent, time.getAttribute("title")])).toEqual([
    [label, title],
    [label, title],
  ]);
}
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document, "visibilityState");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("refreshes normal and compact headers at local midnight on one shared timer", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 15, 23, 59, 50));
  const ts = new Date(2026, 5, 15, 22, 10);
  const add = vi.spyOn(document, "addEventListener");
  const remove = vi.spyOn(document, "removeEventListener");
  const { container, unmount } = messages(ts);
  expect(vi.getTimerCount()).toBe(1);
  expectTime(container, ts, clock);
  void act(() => vi.advanceTimersByTime(11_000));
  expectTime(container, ts, date);
  expect(vi.getTimerCount()).toBe(1);
  const listeners = add.mock.calls.filter(([type]) => type === "visibilitychange");
  expect(listeners).toHaveLength(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  expect(remove).toHaveBeenCalledWith("visibilitychange", listeners[0][1]);
});

it("refreshes a cross-year timestamp on tab return without waiting for the midnight timer", () => {
  vi.useFakeTimers();
  const ts = new Date(2026, 11, 31, 21, 30);
  vi.setSystemTime(ts);
  const { container } = messages(ts);
  vi.setSystemTime(new Date(2027, 0, 1, 9, 15));
  visibility("hidden");
  expectTime(container, ts, clock);
  visibility("visible");
  expectTime(container, ts, { ...date, year: "numeric" });
  expect(vi.getTimerCount()).toBe(1);
});
