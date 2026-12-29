import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ScheduledMessage } from "../../../shared/schedule";
import { yaatLayout } from "../../src/storage/layout";
import { ScheduleStore, type NewScheduledMessage } from "../../src/workspace/schedule-store";

let root: string, now: number, store: ScheduleStore;
const wake = vi.fn();
const open = (beforeRename?: () => void) => {
  store?.close();
  store = new ScheduleStore(root, { now: () => now, onWake: wake, heartbeatMs: 10, beforeRename });
};
const create = (runAt: number, input?: Partial<NewScheduledMessage>) =>
  store.create({
    workspaceId: "ws",
    text: "follow up",
    createdBy: "user",
    trigger: { kind: "once", runAt },
    ...input,
  });
const disk = (): ScheduledMessage[] =>
  (
    JSON.parse(readFileSync(yaatLayout(root).schedulesFile, "utf8")) as {
      entries: ScheduledMessage[];
    }
  ).entries;

beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), "yaat-schedule-"));
  now = 100;
  wake.mockClear();
  open();
});
afterEach(() => {
  store.close();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

test("claims by current route and wall time without waiting for the timer", () => {
  const pinned = create(103, { agentId: "pin" });
  const first = create(104),
    second = create(105);
  wake.mockClear();
  expect(store.claim("ws", "new", "new")).toBeUndefined();
  now = 105;
  expect(store.claim("other", "new", "new")).toBeUndefined();
  expect(store.claim("ws", "old", "new")).toBeUndefined();
  expect(wake).not.toHaveBeenCalled();
  expect(store.claim("ws", "new", "new")).toMatchObject({
    id: first.id,
    messageId: first.triggerId,
    status: "dispatching",
  });
  expect(disk().find((row) => row.id === first.id)?.status).toBe("dispatching");
  expect(store.claim("ws", "new", "new")?.id).toBe(second.id);
  expect(store.claim("ws", "pin", "new")?.id).toBe(pinned.id);
  expect(store.claim("ws", "pin", "new")).toBeUndefined();
  expect(store.markCancelled("ws", pinned.triggerId)?.status).toBe("cancelled");
  expect(store.markOutcomeUnknown("ws", second.triggerId)?.status).toBe("outcome_unknown");
  expect(store.list("ws")).toEqual([]);
});

test.each(["timer", "turn completion"])(
  "a freeze prevents replay even when %s runs first",
  (first) => {
    create(104);
    create(1000);
    create(3000);
    wake.mockClear();
    now = 104;
    vi.advanceTimersByTime(4);
    expect(disk().map((row) => row.status)).toEqual(["due_waiting", "scheduled", "scheduled"]);
    now = 2000;
    if (first === "timer") vi.advanceTimersByTime(10);
    expect(store.claim("ws", "agent", "agent")).toBeUndefined();
    expect(disk().map((row) => row.status)).toEqual(["missed", "missed", "scheduled"]);
    expect(wake.mock.calls).toEqual([["ws"], ["ws"]]);
  },
);

test("restart misses elapsed deadlines and never repeats uncertain dispatch, but future entries still fire", () => {
  const claimed = create(101);
  const waiting = create(102);
  const elapsed = create(103);
  const future = create(105);
  now = 101;
  store.claim("ws", "agent", "agent");
  now = 102;
  vi.advanceTimersByTime(1);
  now = 103;
  open();
  expect(store.list("ws").map(({ id, status }) => [id, status])).toEqual([
    [waiting.id, "missed"],
    [elapsed.id, "missed"],
    [future.id, "scheduled"],
  ]);
  expect(disk()[0]).toMatchObject({ status: "outcome_unknown", messageId: claimed.triggerId });
  expect(store.claim("ws", "agent", "agent")).toBeUndefined();
  expect(store.markDispatched("ws", claimed.triggerId)).toMatchObject({ dispatchedAt: 103 });
  expect(store.complete("ws", claimed.triggerId)).toMatchObject({ turnCompletedAt: 103 });
  expect(store.complete("ws", claimed.triggerId)).toBeUndefined();
  now = 105;
  vi.advanceTimersByTime(2);
  expect(store.list("ws").at(-1)?.status).toBe("due_waiting");
  expect(store.claim("ws", "agent", "agent")?.id).toBe(future.id);
});

test("actions are workspace scoped; agent invalidation only affects explicitly pinned items", () => {
  const pinned = create(101, { agentId: "pin" });
  const dismissed = create(102);
  const send = create(103);
  const cancelled = create(104);
  expect(store.sendNow("ws", send.id)).toBeUndefined();
  expect(store.cancel("other", cancelled.id)).toBeUndefined();
  expect(store.cancel("ws", cancelled.id)?.status).toBe("cancelled");
  now = 103;
  open();
  store.invalidate("ws", "pin");
  expect(store.list("ws").map(({ id }) => id)).toEqual([dismissed.id, send.id]);
  expect(disk().find((row) => row.id === pinned.id)?.status).toBe("cancelled");
  expect(store.dismiss("other", dismissed.id)).toBe(false);
  expect(store.dismiss("ws", dismissed.id)).toBe(true);
  expect(store.sendNow("ws", send.id)?.status).toBe("due_waiting");
  expect(store.claim("ws", "agent", "agent")?.id).toBe(send.id);
  create(110);
  store.invalidate("ws");
  expect(store.list("ws")).toEqual([]);
  open();
  expect(store.claim("ws", "pin", "pin")).toBeUndefined();
  expect(disk().find((row) => row.id === send.id)?.status).toBe("outcome_unknown");
});

test("a failed atomic claim leaves disk, memory and notifications unchanged", () => {
  let fail = false;
  open(() => {
    if (fail) throw new Error("rename fence");
  });
  const entry = create(101);
  const before = disk();
  const layout = yaatLayout(root);
  if (process.platform !== "win32") {
    expect(statSync(layout.stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(layout.schedulesFile).mode & 0o777).toBe(0o600);
  }
  now = 101;
  fail = true;
  wake.mockClear();
  expect(() => store.claim("ws", "agent", "agent")).toThrow("rename fence");
  expect(disk()).toEqual(before);
  expect(store.list("ws")).toEqual([entry]);
  expect(wake).not.toHaveBeenCalled();
  fail = false;
  expect(store.claim("ws", "agent", "agent")?.messageId).toBe(entry.triggerId);
});

test("rejects invalid deadlines and blank text without creating a schedule", () => {
  for (const runAt of [100, 99, NaN, 101.5, 8.64e15 + 1])
    expect(() => create(runAt)).toThrow("future timestamp");
  expect(() => create(101, { text: "  " })).toThrow("text is required");
  expect(store.list("ws")).toEqual([]);
  expect(wake).not.toHaveBeenCalled();
});

test("derives triggerId from id on create and preserves legacy stored triggerId values", () => {
  const created = create(150);
  expect(created.triggerId).toBe(`schedule-${created.id}`);

  const layout = yaatLayout(root);
  mkdirSync(layout.stateDir, { recursive: true });
  const legacy: ScheduledMessage = {
    id: "legacy-id",
    triggerId: "schedule-independent-uuid",
    workspaceId: "ws",
    text: "legacy wake",
    trigger: { kind: "once", runAt: 120 },
    createdBy: "user",
    createdAt: 100,
    status: "scheduled",
  };
  writeFileSync(layout.schedulesFile, JSON.stringify({ version: 1, entries: [legacy] }));
  open();
  now = 120;
  expect(store.claim("ws", "agent", "agent")).toMatchObject({
    id: "legacy-id",
    triggerId: "schedule-independent-uuid",
    messageId: "schedule-independent-uuid",
    status: "dispatching",
  });
  expect(store.markDispatched("ws", "schedule-independent-uuid")?.status).toBe("dispatched");
  expect(store.complete("ws", "schedule-independent-uuid")?.turnCompletedAt).toBe(120);
});
