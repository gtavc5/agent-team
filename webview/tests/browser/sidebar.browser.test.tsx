import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { Workspace } from "../../src/domain/client";
import { initFrame } from "../fakeSocket";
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
  await page.viewport(390, 844);
  mountTeam("lead", [teamSession("lead"), teamSession("Review")]);
  await phoneSearch().click();
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await expect.element(dialog.getByRole("option", { name: /Review/ })).toBeVisible();
  await expect.element(dialog).toHaveFocus();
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
  await input.fill("draft");
  await button("Issues").click();
  expect(dialog.getByRole("option").all()).toHaveLength(2);
  await button("Project").click();
  await dialog.getByRole("option", { name: /@Other team/ }).click();
  await expect.element(input).toHaveValue("draft");
  const result = dialog.getByRole("option");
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
      sessions.map((w) => ({ ...w, hasTerminalFailure: failed.includes(w.id) })),
      { projects: [team] },
    );
  const { sock } = mountSocketApp("lead", snapshot());
  const { receive } = socketReceiver(sock);
  await phoneSearch().click();
  const list = page.getByRole("listbox", { name: "Results" });
  await expect.element(list).toBeVisible();
  const rows = list.getByRole("option");
  const firstNew = rows.nth(rows.all().length);
  receive(snapshot("Task 1"));
  expect(firstNew.getByText("Task 1", { exact: true }).query()).not.toBeNull();
  receive(snapshot("Task 1", "Task 0"));
  expect(firstNew.getByText("Task 1", { exact: true }).query()).not.toBeNull();
  expect(rows.last().getByText("Task 0", { exact: true }).query()).not.toBeNull();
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
