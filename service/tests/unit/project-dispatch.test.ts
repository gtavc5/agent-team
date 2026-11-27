import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import { setupWorkerProject } from "./helpers/project-worker";
import { useRecoveryClock } from "./projectHarness";

beforeEach(useRecoveryClock);
afterEach(() => vi.useRealTimers());

const task = { title: "worker", task: "Check the parser" };

it("blocks a pending dialog but accepts a Lead message while the unfinished task shows Your turn", async () => {
  const { worker, lead, call, session, endTurn, manager, host, frames } =
    await setupWorkerProject(task);
  const s = session(worker);
  const send = () =>
    call(lead, "message_session", { session_id: worker.id, message: "Check tests too" });
  const dialog = {
    workspaceId: worker.id,
    agentId: worker.resolveAgent()!.info.id,
    processGeneration: 1,
    requestId: "confirm-1",
  };
  s.emit("ui_dialog_request", dialog);
  expect(manager.awaitsUser(worker)).toBe(true);
  expect(await call(lead, "project_status")).toContain("not lead-dispatchable (waiting for user)");
  await expect(send()).rejects.toThrow("waiting for the user");
  s.emit("ui_dialog_resolved", dialog);

  const waiting = (host.onWorkerWaiting = vi.fn());
  const lastUpdate = () =>
    frames.filter((f) => f.type === "workspace_updated" && f.id === worker.id).at(-1);
  s.emit("event", { kind: "text_delta", content: "Parser checked." });
  endTurn(worker);
  expect(lastUpdate()?.awaitsUser).toBe(true);
  expect(waiting).toHaveBeenCalledExactlyOnceWith(worker);
  const unread = worker.unseen;
  expect(worker.hasPendingDialogs).toBe(false);
  expect(manager.awaitsUser(worker)).toBe(true);
  expect(await call(lead, "project_status")).toContain("idle; lead-dispatchable");
  await expect(send()).resolves.toContain("starts are spaced out");
  expect(worker.hasQueuedInput).toBe(true);
  expect(manager.awaitsUser(worker)).toBe(false);
  expect(lastUpdate()).toEqual({ type: "workspace_updated", id: worker.id });
  expect(worker.getState().attention).toMatchObject({ unread, awaitsUser: false });
  await vi.advanceTimersByTimeAsync(START_SPACING_MS);
  expect(s.sent).toEqual([
    "[From the project lead]\n\nCheck the parser",
    "[From the project lead]\n\nCheck tests too",
  ]);
  s.emit("event", { kind: "text_delta", content: "Tests passed." });
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(
    lead.messages.filter((m) => m.from?.workspaceId === worker.id).map((m) => m.content),
  ).toEqual([
    'No report on your message "Check tests too" (its turn ended).\n\nIts last reply:\n\nTests passed.',
  ]);
  expect(manager.awaitsUser(worker)).toBe(false);
  expect(waiting).toHaveBeenCalledTimes(1);
});

it.each([
  ["taken_over", "user took over", "taken over by the user"],
  ["user_stopped", "stopped by user", "stopped by the user"],
  ["unreported", "user's own", "the user's own session"],
])("reports and enforces the %s ownership blocker", async (state, status, error) => {
  const { worker, lead, call, manager, endTurn } = await setupWorkerProject(task);
  if (state === "taken_over") {
    endTurn(worker);
    await worker.sendMessage("Work with me here");
  } else if (state === "user_stopped") worker.abortAll();
  else manager.setReporting(worker.id, false);

  expect(await call(lead, "project_status")).toContain(`not lead-dispatchable (${status})`);
  await expect(
    call(lead, "message_session", { session_id: worker.id, message: "Check tests too" }),
  ).rejects.toThrow(error);
});
