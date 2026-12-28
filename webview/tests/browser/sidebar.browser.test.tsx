import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { Workspace } from "../../src/domain/client";
import { fireEvent } from "@testing-library/react";
import { FakeSocket, initFrame, searchReply } from "../fakeSocket";
import { cleanupSocketApp, get, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import {
  agent,
  message,
  mobileAttention,
  objective,
  project,
  workspace,
} from "../helpers/fixtures";
import { issue, issueModule } from "../helpers/board";
import { stubHealth } from "../helpers/sidebar";
import "../../src/styles.css";

const team = project("team");
const teamAgent = agent("team-agent");
const row = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".task-item")].find(
    (item) => item.querySelector(".task-name-text .clip")?.textContent === name,
  );

function teamSession(id: string, fields: Partial<Workspace> = {}) {
  return workspace(id, {
    agents: [teamAgent],
    lastMessageAt: Date.now(),
    projectLink: { projectId: team.id, role: id === team.leadWorkspaceId ? "lead" : "worker" },
    ...fields,
  });
}

function mountTeam(active: string, sessions: Workspace[], projects = [team]) {
  const { view, sock } = mountSocketApp(active, initFrame(sessions, { projects }));
  return { view, sock, ...socketReceiver(sock) };
}

const phoneSearch = () => page.getByRole("button", { name: /^Search and switch/ });

async function openPhoneDrawer() {
  await phoneSearch().click();
  await page
    .getByRole("dialog", { name: "Command palette" })
    .getByRole("button", { name: "Workspaces", exact: true })
    .click();
}

beforeEach(stubHealth);
afterEach(cleanupSocketApp);

it("inserts workers and projects on the indicated side without switching sessions", async () => {
  await page.viewport(1280, 800);
  const { sock } = mountTeam(
    "lead",
    [teamSession("lead"), ...["A", "B", "C"].map((id) => teamSession(id))],
    [project("alpha"), project("beta"), team, project("zulu")],
  );
  await userEvent.dragAndDrop(row("A")!, row("C")!, { targetPosition: { x: 30, y: 4 } });
  expect(sock.frames("order_sessions")).toEqual([
    { type: "order_sessions", projectId: team.id, ids: ["B", "A", "C"] },
  ]);
  const header = (id: string) => get(`[data-focus-project="${id}"] .ws-group-header`);
  const first = header("alpha");
  await userEvent.dragAndDrop(header("zulu"), first, {
    targetPosition: { x: 30, y: first.clientHeight - 4 },
  });
  expect(sock.frames("order_projects")).toEqual([
    { type: "order_projects", ids: ["alpha", "zulu", team.id, "beta"] },
  ]);
  expect(header(team.id).classList.contains("active")).toBe(true);
});

it("keeps failures and missed schedules in Needs you and peeks without switching projects", async () => {
  await page.viewport(1280, 800);
  const lead = teamSession("lead");
  const failed = teamSession("Resumed", { lastResult: "failed", hasTerminalFailure: true });
  const unread = teamSession("Unread", { unread: 1, lastResult: "done" });
  const reviewId = "Review";
  const other = project("other", { name: "Other team", leadWorkspaceId: reviewId });
  const review = workspace(reviewId, {
    projectLink: { projectId: other.id, role: "lead" },
    agents: [teamAgent],
    schedules: [
      {
        id: "late",
        workspaceId: reviewId,
        text: "Review changes",
        trigger: { kind: "once", runAt: 2 },
        createdAt: 1,
        createdBy: "user",
        triggerId: "review",
        status: "missed",
      },
    ],
  });
  const { receive } = mountTeam(lead.id, [lead, failed, unread, review], [team, other]);
  expect(row(failed.name)!.textContent).not.toContain("Failed");
  expect(row(unread.name)!.querySelector(".attention-badge")?.textContent).toBe("1");
  expect(get(".ws-group-header.current .attention-badge")).toBeNull();
  expect(get("#workspace-sidebar").textContent).not.toContain("Missed");

  const needs = page.getByRole("button", { name: "Needs you", exact: true });
  expect(needs.element().textContent).toContain("2");
  await needs.click();
  const panel = page.getByRole("region", { name: "Needs you" });
  await expect.element(panel.getByRole("img", { name: "Run failed" })).toBeVisible();
  await panel.getByRole("button", { name: "Dismiss failure in Resumed" }).click();
  expect(needs.element().textContent).toContain("1");
  await panel.getByRole("img", { name: "Missed schedule" }).click();
  await expect.element(page.getByRole("button", { name: "Back to Project" })).toBeVisible();
  receive({ type: "workspace_updated", workspace: { ...review, schedules: [] } });
  await expect.element(needs).not.toBeInTheDocument();
});

it("shows the current lead and working agents as project focus changes", async () => {
  await page.viewport(1280, 800);
  const portrait = (name: string) => agent(name, { name, avatar: `/avatars/${name}.jpg` });
  const running = (name: string) => ({ ...portrait(name), isDefault: false, busy: true });
  const idle = { ...portrait("Allen"), isDefault: false };
  const lead = teamSession("lead", { agents: [idle, portrait("Laffey"), running("Perseus")] });
  const selected = teamSession("Selected", { agents: [portrait("Ayanami")] });
  const working = teamSession("Running", {
    agents: [idle, { ...portrait("Shorekeeper"), state: "idle", busy: true }, running("Ayanami")],
  });
  const other = project("other", { name: "Other team", leadWorkspaceId: "other-lead" });
  const otherLead = workspace("other-lead", {
    projectLink: { projectId: other.id, role: "lead" },
    agents: [portrait("Perseus")],
  });
  const otherWorker = workspace("Review", {
    projectLink: { projectId: other.id, role: "worker" },
    agents: [
      { ...portrait("Laffey"), busy: true },
      running("Allen"),
      running("Shorekeeper"),
      running("Ayanami"),
    ],
  });
  const members = ["Laffey", "Allen", "Shorekeeper", "Ayanami", "Perseus"];
  const chat = workspace("Group chat", {
    agents: members.map((name, i) => ({ ...portrait(name), isDefault: i === 0, busy: i === 4 })),
  });
  const duplicate = workspace("Second review", {
    projectLink: { projectId: other.id, role: "worker" },
    agents: [{ ...running("Ayanami"), id: "second-ayanami" }],
  });
  mountTeam(
    selected.id,
    [lead, selected, working, otherLead, otherWorker, duplicate, chat],
    [team, other],
  );
  const portraits = (root: Element) => Array.from(root.querySelectorAll("img"), (img) => img.alt);
  const current = () => portraits(get(".ws-group-header.current"));
  expect(current()).toEqual(["Laffey", "Perseus"]);
  expect(portraits(row(selected.name)!)).toEqual([]);
  expect(portraits(row(working.name)!)).toEqual(["Shorekeeper", "Ayanami"]);
  expect(portraits(row(chat.name)!)).toEqual(["Perseus", "Laffey", "Allen"]);
  const chatLabel = "Agents in Group chat";
  const chatTrigger = page.getByRole("button", { name: chatLabel, exact: true });
  expect(chatTrigger.element().textContent).toContain("+2");
  await chatTrigger.click();
  const roster = page.getByRole("region", { name: chatLabel });
  await expect.element(roster).toBeVisible();
  expect(portraits(roster.element())).toEqual(members);
  await userEvent.keyboard("{Escape}");

  const name = "Agents in Other team";
  const trigger = page.getByRole("button", { name, exact: true });
  expect(trigger.element().textContent).toContain("+1");
  await trigger.click();
  const panel = page.getByRole("region", { name });
  await expect.element(panel).toBeVisible();
  expect(panel.element().textContent).toContain(otherWorker.name);
  expect(panel.element().textContent).toContain("Ayanami");
  expect(panel.element().textContent).not.toContain("Perseus");
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
  expect(current()).toEqual(["Laffey", "Perseus"]);
  await page.getByText("Other projects", { exact: true }).hover();
  await trigger.hover();
  await expect.element(panel).toBeVisible();
  const destination = panel.getByRole("button", { name: /Second review/ });
  await expect.element(destination).toBeVisible();
  await destination.hover();
  await destination.click();
  await expect.element(page.getByRole("button", { name: "Back to Project" })).toBeVisible();
  expect(row(duplicate.name)?.classList.contains("active")).toBe(true);
  expect(current()).toEqual(["Laffey", "Perseus"]);
  await page.getByText(duplicate.name, { exact: true }).click();
  expect(current()).toEqual(["Perseus"]);
  expect(row(duplicate.name)?.classList.contains("active")).toBe(true);
  expect(page.getByRole("button", { name: "Back to Project" }).query()).toBeNull();
  await page.getByText(other.name, { exact: true }).click();
  expect(current()).toEqual(["Perseus"]);
  expect(get(".ws-group-header.current").classList.contains("active")).toBe(true);
});

it("separates unread sessions and stopped workers from pending dialog actions on mobile", async () => {
  await page.viewport(390, 844);
  const now = Date.now();
  const { active, waiting, workspaces, projects } = mobileAttention(now);
  waiting.agents = [{ ...teamAgent, name: "Laffey", avatar: "avatars/Laffey.jpg" }];
  const { historyPage, receive } = mountTeam(active.id, workspaces, projects);
  historyPage(active.id, [], { hasMore: false });
  const menu = get(".mobile-menu-btn");
  const summary = () => menu.getAttribute("aria-label");
  expect(summary()).toContain("no sessions need attention");
  expect(summary()).toContain("1 unread");

  const pendingDialogs = (["questions", "confirm", "select", "editor"] as const).map((method) => ({
    requestId: method,
    method,
    title: "Choose next step",
    ...(method === "questions" && {
      questions: [{ id: "step", question: "Continue?", options: [] }],
    }),
    ...(method === "select" && { options: ["Allow", "Deny"] }),
    agentId: teamAgent.id,
    workspaceId: waiting.id,
    createdAt: now,
    timeoutMs: 60_000,
    expiresAt: now + 60_000,
    processGeneration: 1,
  }));
  receive(initFrame(workspaces, { projects, pendingDialogs }));
  expect(summary()).toContain("1 session needs attention");
  expect(summary()).toContain("1 unread");
  await phoneSearch().click();
  const quick = page.getByRole("option", { name: /Waiting for confirmation/ });
  await expect.element(quick.getByRole("img", { name: "Laffey" })).toBeVisible();
  await expect.element(quick.getByRole("img", { name: "Waiting for confirmation" })).toBeVisible();
  await page.getByRole("button", { name: "Workspaces", exact: true }).click();
  const needs = page.getByRole("button", { name: "Needs you", exact: true });
  expect(needs.element().textContent).toContain("1");
  expect(row(waiting.name)!.textContent).not.toContain("Your turn");
  expect(needs.element().querySelector("img")?.alt).toBe("Laffey");
  await needs.click();
  const panel = page.getByRole("region", { name: "Needs you" });
  await expect.element(panel.getByRole("img", { name: "Laffey" })).toBeVisible();
  for (const reason of [
    "Waiting for an answer",
    "Waiting for confirmation",
    "Choose an option",
    "Enter a response",
  ])
    await expect.element(panel.getByRole("img", { name: reason, exact: true })).toBeVisible();

  const surface = panel.element();
  await userEvent.keyboard("{Escape}");
  await expect.element(needs).toHaveAttribute("aria-expanded", "false");
  // A request can arrive before the browser dispatches the popover's toggle event.
  (needs.element() as HTMLButtonElement).click();
  expect(surface.matches(":popover-open")).toBe(true);
  const incoming = { ...pendingDialogs[1], workspaceId: active.id, title: "Confirm changes" };
  receive({ type: "ui_dialog_request", dialog: incoming });
  await expect.element(page.getByRole("dialog", { name: incoming.title })).toBeVisible();
  await expect.poll(() => surface.matches(":popover-open")).toBe(false);
  await expect.element(needs).toHaveAttribute("aria-expanded", "false");
  await page
    .getByRole("dialog", { name: incoming.title })
    .getByRole("button", { name: "Confirm" })
    .click();
});

it("opens the chosen project when two search scopes have the same name", async () => {
  await page.viewport(1280, 800);
  const first = project("first", {
    name: "Other team",
    root: "/first",
    leadWorkspaceId: "first-lead",
  });
  const second = project("second", {
    name: "Other team",
    root: "/second",
    leadWorkspaceId: "second-lead",
  });
  const worker = workspace("Review notes", {
    projectLink: { projectId: second.id, role: "worker" },
  });
  const other = workspace("Review code", {
    projectLink: { projectId: first.id, role: "worker" },
  });
  const sessions = [teamSession("lead"), other, worker];
  const { receive } = mountTeam("lead", sessions, [team, first, second]);
  await userEvent.keyboard("{Control>}k{/Control}");
  const input = page.getByRole("combobox", { name: "Sessions, files, code…" });
  await input.fill('@"Other team" Review');
  expect(page.getByRole("option", { name: /Review/ }).all()).toHaveLength(2);
  await page.getByRole("button", { name: "Clear scope" }).click();
  await input.fill("@oth");
  await page
    .getByRole("option", { name: /@Other team/ })
    .nth(1)
    .click();
  expect(page.getByRole("option", { name: /Review notes/ }).query()).not.toBeNull();
  expect(page.getByRole("option", { name: /Review code/ }).query()).toBeNull();

  // An explicit choice must survive a rename, including a new name collision.
  await page.getByRole("button", { name: "Clear scope" }).click();
  receive(initFrame(sessions, { projects: [team, first, { ...second, name: "Design" }] }));
  await input.fill("@des");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("button", { name: "Clear scope" })).toBeVisible();
  for (const name of [second.name, second.id]) {
    receive(initFrame(sessions, { projects: [team, { ...first, name }, second] }));
    expect(page.getByRole("option", { name: /Review notes/ }).query()).not.toBeNull();
    expect(page.getByRole("option", { name: /Review code/ }).query()).toBeNull();
  }
});

it("browses recent archived workers separately from chats and restores a filtered older session", async () => {
  await page.viewport(390, 844);
  const lead = teamSession("lead");
  const past = Array.from({ length: 5 }, (_, i) =>
    teamSession(i ? "Review " + i : "Review", { archivedAt: 100 + i }),
  );
  const chat = workspace("Archived chat", { archivedAt: 120 });
  const { sock } = mountTeam(lead.id, [lead, ...past, chat]);
  await openPhoneDrawer();
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  const drawer = page.getByRole("region", { name: "Archived", exact: true });
  const filter = drawer.getByRole("searchbox");
  await expect.element(filter).toBeVisible();
  await expect
    .element(drawer.getByRole("button", { name: "Open archived Review 4" }))
    .toBeVisible();
  expect(drawer.getByRole("button", { name: /Open archived Review/ }).all()).toHaveLength(3);
  await filter.fill("Review");
  expect(
    drawer
      .getByRole("button", { name: /Open archived Review/ })
      .all()
      .map((row) => row.element().getAttribute("aria-label")),
  ).toEqual(["Open archived Review", "Open archived Review 4", "Open archived Review 3"]);
  await drawer.getByRole("button", { name: /See all/ }).click();
  expect(drawer.getByRole("button", { name: /Open archived Review/ }).all()).toHaveLength(5);
  expect(drawer.getByRole("button", { name: "Open archived Archived chat" }).query()).toBeNull();
  await filter.fill("“Review 1” AND Agent OR Missing -closed");
  expect(drawer.getByRole("button", { name: /Open archived Review/ }).all()).toHaveLength(1);
  await filter.fill("Review 1 " + team.name);
  await drawer.getByRole("button", { name: "Open archived Review 1" }).hover();
  await drawer.getByRole("button", { name: "Restore Review 1" }).click();
  expect(sock.frames("unarchive_workspace")).toMatchObject([{ workspaceId: past[1].id }]);
  expect(location.search).not.toContain("Review");
});

it("keeps phone Peek back beside the title and opens secondary panels without losing the return target", async () => {
  await page.viewport(390, 844);
  const home = teamSession("lead");
  const other = project("other", { name: "Other team", leadWorkspaceId: "other-lead" });
  const worker = workspace("worker", {
    name: "Frontend improvement",
    projectLink: { projectId: other.id, role: "worker" },
    agents: [agent("a", { name: "Alice", busy: true, state: "working" })],
    git: { branch: "stable/frontend", dirty: 88, ahead: 0, behind: 0 },
  });
  const { historyPage } = mountTeam(
    home.id,
    [
      home,
      workspace("other-lead", {
        projectLink: { projectId: other.id, role: "lead" },
        agents: [teamAgent],
      }),
      worker,
    ],
    [team, other],
  );
  historyPage(home.id, []);
  await openPhoneDrawer();
  const label = "Agents in Other team";
  await page.getByRole("button", { name: label, exact: true }).click();
  await page
    .getByRole("region", { name: label })
    .getByRole("button", { name: /Frontend improvement/ })
    .click();
  historyPage(worker.id, []);
  const back = page.getByRole("button", { name: "Back to Project" });
  await expect.element(back).toBeVisible();
  const bounds = back.element().getBoundingClientRect();
  const title = get(".panel-title").getBoundingClientRect();
  expect(title.top).toBeLessThan(bounds.bottom);
  expect(title.left).toBeGreaterThanOrEqual(bounds.right);
  await page.getByRole("button", { name: "More panels" }).click();
  await page.getByRole("button", { name: "Verify", exact: true }).click();
  await page.getByRole("button", { name: "Close Verify" }).click();
  await back.click();
  await expect.element(back).not.toBeInTheDocument();
});

it("keeps the phone drawer open on project selection until a worker is chosen", async () => {
  await page.viewport(390, 844);
  const other = project("other", { name: "Other team", leadWorkspaceId: "other-lead" });
  const group = { projectId: other.id };
  const { historyPage, sock } = mountTeam(
    "lead",
    [
      teamSession("lead"),
      workspace("other-lead", {
        unread: 1,
        projectLink: { ...group, role: "lead" },
        agents: [teamAgent],
      }),
      workspace("worker", {
        name: "Build task",
        projectLink: { ...group, role: "worker" },
        agents: [{ ...teamAgent, busy: true, state: "working" }],
      }),
    ],
    [team, other],
  );
  historyPage("lead", []);
  const closeDrawer = page.getByRole("button", { name: /^Close workspace menu:/ });
  await openPhoneDrawer();
  const projectName = page
    .getByTitle("Open the lead of Other team")
    .getByText(other.name, { exact: true });
  await projectName.click();
  await expect.element(closeDrawer).toHaveAttribute("aria-expanded", "true");
  historyPage("other-lead", [
    message("update", { agentId: teamAgent.id, content: "Ready for review." }),
  ]);
  const seen = () => sock.frames("mark_seen").map((frame) => frame.workspaceId);
  await expect.element(page.getByText("Build task", { exact: true })).toBeVisible();
  expect(seen()).not.toContain("other-lead");
  await expect
    .element(page.getByRole("button", { name: "Agents in Other team", exact: true }))
    .toBeVisible();
  await projectName.click();
  await expect.element(closeDrawer).toHaveAttribute("aria-expanded", "true");
  await page.getByText("Build task", { exact: true }).click();
  await expect.element(phoneSearch()).toHaveAttribute("aria-expanded", "false");
  expect(get(".panel-title").textContent).toContain("Build task");
  expect(seen()).not.toContain("other-lead");
  await openPhoneDrawer();
  await projectName.click();
  await closeDrawer.click();
  await expect.poll(seen).toContain("other-lead");
});

it("keeps focus in the phone switcher without activating the keyboard", async () => {
  await page.viewport(375, 812);
  mountTeam("lead", [teamSession("lead"), teamSession("Review")]);
  await phoneSearch().click();
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await expect.element(dialog.getByRole("option", { name: /Review/ })).toBeVisible();
  await expect.element(dialog).toHaveFocus();
  const input = dialog.getByRole("combobox");
  for (const text of ["i think", "a site", "s Review", "f main", "'file"]) {
    await input.fill(text);
    await expect.element(input).toHaveValue(text);
    await expect
      .element(dialog.getByRole("button", { name: "All", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
  }
  await input.clear();
  await dialog.getByRole("button", { name: "Actions", exact: true }).click();
  await expect.element(dialog.getByRole("option", { name: /New Chat/ })).toBeVisible();
});

it("narrows a phone search to archived sessions or issues within a project", async () => {
  await page.viewport(320, 640);
  const second = project("other", {
    name: "Other team",
    leadWorkspaceId: "remote",
    objectives: [objective("draft/nav")],
  });
  const { sock } = mountSocketApp(
    "lead",
    initFrame(
      [
        teamSession("lead"),
        teamSession("@draft", { archivedAt: 1 }),
        workspace("remote", { projectLink: { projectId: second.id, role: "lead" } }),
      ],
      {
        projects: [team, second],
        issues: {
          [team.id]: [issueModule("ui", { issues: [issue("draft-ui")] })],
          other: [issueModule("nav", { issues: [issue("draft/nav")] })],
        },
      },
    ),
  );
  await phoneSearch().click();
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Files").click();
  await expect.element(dialog.getByRole("combobox")).not.toHaveFocus();
  await button("Archived").click();
  const input = dialog.getByRole("combobox");
  await input.fill("@draft");
  await expect
    .element(dialog.getByRole("option").getByText("@draft", { exact: true }))
    .toBeVisible();
  await input.fill("Agent -old");
  await expect.element(dialog.getByRole("option", { name: /@draft/ })).toBeVisible();
  await input.fill("draft");
  await button("Issues").click();
  expect(dialog.getByRole("option").all()).toHaveLength(3);
  await button("Project").click();
  await dialog.getByRole("option", { name: /@Other team/ }).click();
  await expect.element(input).toHaveValue("draft");
  await expect
    .element(dialog.getByRole("option", { name: /Objective .*draft\/nav/ }))
    .toBeVisible();
  const result = dialog.getByRole("option", { name: /Issue .*draft\/nav/ });
  await expect.element(result.getByText("draft/nav", { exact: true })).toBeVisible();
  await result.click();
  const detail = page.getByRole("complementary", { name: "Issue draft/nav" });
  await expect.element(detail.getByText("text of draft/nav", { exact: true })).toBeVisible();
  expect(sock.frames("search").filter((f) => f.query)).toHaveLength(0);
});

it("appends late requests without moving an earlier target", async () => {
  await page.viewport(390, 844);
  const sessions = [
    teamSession("lead"),
    ...Array.from({ length: 8 }, (_, i) => teamSession("Task " + i, { lastMessageAt: i })),
  ];
  const snapshot = (...failed: string[]) =>
    initFrame(
      sessions.map((w) => ({
        ...w,
        unread: w.id === "Task 0" ? 2 : 0,
        hasTerminalFailure: failed.includes(w.id),
      })),
      { projects: [team] },
    );
  const { sock } = mountSocketApp("lead", snapshot());
  const { receive } = socketReceiver(sock);
  await phoneSearch().click();
  const list = page.getByRole("listbox", { name: "Results" });
  await expect.element(list).toBeVisible();
  const rows = list.getByRole("option");
  const firstNew = rows.nth(rows.all().length);
  expect(list.getByRole("option", { name: /Task 0.*2 unread/ }).query()).not.toBeNull();
  receive(snapshot("Task 1"));
  expect(firstNew.getByText("Task 1", { exact: true }).query()).not.toBeNull();
  receive(snapshot("Task 1", "Task 2"));
  expect(firstNew.getByText("Task 1", { exact: true }).query()).not.toBeNull();
  expect(rows.last().getByText("Task 2", { exact: true }).query()).not.toBeNull();
});

it("edits a chat title inline and cancels without sending a rename", async () => {
  await page.viewport(1280, 800);
  const { sock } = mountSocketApp("chat", initFrame([workspace("chat", { name: "Notes" })]));
  await userEvent.dblClick(row("Notes")!.querySelector(".clip")!);
  const field = page.getByRole("textbox", { name: "Chat title" });
  await field.fill("Discard");
  await userEvent.keyboard("{Escape}");
  expect(sock.frames("rename_chat")).toEqual([]);
  await userEvent.hover(row("Notes")!);
  await page.getByRole("button", { name: "Rename chat" }).click();
  await field.fill("  Research  ");
  await userEvent.keyboard("{Enter}");
  expect(sock.frames("rename_chat")).toEqual([
    { type: "rename_chat", workspaceId: "chat", title: "Research" },
  ]);
});

it("separates background shells from subagents and keeps reconnect peek previews ahead of stale cache", async () => {
  await page.viewport(1280, 800);
  const aureole = project("aureole", { name: "aureole", leadWorkspaceId: "aureole-lead" });
  const lead = workspace("aureole-lead", {
    name: "aureole",
    projectLink: { projectId: aureole.id, role: "lead" },
    agents: [agent("lead-a", { name: "Lead", model: "gemini-4-neon" })],
    lastPreview: "Finished auditing memory pool retention.",
  });
  const waitingChat = workspace("chat-wait", {
    name: "Mixed background",
    agents: [
      agent("c-a", {
        name: "Laffey",
        model: "gemini-4-neon",
        state: "waiting",
        backgroundTasks: [
          { id: "t1", type: "local_agent", description: "reviewer", since: 1 },
          { id: "t2", type: "local_bash", description: "npm test", since: 2 },
        ],
      }),
    ],
  });
  const { sock, historyPage } = mountTeam(lead.id, [lead, waitingChat], [aureole]);

  // 1. Waiting chat keeps local_bash distinct from subagents.
  await page.getByRole("button", { name: "Agents in Mixed background", exact: true }).click();
  const waitPanel = page.getByRole("region", { name: "Agents in Mixed background" });
  await expect.element(waitPanel).toBeVisible();
  const waitText = (waitPanel.element() as HTMLElement).innerText;
  expect(waitText).toContain("subagent (reviewer)");
  expect(waitText).toContain("shell (npm test)");
  expect(waitText).not.toContain("2 subagents");
  await userEvent.keyboard("{Escape}");

  // 2. Stale pre-reconnect cached messages never override a fresh server lastPreview.
  historyPage(lead.id, [message("old-1", { agentId: "lead-a", content: "Stale tail message" })], {
    hasMore: true,
  });
  const priorSockets = FakeSocket.instances.length;
  sock.drop();
  window.dispatchEvent(new Event("online"));
  await expect.poll(() => FakeSocket.instances.length).toBeGreaterThan(priorSockets);
  const reconnectedSock = FakeSocket.instances.at(-1)!;
  reconnectedSock.open();
  reconnectedSock.receive(
    initFrame([{ ...lead, lastPreview: "Server updated preview after reconnect." }, waitingChat], {
      projects: [aureole],
    }),
  );
  await page.getByRole("button", { name: "Agents in aureole", exact: true }).click();
  const panel = page.getByRole("region", { name: "Agents in aureole" });
  await expect.element(panel).toBeVisible();
  const text = (panel.element() as HTMLElement).innerText;
  expect(text).toContain("Server updated preview after reconnect.");
  expect(text).not.toContain("Stale tail message");
});

it("keeps default search free of repo spam, highlights split file matches, filters local OR/phrases, and paginates Show more", async () => {
  await page.viewport(1280, 800);
  const other = project("other", { name: "Other team", leadWorkspaceId: "other-lead" });
  const lead = teamSession("lead", { name: "Main lead" });
  const review = teamSession("Review work");
  const otherLead = workspace("other-lead", {
    name: "Other lead",
    projectLink: { projectId: other.id, role: "lead" },
  });
  const { sock } = mountSocketApp(
    lead.id,
    initFrame([lead, review, otherLead], {
      projects: [{ ...team, objectives: [objective("draft/nav")] }, other],
      issues: { [team.id]: [issueModule("ui", { issues: [issue("draft-ui")] })] },
    }),
  );
  const { receive } = socketReceiver(sock);

  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  const input = dialog.getByRole("combobox");

  await input.fill("draft");
  await expect
    .element(dialog.getByRole("option", { name: /Objective .*draft\/nav/ }))
    .toBeVisible();
  await expect.element(dialog.getByRole("option", { name: /Issue .*draft-ui/ })).toBeVisible();
  // 1. Default All hides repo file spam; Tab switches to Files, ranks boundary hits first, and highlights split paths.
  await input.fill("MIT");
  await expect.poll(() => sock.frames("search").find((f) => f.query === "MIT")).toBeTruthy();
  receive({
    type: "search_results",
    query: "MIT",
    files: false,
    hits: [
      {
        kind: "file",
        projectId: team.id,
        workspaceId: lead.id,
        workspaceName: team.name,
        path: "primitives/config.ts",
        snippet: "primitives/config.ts",
        messageId: "",
        timestamp: 1,
      },
      {
        kind: "said",
        workspaceId: review.id,
        workspaceName: review.name,
        messageId: "m-mit",
        snippet: "Discussed MIT license wording",
        timestamp: 100,
      },
    ],
  });
  await expect.element(dialog.getByText("Discussed MIT license wording")).toBeVisible();
  expect((dialog.element() as HTMLElement).innerText).not.toContain("primitives");

  await userEvent.keyboard("{Tab}");
  await expect
    .poll(() =>
      sock
        .frames("search")
        .find((f) => f.query === "MIT" && f.files === true && f.activeProjectId === team.id),
    )
    .toBeTruthy();
  receive({
    type: "search_results",
    query: "MIT",
    files: true,
    hits: [
      {
        kind: "file",
        projectId: other.id,
        workspaceId: otherLead.id,
        workspaceName: other.name,
        path: "primitives/config.ts",
        snippet: "primitives/config.ts",
        messageId: "",
        timestamp: 1,
      },
      {
        kind: "file",
        projectId: team.id,
        workspaceId: lead.id,
        workspaceName: team.name,
        path: "MIT-LICENSE.md",
        snippet: "MIT-LICENSE.md",
        messageId: "",
        timestamp: 1,
      },
    ],
  });
  const options = dialog.getByRole("option");
  await expect.poll(() => options.all().length).toBe(2);
  expect((options.nth(0).element() as HTMLElement).innerText).toContain("MIT-LICENSE.md");

  await input.fill("src/config.ts");
  await expect
    .poll(() => sock.frames("search").find((f) => f.query === "src/config.ts" && f.files === true))
    .toBeTruthy();
  receive({
    type: "search_results",
    query: "src/config.ts",
    files: true,
    hits: [
      {
        kind: "file",
        projectId: team.id,
        workspaceId: lead.id,
        workspaceName: team.name,
        path: "service/src/config.ts",
        snippet: "service/src/config.ts",
        messageId: "",
        timestamp: 1,
      },
    ],
  });
  await expect.poll(() => options.all().length).toBe(1);
  expect([...options.nth(0).element().querySelectorAll("mark")].map((m) => m.textContent)).toEqual([
    "config.ts",
    "src",
  ]);

  // 2. Local session filter respects OR and quoted phrases.
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await input.fill("nonexistent OR Review");
  await expect.element(dialog.getByRole("option", { name: /Review work/ })).toBeVisible();
  await input.fill('"work Review"');
  await expect.poll(() => dialog.getByRole("option").all().length).toBe(0);

  // 3. Show more displays "50+ results", spinner while fetching offset, and clears "+" on exhausted final page.
  await input.fill("高频词");
  await expect.poll(() => sock.frames("search").find((f) => f.query === "高频词")).toBeTruthy();
  receive({
    type: "search_results",
    query: "高频词",
    files: false,
    more: true,
    hits: Array.from({ length: 50 }, (_, i) => ({
      kind: "said" as const,
      workspaceId: review.id,
      workspaceName: review.name,
      messageId: `m-page-1-${i}`,
      snippet: `第一页 高频词 命中 ${i}`,
      timestamp: 2000 - i,
    })),
  });
  await expect.element(dialog.getByText("50+ results")).toBeVisible();
  await dialog.getByRole("option", { name: "Show more" }).click();
  await expect.element(dialog.getByText("Loading more…")).toBeVisible();
  await expect
    .poll(() => sock.frames("search").find((f) => f.query === "高频词" && f.offset === 50))
    .toBeTruthy();
  receive({
    type: "search_results",
    query: "高频词",
    files: false,
    more: false,
    offset: 50,
    hits: [
      {
        kind: "said",
        workspaceId: review.id,
        workspaceName: review.name,
        messageId: "m-page-2",
        snippet: "第二页 高频词 命中",
        timestamp: 100,
      },
    ],
  });
  await expect.element(dialog.getByText("第二页 高频词 命中")).toBeVisible();
  await expect.element(dialog.getByText("51 results")).toBeVisible();
});

it("fetches unread peek preview on demand without marking the session read", async () => {
  await page.viewport(1280, 800);
  const lead = teamSession("lead", { name: "Main lead" });
  const unreadWorker = teamSession("Transfer sessions", {
    id: "ws-cold-unread",
    unread: 2,
    messages: [],
    messagesLoaded: false,
    agents: [agent("laffey", { name: "Laffey", model: "antigravity-acp/gemini-4-neon" })],
  });
  const { sock, receive } = mountTeam(lead.id, [lead, unreadWorker]);

  await page.getByRole("button", { name: "Agents in Transfer sessions", exact: true }).click();
  const panel = page.getByRole("region", { name: "Agents in Transfer sessions" });
  await expect
    .poll(() => sock.frames("load_messages").find((f) => f.workspaceId === "ws-cold-unread"))
    .toBeTruthy();
  expect(sock.frames("mark_seen").filter((f) => f.workspaceId === "ws-cold-unread")).toHaveLength(
    0,
  );

  receive({
    type: "workspace_messages",
    workspaceId: "ws-cold-unread",
    hasMore: false,
    hasNewer: false,
    before: null,
    messages: [
      message("u-1", {
        kind: "user",
        agentId: null,
        content: "Clean sessions on win4090",
        timestamp: 1000,
      }),
      message("a-1", {
        agentId: "laffey",
        content: "Transferred 14 sessions on win4090.",
        timestamp: 1001,
      }),
    ],
  });

  await expect.element(panel.getByText("Transferred 14 sessions on win4090.")).toBeVisible();
  await expect.element(panel.getByText("2 new")).toBeVisible();
  expect(sock.frames("mark_seen").filter((f) => f.workspaceId === "ws-cold-unread")).toHaveLength(
    0,
  );
});

it("keeps committed results through composition and won't open a replacement selection", async () => {
  await page.viewport(1280, 800);
  const lead = teamSession("lead");
  localStorage.setItem("sessionSwitches", JSON.stringify(["Review work", "Review work"]));
  const { sock, receive } = mountTeam("lead", [
    lead,
    teamSession("Review work", { lastMessageAt: 1 }),
    teamSession("Review plan"),
  ]);
  await userEvent.keyboard("{Control>}k{/Control}");
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  const input = dialog.getByRole("combobox");
  for (const value of ["I think", "A site", "F main", "S Review"]) {
    await input.fill(value);
    expect((input.element() as HTMLInputElement).value).toBe(value);
  }
  await input.fill("Review");
  await expect.poll(() => sock.frames("search").at(-1)?.query).toBe("Review");
  await expect
    .element(dialog.getByRole("option").first().getByText("Review work", { exact: true }))
    .toBeVisible();
  const first = message("earlier", { content: "Review proposal" });
  const second = message("later", { content: "Review summary" });
  receive(searchReply("Review", lead, first, second));
  fireEvent.compositionStart(input.element());
  await input.fill("pinyin");
  const option = (name: RegExp) => dialog.getByRole("option", { name });
  expect(option(/Review work/).query()).not.toBeNull();
  expect(option(/proposal/).query()).not.toBeNull();
  fireEvent.compositionEnd(input.element());
  await expect.poll(() => sock.frames("search").at(-1)?.query).toBe("pinyin");
  expect(sock.frames("search").some((f) => f.query === "")).toBe(false);
  await expect.element(option(/proposal/)).toHaveAttribute("aria-disabled", "true");
  receive(searchReply("pinyin", lead, first, second));
  await userEvent.keyboard("{ArrowDown}");
  fireEvent.compositionStart(input.element());
  await input.fill("pinyinsh");
  await input.fill("pinyin");
  fireEvent.compositionEnd(input.element());
  expect(
    option(/summary/)
      .element()
      .getAttribute("aria-selected"),
  ).toBe("true");
  receive(searchReply("pinyin", lead, second, first));
  await expect.element(option(/summary/)).toHaveAttribute("aria-selected", "true");
  receive(searchReply("pinyin", lead, first));
  await expect.element(option(/summary/)).not.toBeInTheDocument();
  // Exercise the user's Enter outside Safari's composition-confirmation window.
  await new Promise((resolve) => setTimeout(resolve, 60));
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).toBeVisible();
  await input.clear();
  await expect.poll(() => sock.frames("search").at(-1)?.query).toBe("");
});
