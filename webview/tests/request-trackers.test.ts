// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CancelQueuedTracker,
  ScheduleCreateTracker,
  SteerQueuedTracker,
  TraceTracker,
  UNKNOWN_STEER_ERROR,
} from "../src/state/requestTrackers";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each(["timeout", "disconnect", "malformed result"])(
  "CancelQueuedTracker scopes removal evidence to matching message and workspace on %s",
  (event) => {
    const tracker = new CancelQueuedTracker();
    const track = (ws: string, msg: string) => {
      const [id, done] = [tracker.nextId(), vi.fn()];
      tracker.track(id, ws, msg, done);
      return [id, done] as const;
    };
    const entries = [track("w", "m"), track("w", "m"), track("other", "m"), track("w", "other")];
    tracker.noteMessageRemoved("w", "m");
    expect(entries[0][1]).not.toHaveBeenCalled();
    if (event === "timeout") vi.advanceTimersByTime(10_000);
    else if (event === "disconnect") tracker.failAll();
    else for (const [id] of entries) tracker.resolve(id, "true");
    tracker.failAll();
    const check = (list: typeof entries, removed: boolean) =>
      list.forEach(([, fn]) =>
        expect(fn).toHaveBeenCalledExactlyOnceWith({ kind: "unknown", removed }),
      );
    check(entries.slice(0, 2), true);
    check(entries.slice(2), false);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("SteerQueuedTracker clears only the rejected request, keeps pendingKeys immutable, and times out at 10s", () => {
  const changed = vi.fn<(keys: ReadonlySet<string>) => void>();
  const tracker = new SteerQueuedTracker(changed);
  const [rejected, timedOut] = [vi.fn(), vi.fn()];
  const id = tracker.nextId();
  tracker.track("w", "m", "turn", id, rejected);
  tracker.track("other", "m", "turn", tracker.nextId(), timedOut);
  const snapshot = tracker.pendingKeys();
  tracker.rejectByRequestId("missing");
  tracker.rejectByRequestId(id);
  expect(snapshot).toEqual(new Set(["w/m", "other/m"]));
  expect(tracker.pendingKeys()).toEqual(new Set(["other/m"]));
  expect(rejected).toHaveBeenCalledExactlyOnceWith();
  expect(timedOut).not.toHaveBeenCalled();
  vi.advanceTimersByTime(9_999);
  expect(timedOut).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(timedOut).toHaveBeenCalledExactlyOnceWith(UNKNOWN_STEER_ERROR);
  const sets = changed.mock.calls.map(([s]) => [...s]);
  expect(sets).toEqual([["w/m"], ["w/m", "other/m"], ["other/m"], []]);
  expect(vi.getTimerCount()).toBe(0);
});

it("ScheduleCreateTracker reports a 10s timeout as unknown and ignores later replies", () => {
  const tracker = new ScheduleCreateTracker();
  const timedOut = vi.fn();
  const id = tracker.nextId();
  tracker.track(id, timedOut);
  vi.advanceTimersByTime(9_999);
  expect(timedOut).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  tracker.resolveCreated(id, 60_000);
  expect(timedOut).toHaveBeenCalledExactlyOnceWith({ kind: "unknown" });
  expect(vi.getTimerCount()).toBe(0);
});

it("TraceTracker rejects string requestIds and non-array events, and accepts fresh requests after dispose", () => {
  const tracker = new TraceTracker();
  const receive = vi.fn();
  const row = { kind: "text", content: "detail" };
  const type = "subagent_trace_page";
  const page = (requestId: unknown, events: unknown = [row]) => ({ type, requestId, events });
  const malformed = tracker.nextId();
  tracker.track(malformed, receive);
  expect(tracker.deliver(page(malformed, row))).toBe(false);
  expect(tracker.deliver(page(malformed))).toBe(false);
  const disposed = tracker.nextId();
  tracker.track(disposed, receive);
  tracker.dispose();
  expect(tracker.deliver(page(disposed))).toBe(false);
  expect(receive).not.toHaveBeenCalled();
  const fresh = tracker.nextId();
  tracker.track(fresh, receive);
  expect(tracker.deliver(page(String(fresh)))).toBe(false);
  expect(tracker.deliver(page(fresh))).toBe(true);
  expect(receive).toHaveBeenCalledExactlyOnceWith(page(fresh));
});
