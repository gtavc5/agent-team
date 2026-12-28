import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLE_MS, START_SPACING_MS } from "../../src/project/manager";
import { endSessionTurn, failSessionTurn, messageWorker } from "./helpers/project-scenarios";
import { setupWorkerProject } from "./helpers/project-worker";
import { setupProjects, useRecoveryClock } from "./projectHarness";

beforeEach(useRecoveryClock);
afterEach(() => vi.useRealTimers());

const task = { title: "worker", task: "Check the parser" };

it("blocks a pending dialog but accepts a Lead message while the unfinished task shows Your turn", async () => {
  const { worker, lead, call, session, endTurn, frames } = await setupWorkerProject(task);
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
  expect(await call(lead, "project_status")).toContain("pending dialog waiting for the user");
  await expect(send()).rejects.toThrow("waiting for the user");
  s.emit("ui_dialog_resolved", dialog);

  const lastUpdate = () =>
    frames.filter((f) => f.type === "workspace_updated" && f.id === worker.id).at(-1);
  s.emit("event", { kind: "text_delta", content: "Parser checked." });
  endTurn(worker);
  expect(lastUpdate()?.awaitsUser).toBe(true);
  const unread = worker.unseen;
  expect(await call(lead, "project_status")).toContain(" — idle — last reply: Parser checked.");
  const delayed = await send();
  expect(delayed).toContain("starts are spaced out");
  expect(delayed).toMatch(/asynchronously.*\[From session .*after your turn ends/);
  expect(worker.hasQueuedInput).toBe(true);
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
    expect(await message("Check tests too")).toMatch(
      /^Sent to "worker".*\[From session .*after your turn ends/,
    );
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

it("reports only the failed Lead input that did not already finish", async () => {
  const { worker, lead, call, session } = await setupWorkerProject(task);
  await call(worker, "finish_task", { summary: "Parser verified" });
  failSessionTurn(session(worker), "429 model_cooldown");
  expect(worker.pendingTurnFailures()).toEqual([]);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  const reports = () =>
    lead.messages.filter((m) => m.from?.workspaceId === worker.id).map((m) => m.content);
  expect(reports()).toEqual(["Parser verified"]);
  expect(lead.messages.find((m) => m.from?.workspaceId === worker.id)?.reportKind).toBe("final");

  await messageWorker(call, lead, worker)("Check tests too");
  failSessionTurn(session(worker), "429 model_cooldown");
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(reports().slice(1)).toEqual([
    expect.stringContaining('Worker turn failed on your message "Check tests too"'),
  ]);
});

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

it("canonicalizes legacy ACP models in project dispatch, preserves effort precedence, and keeps legacy preset personas", async () => {
  const opus = "antigravity-acp/claude-opus-5-5";
  const opusHigh = "antigravity-acp/claude-opus-5-5-high";
  const flash = "antigravity-acp/gemini-3.8-flash";
  const h = setupProjects();
  h.host.modelOptions = () => [
    { id: opus, backend: "pi", label: "Claude Opus 5.5", effortLevels: ["low", "medium", "high"] },
    {
      id: flash,
      backend: "pi",
      label: "Gemini 3.8 Flash",
      effortLevels: ["low", "medium", "high"],
    },
  ];
  const defaults: { model: string; effort?: string; quota_details_in_context: boolean } = {
    model: opusHigh,
    quota_details_in_context: false,
  };
  h.host.projectDefaults = () => defaults;
  h.host.agentPresets = () => [
    { name: "Perseus", model: opusHigh, avatar: "avatars/Perseus.jpg", color: "#C0C0C0" },
    {
      name: "Careful",
      model: opusHigh,
      effort: "medium",
      avatar: "avatars/Allen.jpg",
      color: "#8AB4F8",
    },
    { name: "Fast", effort: "low", avatar: "avatars/Laffey.jpg", color: "#D8A0D8" },
  ];

  // Lead created from legacy project default stores canonical model and implied high effort.
  const { lead } = h.create("legacy-acp");
  expect(lead.resolveAgent()?.info.model).toBe(opus);
  expect(lead.resolveAgent()?.session.getState().config.effort).toBe("high");

  // project_status displays canonical model/presets without duplicate model+effort text.
  const status = await h.call(lead, "project_status");
  expect(status).toContain(`"Perseus" (${opus}, effort high)`);
  expect(status).toContain(`"Careful" (${opus}, effort medium)`);
  expect(status).not.toContain(opusHigh);

  // 1. Default worker inherits canonical model + implied high and matches legacy preset persona.
  await h.call(lead, "start_session", { cwd: h.root, title: "default", task: "t1" });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({
    name: "Perseus",
    model: opus,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");

  // 2. Explicit per-call effort wins over legacy -high suffix.
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "explicit-effort",
    task: "t2",
    model: opusHigh,
    effort: "low",
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info.model).toBe(opus);
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("low");

  // 3. Named preset effort wins over project default and legacy suffix.
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "preset-effort",
    task: "t3",
    preset: "Careful",
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({ name: "Careful", model: opus });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("medium");

  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "preset-over-default",
    task: "t4",
    preset: "Fast",
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({ name: "Fast", model: opus });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("low");

  // 4. Explicit project default effort wins over legacy projects.model suffix.
  defaults.effort = "low";
  await h.call(lead, "start_session", { cwd: h.root, title: "project-effort", task: "t5" });
  expect(h.workers().at(-1)?.resolveAgent()?.info.model).toBe(opus);
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("low");

  // 5. Explicit legacy -high model request still supplies high when no per-call/preset effort is set.
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "legacy-explicit",
    task: "t6",
    model: opusHigh,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.info).toMatchObject({ name: "Perseus", model: opus });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");

  // 6. Explicit canonical IDs retain the matching configured/preset implied effort.
  delete defaults.effort;
  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "canonical-project-default",
    task: "t7",
    model: opus,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");

  await h.call(lead, "start_session", {
    cwd: h.root,
    title: "canonical-preset-default",
    task: "t8",
    preset: "Perseus",
    model: opus,
  });
  expect(h.workers().at(-1)?.resolveAgent()?.session.getState().config.effort).toBe("high");
});
