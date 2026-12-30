import { act } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { summarizeSessionPreview, summarizeTurnProgress } from "../../../shared/peek-summary";
import { FakeSocket, initFrame } from "../fakeSocket";
import { agent, message, project, workspace } from "../helpers/fixtures";
import {
  box,
  cleanupSocketApp,
  emulateTouch,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(async () => {
  await emulateTouch(false);
  cleanupSocketApp();
});

function mountProjects(
  sidebarWidth?: number,
  chatAgents = [agent("a5", { name: "Laffey", isDefault: true })],
) {
  if (sidebarWidth !== undefined) {
    localStorage.setItem("sidebarWidth", String(sidebarWidth));
  }
  const lead1 = workspace("ws-lead-1", {
    name: "yaat · lead",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a1", { name: "Lead", isDefault: true, busy: true, state: "working" })],
    projectLink: { projectId: "p1", role: "lead" },
    git: { branch: "feat/sidebar-actions", dirty: 0, ahead: 0, behind: 0 },
  });
  const worker1 = workspace("ws-worker-1", {
    name: "UI governance",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a2", { name: "Worker", isDefault: true })],
    projectLink: { projectId: "p1", role: "worker" },
  });
  const lead2 = workspace("ws-lead-2", {
    name: "other · lead",
    project: "other-proj",
    cwd: "/repo/other",
    agents: [agent("a3", { name: "Lead", isDefault: true })],
    projectLink: { projectId: "p2", role: "lead" },
  });
  const worker2 = workspace("ws-worker-2", {
    name: "Background work",
    project: "other-proj",
    cwd: "/repo/other",
    agents: [agent("a4", { name: "Worker", isDefault: true })],
    projectLink: { projectId: "p2", role: "worker" },
  });
  const chat = workspace("ws-chat-1", {
    name: "gj75 gj76 check",
    project: "scratch",
    cwd: "/tmp/scratch",
    agents: chatAgents,
  });
  const projects = [
    project("p1", { name: "yaat", root: "/repo/yaat" }),
    project("p2", { name: "other-proj", root: "/repo/other" }),
  ];
  return mountSocketApp(lead1.id, initFrame([lead1, worker1, lead2, worker2, chat], { projects }));
}

it("dismisses the offline test-push explanation when the socket opens", async () => {
  await themedViewport(1280, 800, "light");
  const { sock } = mountSocketApp();
  await page.getByRole("button", { name: /^Debug tools/ }).click();
  const send = page.getByRole("button", { name: "Send test push" });
  const details = page.getByRole("group", { name: "Send test push" });
  // Compare the same expanded strip on both sides of the action.
  await Promise.all(
    get(".sidebar-debug-strip")
      .getAnimations()
      .map((a) => a.finished),
  );
  const top = box(".search-bar").top;
  await send.click();
  await expect.element(details).toHaveTextContent("Push service offline");
  expect(box(".search-bar").top).toBe(top);
  act(() => sock.open());
  await expect.element(details).not.toBeInTheDocument();
  await expect.element(send).toHaveAttribute("title", "Send test push");
});

it("can start the first project from the Projects heading beside Chats", async () => {
  await themedViewport(1280, 800, "light");
  mountSocketApp(undefined, initFrame([]));
  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const projects = sidebar.getByRole("heading", { name: /^Projects/ });
  await projects.getByRole("button", { name: "New project" }).click();
  await expect.element(page.getByRole("dialog", { name: "New Project" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(sidebar.getByRole("button", { name: "New chat" })).toBeVisible();
});

it("keeps new session and Peek accessible beside the project menu at 256px", async () => {
  await themedViewport(1280, 800, "light");
  mountProjects();

  expect(get("#workspace-sidebar").offsetWidth).toBe(256);

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const currentHeader = get('[data-focus-project="p1"] .ws-group-header');
  const projectAction = sidebar.getByRole("button", { name: "New project", exact: true });
  await expect.element(projectAction).toBeVisible();
  expect(sidebar.getByRole("button", { name: "New session", exact: true }).elements()).toHaveLength(
    0,
  );
  const avatar = get('[data-focus-project="p1"] .agent-stack');
  const avatarRightBefore = avatar.offsetLeft + avatar.offsetWidth;
  await sidebar.getByText("yaat", { exact: true }).hover();

  const toggle = sidebar.getByTitle("Actions for yaat");
  await expect.element(toggle).toBeVisible();
  await expect.element(sidebar.getByTitle("New session in yaat")).toBeVisible();
  expect(currentHeader.querySelector('[aria-label="Delete project"]')).toBeNull();
  await toggle.click();
  await expect
    .element(page.getByRole("button", { name: "Archive project and sessions" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Delete project", exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(toggle).toHaveFocus();

  // Avatar stays anchored at the right edge; project title stays clearly readable.
  expect(avatar.offsetLeft + avatar.offsetWidth).toBe(avatarRightBefore);
  expect(box('[data-focus-project="p1"] .ws-group-label').width).toBeGreaterThan(20);

  // Other project row swaps out its status count for direct inline actions on hover.
  const otherHeader = get('[data-focus-project="p2"] .ws-group-header');
  const otherStatus = otherHeader.querySelector<HTMLElement>(".ws-group-status")!;
  expect(getComputedStyle(otherStatus).display).not.toBe("none");

  await sidebar.getByText("other-proj", { exact: true }).hover();
  expect(getComputedStyle(otherStatus).display).toBe("none");
  await expect.element(sidebar.getByTitle("Actions for other-proj")).toBeVisible();
  await expect.element(sidebar.getByTitle("New session in other-proj")).toBeVisible();
  await expect
    .element(sidebar.getByRole("button", { name: "Peek other-proj", exact: true }))
    .toBeVisible();

  // Direct single click on New session opens the new-session dialog without an intermediate menu.
  await sidebar.getByTitle("New session in other-proj").click();
  const dialog = page.getByRole("dialog", { name: "New Session" });
  await expect.element(dialog).toBeVisible();
  await expect
    .element(dialog.getByRole("combobox", { name: "Directory path" }))
    .toHaveValue("/repo/other");
});

it("deletes a sealed project through its lead without offering session deletion", async () => {
  await themedViewport(1280, 800, "light");
  const lead = workspace("lead", {
    agents: [agent("a")],
    projectLink: { projectId: "p1", role: "lead" },
  });
  const worker = workspace("worker", { projectLink: { projectId: "p1", role: "worker" } });
  const sealed = project("p1", { name: "History", status: "sealed" });
  const { sock } = mountSocketApp(lead.id, initFrame([lead, worker], { projects: [sealed] }));
  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  await sidebar.getByText("History", { exact: true }).hover();
  await sidebar.getByTitle("Actions for History").click();
  const menu = page.getByRole("region", { name: "Actions for History" });
  await expect.element(menu).toBeVisible();
  expect(menu.getByRole("button", { name: "Delete session" }).elements()).toHaveLength(0);
  await menu.getByRole("button", { name: "Delete project", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Delete project History?" });
  await expect.element(confirm).toBeVisible();
  expect(sock.frames("delete_project", "delete_workspace")).toEqual([]);
  await confirm.getByRole("button", { name: "Delete project", exact: true }).click();
  expect(sock.frames("delete_project", "delete_workspace")).toEqual([
    { type: "delete_project", projectId: "p1" },
  ]);
});

it("keeps direct project actions usable at minimum 200px desktop sidebar width by yielding branch text", async () => {
  await themedViewport(1280, 800, "light");
  mountProjects(200);

  expect(get("#workspace-sidebar").offsetWidth).toBe(200);

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const currentHeader = get('[data-focus-project="p1"] .ws-group-header');
  const branch = currentHeader.querySelector<HTMLElement>(".ws-group-branch")!;
  expect(getComputedStyle(branch).display).not.toBe("none");

  await sidebar.getByText("yaat", { exact: true }).hover();
  expect(getComputedStyle(branch).display).toBe("none");
  await expect.element(sidebar.getByTitle("Actions for yaat")).toBeVisible();
  await expect.element(sidebar.getByTitle("New session in yaat")).toBeVisible();
  await sidebar.getByTitle("Actions for yaat").click();
  await expect
    .element(page.getByRole("button", { name: "Archive project and sessions" }))
    .toBeVisible();
  expect(box('[data-focus-project="p1"] .ws-group-label').width).toBeGreaterThan(20);
});

it("dismisses a chat deletion when the same session becomes a project lead", async () => {
  await themedViewport(1280, 800, "light");
  const chat = workspace("Research", { agents: [agent("writer")] });
  const { sock } = mountSocketApp(chat.id, initFrame([chat]));
  await page.getByText("Research", { exact: true }).first().hover();
  await page.getByTitle("Actions for Research").click();
  await page.getByRole("button", { name: "Delete chat", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Delete Research?" });
  await expect.element(confirmation).toBeVisible();
  const lead = workspace(chat.id, { ...chat, projectLink: { role: "lead", projectId: "p" } });
  socketReceiver(sock).receive(
    initFrame([lead], { projects: [project("p", { leadWorkspaceId: lead.id })] }),
  );
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(sock.frames("delete_workspace", "delete_project")).toEqual([]);
});

it("confirms chat promotion in an anchored popover beside the sidebar before sending promote_chat", async () => {
  await themedViewport(1280, 800, "light");
  const { sock } = mountProjects();
  const sidebar = page.elementLocator(get("#workspace-sidebar"));

  await sidebar.getByText("gj75 gj76 check", { exact: true }).hover();
  const trigger = sidebar.getByTitle("Actions for gj75 gj76 check");
  const promote = page.getByRole("button", { name: "Promote to project…" });
  await expect.element(trigger).toBeVisible();
  await trigger.click();
  await promote.click();

  // Clicking Promote does NOT immediately fire promote_chat; it opens an anchored popover right of the sidebar.
  expect(sock.frames("promote_chat")).toHaveLength(0);
  const dialog = page.getByRole("dialog", { name: "Promote gj75 gj76 check to project" });
  await expect.element(dialog).toBeVisible();
  await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  expect(document.activeElement?.textContent).toBe("Cancel");
  expect(dialog.getByRole("combobox").elements()).toHaveLength(0);

  const sidebarRect = box("#workspace-sidebar");
  const popoverRect = box(".promote-popover");
  const triggerRect = box(trigger.element());
  expect(popoverRect.left).toBeGreaterThanOrEqual(sidebarRect.right);
  expect(Math.abs(popoverRect.top - triggerRect.top)).toBeLessThan(80);

  // Escape dismisses without promoting and restores focus to the trigger.
  await userEvent.keyboard("{Escape}");
  expect(dialog.elements()).toHaveLength(0);
  expect(sock.frames("promote_chat")).toHaveLength(0);
  await expect.element(trigger).toHaveFocus();

  // Reopen and confirm via the Promote button; sends promote_chat once without selecting the chat row.
  await trigger.click();
  await promote.click();
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Promote", exact: true }).click();
  expect(dialog.elements()).toHaveLength(0);
  expect(sock.frames("promote_chat")).toEqual([{ type: "promote_chat", workspaceId: "ws-chat-1" }]);
  expect(localStorage.getItem("activeWsId")).toBe("ws-lead-1");
});

it.each([true, false])(
  "promotes a multi-agent Chat with a primary picker (has default: %s)",
  async (hasDefault) => {
    await themedViewport(1280, 800, "light");
    const { sock } = mountProjects(undefined, [
      agent("a5", { name: "Laffey", isDefault: false }),
      agent("a6", { name: "Ayanami", isDefault: hasDefault }),
      agent("a7", { name: "Javelin", isDefault: false }),
    ]);
    const sidebar = page.elementLocator(get("#workspace-sidebar"));
    await sidebar.getByText("gj75 gj76 check", { exact: true }).hover();
    await sidebar.getByTitle("Actions for gj75 gj76 check").click();
    await page.getByRole("button", { name: "Promote to project…" }).click();
    const dialog = page.getByRole("dialog", { name: "Promote gj75 gj76 check to project" });
    const picker = dialog.getByRole("combobox", { name: "Primary Lead" });
    await expect.element(picker).toHaveValue(hasDefault ? "a6" : "a5");
    await expect.element(picker).toHaveFocus();
    await expect.element(dialog.getByText(/This can’t be undone/)).toBeVisible();
    if (hasDefault) await picker.selectOptions("a7");
    expect(sock.frames("promote_chat")).toHaveLength(0);
    await dialog.getByRole("button", { name: "Promote", exact: true }).click();
    expect(sock.frames("promote_chat")).toEqual([
      {
        type: "promote_chat",
        workspaceId: "ws-chat-1",
        primaryAgentId: hasDefault ? "a7" : "a5",
      },
    ]);
  },
);

it("maps avatar rings cleanly, hides idle avatars, peeks idle rows via eye, and splits failure ack vs dismiss", async () => {
  await themedViewport(1280, 800, "light");
  const idleChat = workspace("ws-idle", {
    name: "Idle chat",
    project: "scratch",
    cwd: "/tmp/idle",
    agents: [agent("a-idle", { name: "IdleAgent", isDefault: true })],
    lastMessageAt: 100,
  });
  const unreadChat = workspace("ws-unread", {
    name: "Unread chat",
    project: "scratch",
    cwd: "/tmp/unread",
    agents: [agent("a-unread", { name: "UnreadAgent", isDefault: true })],
    unread: 2,
    lastMessageAt: 200,
  });
  const workingChat = workspace("ws-work", {
    name: "Working chat",
    project: "scratch",
    cwd: "/tmp/work",
    agents: [agent("a-work", { name: "WorkAgent", isDefault: true, busy: true, state: "working" })],
    lastMessageAt: 300,
  });
  const waitingChat = workspace("ws-wait", {
    name: "Subagent wait",
    project: "scratch",
    cwd: "/tmp/wait",
    agents: [
      agent("a-wait", { name: "WaitAgent", isDefault: true, busy: false, state: "waiting" }),
    ],
    lastMessageAt: 400,
  });
  const retryChat = workspace("ws-retry", {
    name: "Retrying chat",
    project: "scratch",
    cwd: "/tmp/retry",
    agents: [
      agent("a-retry", {
        name: "RetryAgent",
        isDefault: true,
        busy: true,
        state: "working",
        retryLabel: "Retrying in 10s (2/5)",
      }),
    ],
    lastMessageAt: 500,
  });
  const failedChat = workspace("ws-fail", {
    name: "Failed chat",
    project: "scratch",
    cwd: "/tmp/fail",
    agents: [agent("a-fail", { name: "FailAgent", isDefault: true })],
    hasTerminalFailure: true,
    lastResult: "failed",
    lastMessageAt: 600,
  });
  const asideParent = workspace("ws-aside-parent", {
    name: "Aside host",
    project: "scratch",
    cwd: "/tmp/aside",
    agents: [agent("a-parent", { name: "ParentAgent", isDefault: true })],
    lastMessageAt: 700,
  });
  const liveAside = workspace("ws-aside-1", {
    name: "Aside review",
    project: "scratch",
    cwd: "/tmp/aside",
    agents: [agent("a-adv", { name: "Advisor", isDefault: true, busy: true, state: "working" })],
    aside: {
      parentWorkspaceId: "ws-aside-parent",
      anchorMessageId: "m0",
      anchor: { messageId: "m0", author: "ParentAgent", content: "Check ring design" },
      advisors: {},
      turnCount: 1,
      latestPreview: "",
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
    lastMessageAt: 750,
  });

  const { sock } = mountSocketApp(
    idleChat.id,
    initFrame(
      [idleChat, unreadChat, workingChat, waitingChat, retryChat, failedChat, asideParent],
      { asides: [liveAside] },
    ),
  );
  const rx = socketReceiver(sock);
  rx.historyPage(idleChat.id, [
    message("u1", { kind: "user", content: "Summarize the sidebar changes", timestamp: 90 }),
    message("r1", {
      kind: "agent",
      agentId: "a-idle",
      content: "All sidebar rings now follow severity order.",
      timestamp: 100,
      replyTo: "u1",
    }),
  ]);

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const rowOf = (name: string) =>
    [...document.querySelectorAll<HTMLElement>(".task-item")].find((el) =>
      el.textContent?.includes(name),
    )!;

  // Idle & read chat shows NO avatar, while desktop hover reveals an eye Peek trigger.
  expect(rowOf("Idle chat").querySelector(".agent-stack")).toBeNull();
  await sidebar.getByText("Idle chat", { exact: true }).hover();
  const peekBtn = sidebar.getByRole("button", { name: "Peek Idle chat" });
  await expect.element(peekBtn).toBeVisible();
  await peekBtn.click();
  const peekRegion = page.getByRole("region", { name: "Peek Idle chat" });
  await expect.element(peekRegion).toBeVisible();
  await expect
    .poll(() => peekRegion.element().textContent)
    .toContain("Summarize the sidebar changes");
  expect(peekRegion.element().textContent).toContain(
    "All sidebar rings now follow severity order.",
  );
  await userEvent.keyboard("{Escape}");

  // Verify exact ring classes across every state:
  expect(rowOf("Unread chat").querySelector(".ring-unread")).not.toBeNull();
  expect(rowOf("Working chat").querySelector(".ring-working")).not.toBeNull();
  expect(rowOf("Subagent wait").querySelector(".ring-subagent")).not.toBeNull();
  expect(rowOf("Aside host").querySelector(".ring-subagent")).not.toBeNull();
  expect(rowOf("Retrying chat").querySelector(".ring-warn")).not.toBeNull();
  expect(rowOf("Failed chat").querySelector(".ring-error")).not.toBeNull();

  // Needs you shows Failed chat; visiting Failed chat clears Needs you while keeping the red ring.
  await expect.element(sidebar.getByRole("button", { name: /Needs you/ })).toBeVisible();
  await sidebar.getByText("Failed chat", { exact: true }).click();
  await expect.poll(() => document.querySelector(".needs-trigger")).toBeNull();
  expect(rowOf("Failed chat").querySelector(".ring-error")).not.toBeNull();

  // Advancing lastMessageAt while hasTerminalFailure stays true must NOT re-surface Needs you.
  rx.receive({
    type: "workspace_updated",
    workspace: { ...failedChat, lastMessageAt: 850, hasTerminalFailure: true },
  });
  expect(document.querySelector(".needs-trigger")).toBeNull();
  expect(rowOf("Failed chat").querySelector(".ring-error")).not.toBeNull();

  // Clearing failure then failing anew creates a new failure occurrence; clicking × Dismiss clears BOTH Needs you and red ring.
  rx.receive({
    type: "workspace_updated",
    workspace: { ...failedChat, lastMessageAt: 880, hasTerminalFailure: false },
  });
  rx.receive({
    type: "workspace_updated",
    workspace: { ...failedChat, lastMessageAt: 900, hasTerminalFailure: true },
  });
  const needsTrigger = sidebar.getByRole("button", { name: /Needs you/ });
  await expect.element(needsTrigger).toBeVisible();
  await needsTrigger.click();
  await page.getByRole("button", { name: "Dismiss Failed chat" }).click();
  await expect.poll(() => document.querySelector(".needs-trigger")).toBeNull();
  expect(rowOf("Failed chat").querySelector(".ring-error")).toBeNull();

  // Dismissing a failed child Aside after parent activity advances clears both Needs you and the Aside red ring.
  rx.receive({
    type: "workspace_updated",
    workspace: {
      ...liveAside,
      agents: [agent("a-adv", { name: "Advisor", isDefault: true, busy: false, state: "idle" })],
      hasTerminalFailure: true,
      lastMessageAt: 910,
    },
  });
  rx.receive({
    type: "workspace_updated",
    workspace: { ...asideParent, lastMessageAt: 990 },
  });
  expect(rowOf("Aside host").querySelector(".ring-error")).not.toBeNull();
  await sidebar.getByRole("button", { name: /Needs you/ }).click();
  await page.getByRole("button", { name: "Dismiss Aside host" }).click();
  await expect.poll(() => document.querySelector(".needs-trigger")).toBeNull();
  expect(rowOf("Aside host").querySelector(".ring-error")).toBeNull();
});

it("previews the last speaker of cold sessions without requesting history", async () => {
  await themedViewport(1280, 800, "light");
  const agents = [agent("a", { name: "Lead" }), agent("b", { name: "Perseus", isDefault: false })];
  const question = message("u", { kind: "user", agentId: null, content: "Review the menu" });
  const reply = message("r", { agentId: "b", content: "Menu reviewed.", replyTo: question.id });
  const latest = message("next", { kind: "user", agentId: null, content: "And the sidebar?" });
  const active = workspace("active", { agents: [agent("other")] });
  const replied = workspace("Reviewed", { agents, ...summarizeSessionPreview([question, reply]) });
  const asked = workspace("Follow-up", {
    agents,
    ...summarizeSessionPreview([question, reply, latest]),
  });
  const { sock } = mountSocketApp(active.id, initFrame([active, replied, asked]));
  const open = async (name: string) => {
    await page.getByText(name, { exact: true }).hover();
    await page.getByRole("button", { name: "Peek " + name, exact: true }).click();
    return page.getByRole("region", { name: "Peek " + name });
  };
  const answered = await open("Reviewed");
  await expect.element(answered.getByText("Perseus", { exact: true })).toBeVisible();
  await expect.element(answered.getByText("Review the menu")).toBeVisible();
  await expect.element(answered.getByText("Menu reviewed.")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  const waiting = await open("Follow-up");
  await expect.element(waiting.getByText("You", { exact: true })).toBeVisible();
  await expect.element(waiting.getByText("And the sidebar?")).toBeVisible();
  expect(waiting.element().textContent).not.toContain("Menu reviewed.");
  expect(
    sock
      .frames("load_messages")
      .filter((f) => f.workspaceId === replied.id || f.workspaceId === asked.id),
  ).toHaveLength(0);
});

it("keeps live prompts attributed after reconnect and follows the next streamed reply", async () => {
  await themedViewport(1280, 800, "light");
  const question = message("user", {
    kind: "user",
    agentId: null,
    to: "worker",
    content: "Check the panel",
  });
  const turn = message("reply", {
    agentId: "worker",
    status: "streaming",
    replyTo: question.id,
    content: "",
  });
  const tail = [question, turn];
  const active = workspace("active", { agents: [agent("other")] });
  const room = workspace("Live", {
    agents: [
      agent("worker", {
        name: "Perseus",
        busy: true,
        state: "working",
        turnProgress: summarizeTurnProgress(tail, "worker"),
      }),
    ],
    ...summarizeSessionPreview(tail),
  });
  const { sock } = mountSocketApp(active.id, initFrame([active, room]));
  await page.getByRole("button", { name: "Agents in Live" }).click();
  const peek = page.getByRole("region", { name: "Agents in Live" });
  await expect.element(peek.getByText("Check the panel", { exact: true })).toBeVisible();
  expect.soft(peek.element().textContent).toContain("You");
  await expect
    .poll(() => sock.frames("load_messages").some((f) => f.workspaceId === room.id))
    .toBe(true);
  // The first request can be lost before the server sends the live page.
  act(() => {
    sock.drop();
    window.dispatchEvent(new Event("online"));
  });
  const next = FakeSocket.instances.at(-1)!;
  expect(next).not.toBe(sock);
  act(() => {
    next.open();
    next.receive(initFrame([active, room]));
  });
  await expect.element(peek.getByText("Check the panel", { exact: true })).toBeVisible();
  await expect
    .poll(() => next.frames("load_messages").map((f) => f.workspaceId))
    .toContain(room.id);
  const rx = socketReceiver(next, room.id);
  rx.historyPage(room.id, tail);
  rx.streamText(turn.id, "The panel is ready.");
  await expect.element(peek.getByText("The panel is ready.")).toBeVisible();
  expect(peek.element().textContent).toContain("Check the panel");
});

it("keeps a missed schedule with its owner when another agent replied last", async () => {
  await themedViewport(1280, 800, "light");
  const room = workspace("Reminders", {
    agents: [agent("a", { name: "Lead" }), agent("b", { name: "Perseus", isDefault: false })],
    ...summarizeSessionPreview([message("last", { agentId: "b", content: "Menu reviewed." })]),
    schedules: [
      {
        id: "s",
        workspaceId: "Reminders",
        agentId: "a",
        text: "Check reports",
        trigger: { kind: "once", runAt: 1000 },
        createdAt: 500,
        createdBy: "user",
        status: "missed",
        triggerId: "t",
      },
    ],
  });
  mountSocketApp(room.id, initFrame([room]));
  await page.getByRole("button", { name: "Agents in Reminders" }).click();
  const peek = page.getByRole("region", { name: "Agents in Reminders" });
  await expect.element(peek.getByText("Missed: Check reports")).toBeVisible();
  expect(peek.element().textContent).toContain("Lead");
  expect(peek.element().textContent).not.toContain("Menu reviewed.");
});

it("shows the actual sender once in Peek until the agent writes a reply", async () => {
  await themedViewport(1280, 800, "light");
  const ws = workspace("room", {
    name: "Routing",
    agents: [
      agent("worker", { name: "Shorekeeper", busy: true, state: "working" }),
      agent("other", { name: "Ayanami", isDefault: false }),
    ],
  });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  const rx = socketReceiver(sock);
  const task = message("task", {
    kind: "user",
    agentId: null,
    to: "worker",
    timestamp: 1,
    from: { role: "lead", name: "Project", workspaceId: "lead" },
    content:
      "Work on topic branch feat/recipient-routing-ux. Keep changes strictly to the frontend and preserve message history contracts.",
  });
  const turn = message("turn", {
    agentId: "worker",
    status: "streaming",
    content: "",
    timestamp: 2,
    replyTo: task.id,
  });
  rx.historyPage(ws.id, [task, turn]);
  await page.getByRole("button", { name: "Agents in Routing" }).click();
  const peek = page.getByRole("region", { name: "Agents in Routing" });
  await expect.element(peek.getByText(/Work on topic branch/).first()).toBeVisible();
  expect.soft(peek.element().textContent).toContain("Lead");
  expect.soft(peek.element().textContent).not.toContain("You");
  expect.soft(peek.element().textContent?.match(/Work on topic branch/g)).toHaveLength(1);
  rx.historyPage(ws.id, [
    task,
    { ...turn, content: "Checked the composer." },
    message("another", {
      kind: "user",
      agentId: null,
      to: "other",
      content: "Other agent request",
      timestamp: 3,
    }),
  ]);
  await expect.element(peek.getByText("Checked the composer.")).toBeVisible();
  expect(peek.element().textContent).not.toContain("Other agent request");
  expect(peek.element().textContent).toContain("Work on topic branch");
});

it("caps crowded project Peek to 3 entries with Show more and updates live on mobile long-press Peek", async () => {
  await themedViewport(390, 844, "dark");
  await emulateTouch(true);
  const lead1 = workspace("ws-lead-1", {
    name: "yaat · lead",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a1", { name: "Lead", isDefault: true })],
    projectLink: { projectId: "p1", role: "lead" },
  });
  const idleChat = workspace("ws-longpress", {
    name: "Cold idle chat",
    project: "scratch",
    cwd: "/tmp/cold",
    agents: [agent("a-cold", { name: "ColdAgent", isDefault: true })],
    messagesLoaded: false,
    lastMessageAt: 50,
  });
  const lead2 = workspace("ws-lead-2", {
    name: "busy · lead",
    project: "busy-proj",
    cwd: "/repo/busy",
    agents: [agent("b0", { name: "B0", isDefault: true, busy: true, state: "working" })],
    projectLink: { projectId: "p2", role: "lead" },
    lastMessageAt: 100,
  });
  const workers = Array.from({ length: 5 }, (_, i) =>
    workspace(`ws-b-${i + 1}`, {
      name: `Task ${i + 1}`,
      project: "busy-proj",
      cwd: "/repo/busy",
      agents: [
        agent(`b${i + 1}`, {
          name: `Agent ${i + 1}`,
          isDefault: true,
          busy: true,
          state: "working",
        }),
      ],
      projectLink: { projectId: "p2", role: "worker" },
      lastMessageAt: 200 + i * 10,
    }),
  );
  // Four merged Asides of the same model on one session must still cap at 3 clickable entries.
  const multiAsideChat = workspace("ws-multi-aside", {
    name: "Multi aside",
    project: "scratch",
    cwd: "/tmp/multi",
    agents: [agent("a-m", { name: "Host", isDefault: true })],
    lastMessageAt: 150,
  });
  const mergedAsides = Array.from({ length: 4 }, (_, i) =>
    workspace(`ws-ma-${i}`, {
      name: `Aside ${i + 1}`,
      project: "scratch",
      cwd: "/tmp/multi",
      agents: [
        agent(`adv-${i}`, { name: "SameAdv", isDefault: true, busy: true, state: "working" }),
      ],
      aside: {
        parentWorkspaceId: "ws-multi-aside",
        anchorMessageId: `m${i}`,
        anchor: { messageId: `m${i}`, author: "Host", content: `Topic ${i + 1}` },
        advisors: {},
        turnCount: 1,
        latestPreview: "",
        lastReplyByAdvisor: {},
        lastReplyByModel: {},
      },
      lastMessageAt: 200 + i,
    }),
  );
  const projects = [
    project("p1", { name: "yaat", root: "/repo/yaat" }),
    project("p2", { name: "busy-proj", root: "/repo/busy" }),
  ];
  const { sock } = mountSocketApp(
    lead1.id,
    initFrame([lead1, idleChat, multiAsideChat, lead2, ...workers], {
      projects,
      asides: mergedAsides,
    }),
  );
  const rx = socketReceiver(sock);

  await userEvent.keyboard("{Control>}b{/Control}");
  const sidebar = page.elementLocator(get("#workspace-sidebar"));

  // Three visible portraits share the same six destinations as the full Peek.
  const crowded = sidebar.getByRole("button", { name: "Agents in busy-proj" });
  expect(crowded.element().querySelectorAll(".agent-avatar")).toHaveLength(3);
  expect(crowded.element().children).toHaveLength(3);
  await crowded.click();
  const projectPeek = page.getByRole("region", { name: "Agents in busy-proj" });
  await projectPeek.getByRole("button", { name: "Show 3 more" }).click();
  expect(
    get(".activity-popover:popover-open").querySelectorAll(".activity-agent > button"),
  ).toHaveLength(6);
  await userEvent.keyboard("{Escape}");

  // Merged 4-Aside portrait still caps visible destination buttons at 3 + "Show 1 more".
  await sidebar.getByRole("button", { name: "Agents in Multi aside" }).click();
  const multiPopover = get(".activity-popover:popover-open");
  expect(multiPopover.querySelectorAll(".activity-agent > button")).toHaveLength(3);
  await page.getByRole("button", { name: "Show 1 more" }).click();
  expect(multiPopover.querySelectorAll(".activity-agent > button")).toHaveLength(4);
  await userEvent.keyboard("{Escape}");

  // Real touch long-press on an unloaded idle chat opens the mobile Peek sheet and populates live when history arrives.
  const coldRow = [...document.querySelectorAll<HTMLElement>(".task-item")].find((el) =>
    el.textContent?.includes("Cold idle chat"),
  )!;
  const rect = box(coldRow);
  const frame = window.frameElement!.getBoundingClientRect();
  const x = frame.x + ((rect.left + rect.right) / 2) * (frame.width / innerWidth);
  const y = frame.y + ((rect.top + rect.bottom) / 2) * (frame.height / innerHeight);
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y }],
  });
  await expect.poll(() => document.querySelector(".mobile-peek-sheet:popover-open")).not.toBeNull();
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

  await expect
    .poll(() => sock.frames("load_messages").some((f) => f.workspaceId === "ws-longpress"))
    .toBe(true);
  rx.historyPage("ws-longpress", [
    message("cu1", { kind: "user", content: "Check cold long-press prompt", timestamp: 40 }),
    message("cr1", {
      kind: "agent",
      agentId: "a-cold",
      content: "Cold long-press reply loaded live.",
      timestamp: 50,
      replyTo: "cu1",
    }),
  ]);
  await expect
    .poll(() => get(".mobile-peek-sheet").textContent)
    .toContain("Cold long-press reply loaded live.");
  expect(get(".mobile-peek-sheet").textContent).toContain("Check cold long-press prompt");
});

it("keeps isolated, unreported, and combined worker role icons visible in narrow 216px sidebar and Agents panel", async () => {
  const ISOLATED_LABEL =
    "Isolated — sees only its own task: none of the board, notes, issues or other sessions";
  const UNREPORTED_LABEL = "Not reporting to lead";
  const COMBINED_LABEL = "Isolated and not reporting to lead — sees only its own task";

  await themedViewport(1280, 800, "dark");
  localStorage.setItem("sidebarWidth", "216");

  const lead = workspace("ws-role-lead", {
    name: "Coordinator",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-lead", { name: "Lead", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "lead" },
  });
  const normal = workspace("ws-role-normal", {
    name: "Normal worker",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-normal", { name: "Worker", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker" },
  });
  const isolated = workspace("ws-role-iso", {
    name: "Isolated worker",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-iso", { name: "Iso", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker", isolated: true },
  });
  const unreported = workspace("ws-role-unrep", {
    name: "Unreported worker",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-unrep", { name: "Own", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker", unreported: true },
  });
  const combined = workspace("ws-role-both", {
    name: "Isolated private",
    project: "yaat",
    cwd: "/repo/yaat",
    agents: [agent("a-both", { name: "Both", isDefault: true })],
    projectLink: { projectId: "p-roles", role: "worker", isolated: true, unreported: true },
  });
  const proj = project("p-roles", { name: "yaat", root: "/repo/yaat" });

  mountSocketApp(
    lead.id,
    initFrame([lead, normal, isolated, unreported, combined], { projects: [proj] }),
  );

  // Confirm sidebar is strictly inside @container sidebar (max-width: 228px).
  expect(get("#workspace-sidebar").offsetWidth).toBe(216);

  const sidebar = page.elementLocator(get("#workspace-sidebar"));
  const normalRow = [...document.querySelectorAll<HTMLElement>(".task-item")].find((el) =>
    el.textContent?.includes("Normal worker"),
  )!;
  expect(normalRow.querySelector(".task-role-tag")).toBeNull();

  for (const label of [ISOLATED_LABEL, UNREPORTED_LABEL, COMBINED_LABEL]) {
    const icon = sidebar.getByRole("img", { name: label });
    await expect.element(icon).toBeVisible();
  }
  expect(sidebar.getByText("isolated", { exact: true }).query()).toBeNull();

  // Agents panel overview shows Lead text unchanged, normal blank, and all 3 icons.
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  const panel = page.getByRole("dialog", { name: "Agents" });
  const leadRegion = panel.getByRole("region", { name: "Coordinator" });
  await expect.element(leadRegion.getByText("lead", { exact: true })).toBeVisible();
  expect(
    panel.getByRole("region", { name: "Normal worker" }).element().querySelector(".task-role-tag"),
  ).toBeNull();
  for (const label of [ISOLATED_LABEL, UNREPORTED_LABEL, COMBINED_LABEL]) {
    await expect.element(panel.getByRole("img", { name: label })).toBeVisible();
  }

  // Opening a worker detail shows its role icon inside .ap-header-actions.
  await sidebar.getByText("Isolated private", { exact: true }).click();
  await page.getByRole("button", { name: "Agents and sessions" }).click();
  const detailPanel = page.getByRole("dialog", { name: "Agents" });
  await expect.element(detailPanel.getByRole("img", { name: COMBINED_LABEL })).toBeVisible();
  expect(get(".ap-header-actions .task-role-icon")).not.toBeNull();
});
