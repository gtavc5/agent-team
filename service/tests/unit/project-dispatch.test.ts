import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import { endSessionTurn, failSessionTurn, messageWorker } from "./helpers/project-scenarios";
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
    call(lead, "manage_session", {
      action: "message",
      session_id: worker.id,
      message: "Check tests too",
    });
  const dialog = {
    workspaceId: worker.id,
    agentId: worker.resolveAgent()!.info.id,
    processGeneration: 1,
    requestId: "confirm-1",
  };
  s.emit("ui_dialog_request", dialog);
  expect(manager.awaitsUser(worker)).toBe(true);
  expect(await call(lead, "project_status")).toContain("pending dialog waiting for the user");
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
  expect(await call(lead, "project_status")).toContain(" — idle — last reply: Parser checked.");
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

it.each(["direct message", "backend slash command", "Stop"])(
  "suppresses old panel notices after user %s, but accepts Lead operations and resumes notices",
  async (action) => {
    const { worker, lead, call, endTurn, session, restart, manager } =
      await setupWorkerProject(task);
    const backend = session(worker);
    if (action !== "Stop") {
      failSessionTurn(backend, "Connection lost");
      expect(worker.pendingTurnFailures()).toHaveLength(1);
      const input =
        action === "direct message" ? "Review the first pass with me." : "/backend-prompt";
      await worker.sendMessage(input);
      expect(backend.sent.at(-1)).toBe(input);
      endTurn(worker);
    } else {
      backend.emit("event", { kind: "text_delta", content: "First pass in progress." });
      vi.spyOn(backend, "abort").mockImplementationOnce(() =>
        endSessionTurn(backend, { interrupted: true }),
      );
      worker.abortAll();
    }

    const restored = restart(worker);
    manager.recheckWorkers();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    const notices = () =>
      lead.messages.filter((m) => m.from?.role === "panel").map((m) => m.content);
    expect(notices()).toEqual([]);
    expect(restored.lastDelivered()[0]).toMatchObject(
      action === "Stop" ? { stopped: "user", answered: true } : { since: true, answered: true },
    );
    expect(restored.pendingTurnFailures()).toEqual([]);

    const args = { session_id: worker.id };
    expect(await call(lead, "stop_session", args)).toBe('Stopped "worker".');
    expect(await call(lead, "manage_session", { ...args, action: "archive" })).toBe(
      'Archived "worker".',
    );
    expect(restored.isArchived).toBe(true);

    const message = messageWorker(call, lead, restored);
    expect(await message("Check tests too")).toBe('Sent to "worker".');
    expect(restored.isArchived).toBe(false);
    expect(session(restored).sent.at(-1)).toBe("[From the project lead]\n\nCheck tests too");
    expect(restored.lastDelivered()[0]).toMatchObject({ since: false, stopped: undefined });
    session(restored).emit("event", { kind: "text_delta", content: "Tests passed." });
    endTurn(restored);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(notices()).toEqual([
      expect.stringContaining('No report on your message "Check tests too"'),
    ]);

    await message("Run the integration tests");
    failSessionTurn(session(restored), "Provider unavailable");
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(notices().slice(1)).toEqual([
      expect.stringContaining('Worker turn failed on your message "Run the integration tests"'),
    ]);
  },
);

it("runs a Lead follow-up queued behind a reporting worker's user turn", async () => {
  const { worker, lead, call, session, endTurn } = await setupWorkerProject(task);
  await worker.sendMessage("Review this with me.");
  const message = messageWorker(call, lead, worker);
  expect(await message("Apply the review findings")).toContain("queued");
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(0);
  expect(session(worker).sent.at(-1)).toBe("Review this with me.");
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(0);
  expect(session(worker).sent.at(-1)).toBe("[From the project lead]\n\nApply the review findings");
  expect(worker.lastDelivered()[0].since).toBe(false);
  session(worker).emit("event", { kind: "text_delta", content: "Applied the findings." });
  endTurn(worker);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(lead.messages.filter((m) => m.from?.role === "panel").map((m) => m.content)).toEqual([
    'No report on your message "Apply the review findings" (its turn ended).\n\nIts last reply:\n\nApplied the findings.',
  ]);
});

it.each(["user-created", "reporting switched off"])(
  "marks and protects an unreported worker (%s)",
  async (state) => {
    const { worker, lead, call, manager, host, project, endTurn } = await setupWorkerProject(task);
    endTurn(worker);
    const own =
      state === "user-created"
        ? host.createWorkspace("mine", worker.cwd, {
            projectId: project.id,
            role: "worker",
            unreported: true,
          })
        : worker;
    if (own === worker) manager.setReporting(worker.id, false);
    else host.addAgent(own, "A", "gpt-6-astra", "a", "c");

    expect(await call(lead, "project_status")).toContain(
      `- ${own.id} "${own.name}" (the user's own: does not report to you)`,
    );
    for (const [tool, args] of [
      ["manage_session", { action: "message", message: "Check tests too" }],
      ["stop_session", {}],
      ["manage_session", { action: "archive" }],
    ] as const) {
      await expect(call(lead, tool, { session_id: own.id, ...args })).rejects.toThrow(
        "the user's own session",
      );
    }
    expect(own.isArchived).toBe(false);
  },
);

it("reports waiting on background tasks in project_status while a worker's subagent runs", async () => {
  const { worker, lead, call, session, endTurn } = await setupWorkerProject(task);
  const s = session(worker);
  s.emit("event", { kind: "text_delta", content: "Waiting on independent review." });
  endTurn(worker);
  s.emit("runState", "waiting");

  const status = await call(lead, "project_status");
  expect(status).toContain(
    `- ${worker.id} "${worker.name}" in ${worker.cwd} — waiting on background tasks — last reply: Waiting on independent review.`,
  );
  expect(await call(lead, "read_session", { session_id: worker.id })).toContain(
    `— waiting on background tasks ·`,
  );

  s.emit("runState", "idle");
  expect(await call(lead, "project_status")).toContain(
    `- ${worker.id} "${worker.name}" in ${worker.cwd} — idle — last reply: Waiting on independent review.`,
  );
});
