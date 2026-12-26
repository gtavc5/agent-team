import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { Workspace } from "../../src/domain/client";
import { initFrame, searchReply } from "../fakeSocket";
import {
  button,
  cleanupSocketApp,
  emulateTouch,
  get,
  hover,
  mountSocketApp,
  socketReceiver,
  tapCenter,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import {
  agent,
  message,
  mobileAttention,
  project,
  quotaReading,
  systemStatusFixture,
  workspace,
} from "../helpers/fixtures";
import { stubHealth } from "../helpers/sidebar";
import "../../src/styles.css";

const team = project("team");
const teamAgent = agent("team-agent");
const search = () => page.getByPlaceholder("Search messages…");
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

async function openDrawerByTouch() {
  await expect.poll(() => document.querySelector(".sidebar-overlay")).toBeNull();
  await tapCenter(get(".mobile-menu-btn"), true);
  await expect.poll(() => get(".sidebar").classList.contains("sidebar-open")).toBe(true);
}

let touch = false;
beforeEach(() => {
  stubHealth();
});
afterEach(async () => {
  cleanupSocketApp();
  if (touch) await emulateTouch(false);
  touch = false;
});

it("exposes quota refresh, system status, and offline state in the sidebar", async () => {
  const theme = "light";
  await themedViewport(1280, 800, theme);
  vi.stubGlobal("yaatTheme", { get: () => theme, subscribe: () => () => {}, toggle: () => {} });
  const lead = teamSession("lead");
  const { receive, sock } = mountTeam(lead.id, [lead]);
  const quota = quotaReading(Date.now());
  quota.rows[0].windows.push({ label: "weekly", usedPct: 95 });
  receive({ type: "quota_snapshot", quota });
  receive({ type: "system_status", ...systemStatusFixture });
  await button("Debug tools").click();
  expect(button("Quota").element().textContent?.trim()).toBe("5");
  await button("Quota").click();
  await expect.element(page.getByText("60%", { exact: true })).toBeVisible();
  await expect.element(page.getByText("5%", { exact: true })).toBeVisible();
  await button("Refresh quota").click();
  expect(sock.frames("refresh_quota")).toContainEqual({ type: "refresh_quota", force: true });
  receive({ type: "quota_snapshot", quota: { ...quota, refreshing: true } });
  await expect.element(button("Refreshing…")).toBeDisabled();
  await button("Close quota").click();
  await expect.element(page.getByRole("progressbar", { name: "CPU" })).toBeVisible();
  await expect.element(page.getByRole("progressbar", { name: "Mem" })).toBeVisible();
  expect(get(".system-status-grid select")).toBeNull();

  sock.drop();
  await expect.poll(() => get(".sidebar-title").textContent).toBe("offline");
});

it("converges the live failure and unread badges with a fresh sidebar after resume", async () => {
  await page.viewport(1280, 800);
  const lead = teamSession("lead");
  const failed = teamSession("Resumed", { lastResult: "failed", unread: 0 });
  const unread = teamSession("Unread", { unread: 1, lastResult: "done" });
  const live = mountTeam(lead.id, [lead, failed, unread]);
  const badge = (name: string) => row(name)?.querySelector(".session-attention")?.textContent;
  const running = () => row(failed.name)?.querySelector(".task-status.running");

  expect(badge(failed.name)).toBe("Failed");
  expect(get(".ws-group-attention")).toBeNull();
  live.receive({
    type: "agent_busy",
    workspaceId: failed.id,
    agentId: teamAgent.id,
    streamAt: Date.now(),
  });
  expect(running()).toBeTruthy();
  expect(badge(failed.name)).toBeUndefined();
  live.receive({ type: "workspace_attention", workspaceId: failed.id, unread: 0 });
  live.receive({ type: "agent_idle", workspaceId: failed.id, agentId: teamAgent.id });

  const expectOnlyUnread = () => {
    expect(row(failed.name)).toBeTruthy();
    expect(running()).toBeNull();
    expect(badge(failed.name)).toBeUndefined();
    expect(badge(unread.name)).toBe("1");
    expect(get(".ws-group-attention")).toBeNull();
  };
  expectOnlyUnread();
  live.view.unmount();
  document.getElementById("root")?.remove();
  mountTeam(lead.id, [lead, { ...failed, lastResult: undefined }, unread]);
  expectOnlyUnread();
});

it("aggregates folded group attention badges and archives projects", async () => {
  await themedViewport(1280, 800, "dark");
  const name = "batch-img-process";
  const retryLabel = "Retrying in 3s (1/3)";
  const lead = teamSession("lead", {
    agents: [{ ...teamAgent, busy: true, retryLabel }],
    git: { branch: "fix/sidebar-attention-clarity", dirty: 1, ahead: 0, behind: 0 },
  });
  const workers = [teamSession("first"), teamSession("second")];
  const folder = workspace("Loose session", { cwd: "/src/image-processing-tools", unread: 3 });
  const { receive, sock } = mountTeam(lead.id, [lead, ...workers, folder], [{ ...team, name }]);
  const header = get(".ws-group-header.active");
  const archive = get<HTMLButtonElement>(".ws-group-archive", header);
  expect(archive.getAttribute("aria-label")).toBe(`Archive ${name} with its sessions`);
  await button(`Fold ${name}`).click();
  expect(get(".ws-group-count", header).textContent).toBe("2");
  expect(get(".session-silence", header).textContent).toBe("Retrying (attempt 1)");
  const folderHeader = get(".ws-group-header:not(.ws-group-project)");
  const folderCue = () => get(".ws-group-attention", folderHeader);
  expect(folderCue().textContent).toBe("1 unread");

  const update = (ws: Workspace) => receive({ type: "workspace_updated", workspace: ws });
  update({ ...workers[1], unread: 1 });
  for (const [label, summary, fields] of [
    ["Failed", "1 failed, 1 unread", { lastResult: "failed" }],
    ["Your turn", "1 need you, 1 unread", { awaitsUser: true }],
    ["2 need you", "2 need you", { awaitsUser: true }],
  ] as const) {
    update({ ...workers[0], ...fields });
    if (label === "2 need you") update({ ...workers[1], awaitsUser: true });
    const badge = page.getByRole("status", { name: `${name}: ${summary}` }).element();
    expect([badge.textContent, badge.getAttribute("title")]).toEqual([label, summary]);
  }

  const toggle = button("Unfold image-processing-tools").element();
  get(".task-delete", header).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(toggle);
  await userEvent.keyboard("{Enter}");
  expect(folderCue()).toBeNull();
  expect(get(".session-attention", row(folder.name)).textContent).toBe("3");
  await userEvent.keyboard(" ");
  expect(folderCue().textContent).toBe("1 unread");

  fireEvent.click(archive);
  expect(sock.frames("archive_project")).toEqual([
    { type: "archive_project", projectId: team.id, archived: true },
  ]);
});

it("keeps the drawer badge through native mobile reading, peeking and resolving", async () => {
  await page.viewport(390, 844);
  touch = true;
  await emulateTouch(true);
  const consoleError = vi.spyOn(console, "error");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  localStorage.setItem("wsGroupOverrides", JSON.stringify({ "project:p1": false }));
  const { active, waiting, unread, workspaces, projects } = mobileAttention(Date.now());
  const { sock, receive, historyPage } = mountTeam(active.id, workspaces, projects);
  historyPage(active.id, [], { hasMore: false });

  const menu = () => get<HTMLButtonElement>(".mobile-menu-btn");
  const expectBadge = async (count: number) => {
    const name = count
      ? `Open workspace menu: ${count} background session${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} attention, 1 your turn${count === 2 ? ", 1 unread" : ""}`
      : "Open workspace menu: no background sessions need attention";
    await expect.poll(() => menu().getAttribute("aria-label")).toBe(name);
    const badge = menu().querySelector(".attention-badge");
    if (count) expect(badge?.textContent).toBe(String(count));
    else expect(badge).toBeNull();
  };
  const tapRow = async (name: string) => {
    await expect.poll(() => row(name)).toBeTruthy();
    await tapCenter(row(name)!, true);
  };

  await expectBadge(2);
  receive({ type: "workspace_seen", workspaceId: unread.id });
  await expectBadge(1);
  receive({ type: "workspace_updated", workspace: { ...waiting, awaitsUser: false } });
  await expectBadge(0);
  receive({ type: "workspace_updated", workspace: waiting });
  receive({ type: "workspace_attention", workspaceId: unread.id, unread: unread.unread });
  await expectBadge(2);

  await openDrawerByTouch();
  await expect
    .poll(() => menu().getAttribute("aria-label"))
    .toMatch(/^Close workspace menu: 2 background sessions/);
  receive({ type: "quota_snapshot", quota: quotaReading(Date.now()) });
  await expect.element(button("Quota")).toBeVisible();
  const unfold = button("Unfold Project");
  await expect.element(unfold).toHaveAttribute("aria-expanded", "false");
  expect(row(unread.name)).toBeUndefined();
  await expect
    .element(page.getByRole("status", { name: "Project: 1 need you, 1 unread" }))
    .toBeVisible();
  await tapCenter(unfold.element(), true);
  await tapRow(unread.name);
  historyPage(unread.id, [], { hasMore: false });
  const seen = { type: "mark_seen", workspaceId: unread.id };
  await expect.poll(() => sock.frames()).toContainEqual(seen);
  receive({ type: "workspace_seen", workspaceId: unread.id });
  await expectBadge(1);

  await openDrawerByTouch();
  await tapRow(waiting.name);
  await expectBadge(0);
  await openDrawerByTouch();
  expect(get(".session-attention", row(waiting.name))).toBeNull();
  await tapRow(active.name);
  await expectBadge(1);
  receive({ type: "workspace_updated", workspace: { ...waiting, lastResult: "failed" } });
  expect(menu().querySelector(".attention-badge-failed")).toBeTruthy();
  receive({ type: "workspace_updated", workspace: { ...waiting, awaitsUser: false } });
  await expectBadge(0);
  expect(consoleError).not.toHaveBeenCalled();
});

it("opens a collapsed group's session from search and opens Debug without stealing composer focus", async () => {
  await page.viewport(1280, 800);
  const lead = teamSession("lead");
  const worker = teamSession("Parser worker");
  const { sock, receive, historyPage } = mountTeam(lead.id, [lead, worker]);
  historyPage(lead.id, [], { hasMore: false });

  await button("Fold Project").click();
  expect(row(worker.name)).toBeUndefined();

  const query = "parser";
  const target = message("parser-hit", {
    content: "The parser regression is fixed.",
    agentId: teamAgent.id,
  });
  get(".chat-input").focus();
  await userEvent.click(get(".search-bar .icon"));
  expect(document.activeElement).toBe(search().element());
  await cdp().send("Input.imeSetComposition", { text: "par", selectionStart: 3, selectionEnd: 3 });
  await expect.element(search()).toHaveValue("par");
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(sock.frames("search")).toEqual([]);
  await cdp().send("Input.insertText", { text: query });
  await expect.poll(() => sock.frames("search")).toEqual([{ type: "search", query }]);
  receive(searchReply(query, worker, target));
  await page.getByText(target.content).click();
  await expect
    .poll(() => sock.frames())
    .toContainEqual(expect.objectContaining({ type: "load_messages", workspaceId: worker.id }));
  historyPage(worker.id, [target], { hasMore: false });
  await expect.element(search()).toHaveValue(query);
  await expect
    .poll(() => document.querySelector(".message-highlight")?.textContent)
    .toContain(target.content);
  await button("Clear search").click();
  await expect.element(search()).toHaveValue("");
  expect(document.querySelector(".search-results")).toBeNull();
  expect(row(worker.name)).toBeTruthy();

  const composer = get(".chat-input");
  composer.focus();
  const debug = button("Debug tools");
  await expect.element(debug).toHaveAttribute("aria-expanded", "false");
  await debug.click();
  await expect.element(debug).toHaveAttribute("aria-expanded", "true");
  await expect.element(button("Capture debug snapshot")).toBeVisible();
  expect(document.activeElement).toBe(composer);
});

it("shows the Quiet tooltip on focus and archives a selected session", async () => {
  await page.viewport(1280, 800);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const lead = teamSession("lead", {
    agents: [{ ...teamAgent, busy: true, lastStreamAt: now - 120_000 }],
  });
  const worker = teamSession("Worker session");
  const { sock } = mountTeam(lead.id, [lead, worker]);
  const header = get(".ws-group-project");
  const quiet = get(".session-silence-quiet", header);
  const controls = get(".ws-group-actions", header);

  get(".ws-group-toggle", header).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(quiet);
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toHaveTextContent("No new events for 120s");
  await userEvent.keyboard("{Escape}");
  await expect.element(tooltip).not.toBeInTheDocument();
  await userEvent.tab();
  await userEvent.tab();
  expect(document.activeElement).toBe(get(".ws-group-archive", controls));

  fireEvent.click(row(worker.name)!);
  fireEvent.click(get('[aria-label="Archive session"]', row(worker.name)));
  expect(sock.frames()).toContainEqual({ type: "archive_workspace", workspaceId: worker.id });
});

it("hides archive on busy sessions and expands archived projects and workers on the shelf", async () => {
  await themedViewport(1280, 800, "light");
  const lead = teamSession("lead");
  const worker = teamSession("worker", { awaitsUser: true });
  const archive = project("archived", {
    name: "Old project",
    archivedAt: Date.now(),
    leadWorkspaceId: "old",
  });
  const old = workspace("old", {
    projectLink: { projectId: archive.id, role: "lead" },
    archivedAt: Date.now(),
  });
  const queued = teamSession("Queued worker", { queued: true });
  const starting = teamSession("Starting worker", {
    agents: [{ ...teamAgent, busy: true, state: "idle" }],
  });
  const past = workspace("Saved worker", {
    archivedAt: old.archivedAt,
    projectLink: { projectId: archive.id, role: "worker" },
  });
  const { sock } = mountTeam(lead.id, [lead, worker, queued, starting, old, past], [team, archive]);
  const header = get(".ws-group-project");
  const shelf = get(".ws-archived-header");

  for (const busy of [queued, starting]) {
    await hover(row(busy.name)!);
    expect(row(busy.name)!.querySelector('[aria-label="Archive session"]')).toBeNull();
  }
  await hover(row(worker.name)!);
  fireEvent.click(get('[aria-label="Archive session"]', row(worker.name)));
  expect(sock.frames("archive_workspace")).toEqual([
    { type: "archive_workspace", workspaceId: worker.id },
  ]);
  expect(header.classList.contains("active")).toBe(true);

  fireEvent.click(shelf);
  await expect.element(page.getByText(archive.name, { exact: true })).toBeVisible();
  await page.getByText(archive.name, { exact: true }).click();
  expect(get(".ws-shelf .ws-group-project").classList.contains("active")).toBe(true);
  fireEvent.click(get(".ws-shelf .ws-archive-toggle"));
  expect(
    [...document.querySelectorAll(".ws-shelf .task-item-archived")].map(
      (item) => item.querySelector(".task-name-text .clip")?.textContent,
    ),
  ).toEqual([past.name]);
  fireEvent.click(row(past.name)!);
  expect(row(past.name)!.classList.contains("active")).toBe(true);
  fireEvent.click(get(".ws-shelf .ws-archive-toggle"));
  expect(row(past.name)).toBeUndefined();
  fireEvent.click(shelf);
  expect(document.querySelector(".ws-shelf .ws-group-project")).toBeNull();
});

it("keeps project and loose folder actions scoped while navigating the sidebar", async () => {
  await themedViewport(1280, 800, "light");
  const worker = teamSession("standalone worker");
  const folder = workspace("folder", { cwd: "/src/loose" });
  const old = workspace("dusty", { archivedAt: Date.now() });
  const { sock } = mountTeam(worker.id, [worker, folder, old]);
  const header = get(".ws-group-project");
  fireEvent.click(header);
  expect(row(worker.name)).toBeUndefined();
  const loose = get(".ws-group-header:not(.ws-group-project)");
  await hover(loose);
  fireEvent.click(get(".ws-group-add", loose));
  const input = page.getByRole("combobox", { name: "Directory path" });
  await expect.element(input).toHaveValue(folder.cwd);
  await userEvent.keyboard("{Escape}");
  expect(row(worker.name)).toBeUndefined();
  expect(localStorage.getItem("activeWsId")).toBe(worker.id);
  fireEvent.doubleClick(get(".ws-group-label", header));
  const rename = page.getByRole("textbox", { name: "Project name" });
  await userEvent.keyboard("{Escape}");
  await expect.element(rename).not.toBeInTheDocument();
  fireEvent.doubleClick(get(".ws-group-label", header));
  await rename.fill("  Team name  ");
  await userEvent.keyboard("{Enter}");
  expect(sock.frames("rename_project")).toEqual([
    { type: "rename_project", projectId: team.id, name: "Team name" },
  ]);
  expect(localStorage.getItem("activeWsId")).toBe(worker.id);
  const clear = page.getByTitle("Delete the archived workspaces that belong to no project");
  await expect.element(clear).not.toBeInTheDocument();
  fireEvent.click(get(".ws-archived .ws-archived-header"));
  await page.getByText(old.name, { exact: true }).click();
  await expect.poll(() => localStorage.getItem("activeWsId")).toBe(old.id);
  await clear.click();
  expect(sock.frames("purge_archived")).toHaveLength(0);
  await button("Delete all").click();
  expect(sock.frames("purge_archived")).toEqual([{ type: "purge_archived", projectId: null }]);
});

it("reveals the active loose archive on entry and respects an explicit fold", async () => {
  await themedViewport(1280, 800, "light");
  const old = workspace("Previous session", { archivedAt: 1 });
  const { receive } = mountTeam(old.id, [old]);
  expect(row(old.name)).toBeTruthy();
  fireEvent.click(get(".ws-archived-header"));
  receive({ type: "workspace_updated", workspace: { ...old, lastMessageAt: Date.now() } });
  expect(row(old.name)).toBeUndefined();
});

it("renders the browser bridge popover controls from Debug tools", async () => {
  const bridgePayload = {
    state: "waiting_for_approval",
    tabs: { state: "reload_required" },
    configured: true,
    port: 9223,
    transport: "socket",
    detail: "Approve remote debugging in Chrome.",
    connectCommand:
      "node ~/Downloads/yaat-browser-bridge-0123abcd.mjs --install --ssh devbox --remote-socket /Users/alice/.cache/yaat/cdp.sock",
    scriptPath: "api/browser-bridge/script",
    scriptFilename: "yaat-browser-bridge-0123abcd.mjs",
    checkedAt: "2026-12-22T05:00:00.000Z",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url === "api/browser-bridge/status") return Promise.resolve(Response.json(bridgePayload));
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ issues: [] }) });
    }),
  );
  await themedViewport(1280, 800, "light");
  const active = teamSession("bridge-room");
  mountTeam(active.id, [active]);
  await button("Debug tools").click();
  await button("Browser bridge").click();
  const popover = page.getByRole("region", { name: "Browser bridge" });
  await expect.element(page.getByText("Waiting for approval", { exact: true })).toBeVisible();
  const link = popover
    .getByRole("link", { name: "Download script" })
    .element() as HTMLAnchorElement;
  const install = popover.getByText(/^Install & start/).element();
  expect(link.compareDocumentPosition(install) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const command = popover.getByText(/^node ~\/Downloads\//).element().textContent;
  expect(link.download).toBe(bridgePayload.scriptFilename);
  expect(command).toContain(`~/Downloads/${link.download} --install`);
  await expect.element(page.getByText("Tabs · Reload required")).toBeVisible();
  bridgePayload.state = "connected";
  bridgePayload.tabs.state = "connected";
  bridgePayload.detail = "Chrome is connected.";
  await expect
    .element(popover.getByText("Connected", { exact: true }), { timeout: 4500 })
    .toBeVisible();
  await expect.element(popover.getByText("Tabs · Connected")).toBeVisible();
  await userEvent.keyboard("{Escape}");
});
