import { cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../src/styles.css";
import type { TelemetryBatch } from "../../../shared/telemetry";
import { initFrame } from "../fakeSocket";
import { button, cleanupSocketApp, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { agent, project, workspace } from "../helpers/fixtures";

afterEach(cleanupSocketApp);

it("keeps turn Stop separate from ending background work in Agents", async () => {
  await themedViewport(390, 844, "light");
  const worker = workspace("Parser", {
    agents: [
      agent("one", { name: "Reviewer", state: "working", busy: true }),
      agent("two", {
        name: "Builder",
        backend: "pi",
        state: "waiting",
        backgroundTasks: [
          {
            id: "build",
            type: "local_agent",
            description: "Compile",
            since: Date.now(),
            cancellable: true,
          },
        ],
      }),
      agent("three", {
        name: "Watcher",
        backend: "codex",
        state: "waiting",
        backgroundTasks: [
          {
            id: "watch",
            type: "local_bash",
            description: "Watch files",
            since: Date.now(),
            cancellable: false,
          },
        ],
      }),
    ],
  });
  const { sock } = mountSocketApp(worker.id, initFrame([worker]));
  await button("Agents and sessions").click();
  const panel = page.getByRole("dialog", { name: "Agents" });
  const actions = () => sock.frames("interrupt", "abort", "cancel_subagent");
  await button("Stop Reviewer", panel).click();
  expect(actions()).toEqual([{ type: "interrupt", workspaceId: worker.id, agentId: "one" }]);
  await button("Background task actions", panel).click();
  const end = button("End turns and background tasks", panel);
  await expect.element(end).toBeVisible();
  expect(actions()).toHaveLength(1);
  await end.click();
  expect(actions().slice(1)).toEqual([
    { type: "cancel_subagent", workspaceId: worker.id, agentId: "two", taskId: "build" },
    { type: "abort", workspaceId: worker.id, agentId: "three" },
    { type: "interrupt", workspaceId: worker.id, agentId: "one" },
  ]);
});

it("shows reporting status and consequences before changing a worker’s participation", async () => {
  await themedViewport(390, 844, "light");
  const worker = workspace("Parser", {
    projectLink: { projectId: "p", role: "worker", unreported: true },
    agents: [agent("w")],
  });
  const { sock } = mountSocketApp(worker.id, initFrame([worker], { projects: [project("p")] }));
  await button("Not reporting").click();
  const menu = page.getByRole("group", { name: "Not reporting" });
  await expect.element(menu.getByText("Enables board and issue edits")).toBeVisible();
  expect(sock.frames("set_reporting")).toEqual([]);
  await menu.getByRole("button", { name: /^Report to lead/ }).click();
  expect(sock.frames("set_reporting")).toEqual([
    { type: "set_reporting", workspaceId: worker.id, reports: true },
  ]);
});

it("keeps Lead review out of Needs you and shows independent review requests across reconnect", async () => {
  await themedViewport(1280, 800, "light");
  const lead = workspace("lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: [agent("l")],
  });
  const worker = workspace("Parser", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("w")],
  });
  const pending = { ...worker, pendingLeadReview: true };
  const both = { ...pending, needsReview: true, awaitsUser: true };
  const boot = (w: typeof worker) =>
    mountSocketApp(lead.id, initFrame([lead, w], { projects: [project("p")] }));
  const { sock } = boot(worker);
  const { receive } = socketReceiver(sock);
  receive({ type: "workspace_updated", workspace: pending });
  await expect.element(page.getByText("Lead review", { exact: true })).toBeVisible();
  expect(button("Needs you").query()).toBeNull();
  receive({ type: "workspace_updated", workspace: both });
  const check = async () => {
    await button("Needs you").click();
    await expect.element(page.getByRole("img", { name: "Waiting for your review" })).toBeVisible();
    await button("Needs you").click();
    await page.getByRole("button", { name: /Sessions, files, code/ }).click();
    const option = page.getByRole("option", { name: /Parser/ });
    await expect.element(option.getByText("Lead review")).toBeVisible();
    await expect
      .element(option.getByRole("img", { name: "Waiting for your review" }))
      .toBeVisible();
  };
  await check();
  cleanupSocketApp();
  boot(both);
  await check();
});

it("dismisses Needs you items frontend-only, persists across reload, re-arms on new activity, and records structured telemetry", async () => {
  await themedViewport(1280, 800, "light");
  const sentBatches: TelemetryBatch[] = [];
  vi.spyOn(navigator, "sendBeacon").mockImplementation((_url, data) => {
    if (data instanceof Blob) {
      void data.text().then((text) => sentBatches.push(JSON.parse(text) as TelemetryBatch));
    }
    return true;
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("api/telemetry") && typeof init?.body === "string") {
      sentBatches.push(JSON.parse(init.body) as TelemetryBatch);
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });

  const lead = workspace("lead", {
    id: "ws-lead",
    projectLink: { projectId: "proj-alpha", role: "lead" },
    agents: [agent("a-lead")],
  });
  const worker = workspace("SecretWorkerName", {
    id: "ws-worker-1",
    projectLink: { projectId: "proj-alpha", role: "worker" },
    agents: [agent("a-w1")],
    needsReview: true,
    pendingLeadReview: true,
    awaitsUser: true,
    unread: 3,
    lastMessageAt: Date.now() - 5000,
  });
  const missedChat = workspace("ReminderChat", {
    id: "ws-chat-missed",
    agents: [agent("a-c1")],
    schedules: [
      {
        id: "sched-1",
        workspaceId: "ws-chat-missed",
        text: "ping",
        trigger: { kind: "once", runAt: Date.now() - 10_000 },
        createdAt: Date.now() - 20_000,
        createdBy: "user",
        status: "missed",
        triggerId: "trig-1",
      },
    ],
  });

  const init = (w: typeof worker, m: typeof missedChat) =>
    initFrame([lead, w, m], {
      projects: [project("proj-alpha", { name: "SecretProjectName" })],
      config: { telemetryEnabled: true },
    });

  const { sock } = mountSocketApp(lead.id, init(worker, missedChat));
  const sentBefore = sock.sent.length;

  await button("Needs you").click();
  await button("Dismiss SecretWorkerName").click();

  // Frontend-only: dismissing Review does not mutate backend state over WebSocket.
  expect(sock.sent.slice(sentBefore)).toEqual([]);
  // ReminderChat remains until dismissed too.
  await button("Dismiss ReminderChat").click();
  await expect.poll(() => button("Needs you").query()).toBeNull();

  // Flush telemetry via pagehide and inspect structured payload (no display names).
  window.dispatchEvent(new Event("pagehide"));
  await expect.poll(() => sentBatches.flatMap((b) => b.events).length).toBeGreaterThanOrEqual(2);
  const dismissEvents = sentBatches
    .flatMap((b) => b.events)
    .filter((e) => e.action === "needs.dismiss");
  expect(dismissEvents).toHaveLength(2);
  expect(dismissEvents[0].detail).toMatchObject({
    workspace_id: "ws-worker-1",
    project_id: "proj-alpha",
    role: "worker",
    reasons: ["Review"],
    workspace_state: "idle",
    unread: 3,
    is_active: false,
    pending_lead_review: true,
    has_terminal_failure: false,
    failed_aside_count: 0,
    missed_count: 0,
    dialog_methods: [],
  });
  expect(dismissEvents[0].detail!.idle_ms).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(dismissEvents)).not.toContain("SecretWorkerName");
  expect(JSON.stringify(dismissEvents)).not.toContain("SecretProjectName");
  expect(dismissEvents[1].detail).toMatchObject({
    workspace_id: "ws-chat-missed",
    project_id: null,
    role: "chat",
    reasons: ["Missed"],
    missed_count: 1,
  });

  // Simulated reload keeping localStorage: dismissed Review and Missed stay hidden.
  cleanup();
  document.getElementById("root")?.remove();
  const reloaded = mountSocketApp(lead.id, init(worker, missedChat));
  expect(button("Needs you").query()).toBeNull();

  // New reply on worker re-arms Review; new missed schedule ID re-arms Missed
  // while the previously dismissed schedule ID stays suppressed.
  const rx = socketReceiver(reloaded.sock);
  rx.receive({
    type: "workspace_updated",
    workspace: { ...worker, lastMessageAt: worker.lastMessageAt! + 10_000 },
  });
  rx.receive({
    type: "workspace_updated",
    workspace: {
      ...missedChat,
      schedules: [
        ...missedChat.schedules!,
        {
          id: "sched-2",
          workspaceId: "ws-chat-missed",
          text: "ping 2",
          trigger: { kind: "once", runAt: Date.now() - 1000 },
          createdAt: Date.now() - 2000,
          createdBy: "user",
          status: "missed",
          triggerId: "trig-2",
        },
      ],
    },
  });
  await expect.element(button("Needs you")).toBeVisible();
  await button("Needs you").click();
  await expect.element(button("Dismiss SecretWorkerName")).toBeVisible();
  await expect.element(button("Dismiss ReminderChat")).toBeVisible();

  // Concurrent tab writing a dismissal to localStorage must not be overwritten
  // when this tab dismisses a different row.
  type StoredDismissals = {
    review?: Record<string, number>;
    failed?: Record<string, number>;
    missed?: string[];
  };
  const storedBefore = JSON.parse(
    localStorage.getItem("yaat:needs-dismissed:v1") ?? "{}",
  ) as StoredDismissals;
  localStorage.setItem(
    "yaat:needs-dismissed:v1",
    JSON.stringify({
      review: { ...(storedBefore.review ?? {}), [worker.id]: worker.lastMessageAt! + 10_000 },
      failed: storedBefore.failed ?? {},
      missed: storedBefore.missed ?? [],
    }),
  );
  await button("Dismiss ReminderChat").click();
  const storedAfter = JSON.parse(
    localStorage.getItem("yaat:needs-dismissed:v1") ?? "{}",
  ) as StoredDismissals;
  expect(storedAfter.review?.[worker.id]).toBe(worker.lastMessageAt! + 10_000);
  expect(storedAfter.missed).toContain("sched-2");

  // Dismissing a background dialog hides it for that requestId; a new requestId surfaces again.
  rx.receive({
    type: "ui_dialog_request",
    dialog: {
      workspaceId: missedChat.id,
      agentId: "a-c1",
      requestId: "dlg-1",
      method: "questions",
      questions: [{ id: "q1", question: "Proceed?", options: [{ label: "Yes" }] }],
    },
  });
  await expect.element(button("Needs you")).toBeVisible();
  await button("Needs you").click();
  await expect.element(button("Dismiss ReminderChat")).toBeVisible();
  await button("Dismiss ReminderChat").click();
  await expect.poll(() => button("Needs you").query()).toBeNull();
  rx.receive({
    type: "ui_dialog_request",
    dialog: {
      workspaceId: missedChat.id,
      agentId: "a-c1",
      requestId: "dlg-2",
      method: "questions",
      questions: [{ id: "q2", question: "Proceed again?", options: [{ label: "Yes" }] }],
    },
  });
  await expect.element(button("Needs you")).toBeVisible();
  await button("Needs you").click();
  await expect.element(button("Dismiss ReminderChat")).toBeVisible();

  fetchSpy.mockRestore();
});
