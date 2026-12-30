import { cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../src/styles.css";
import { boardProject, renderBoard, issue, issueModule } from "../helpers/board";
import { button, cleanupSocketApp, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { initFrame } from "../fakeSocket";
import type { WorkActivity } from "../../../shared/workspace-types";
import { objective, workspace, agent, project } from "../helpers/fixtures";

afterEach(cleanup);

it("keeps the phone search field focused when clearing a restored query", async () => {
  await page.viewport(402, 668);
  renderBoard(boardProject([objective("infra/codec")]));
  await page.getByRole("button", { name: "Search objectives" }).click();
  const search = page.getByRole("searchbox");
  await search.fill("codec");
  await page.getByRole("button", { name: /^Issues/ }).click();
  await page.getByRole("button", { name: "Objectives" }).click();
  await expect.element(search).toHaveValue("codec");
  await search.fill("");
  await expect.element(search).toHaveFocus();
});

it("offers unseal and confirmed project deletion from a sealed Board without exposing other edits", async () => {
  await page.viewport(1280, 800);
  const lead = workspace("lead", {
    agents: [agent("l")],
    projectLink: { projectId: "p1", role: "lead" },
  });
  const sealed = project("p1", { name: "History", status: "sealed" });
  const { sock } = mountSocketApp(lead.id, initFrame([lead], { projects: [sealed] }));
  try {
    await button(/^Objectives of/).click();
    const board = page.getByRole("dialog", { name: "History objectives" });
    await expect.element(board.getByText("Sealed (read-only)")).toBeVisible();
    expect(button("History", board).elements()).toHaveLength(0);
    const actions = button("Project actions", board);
    await actions.click();
    const menu = board.getByRole("group", { name: "Project actions" });
    await expect.element(button("Unseal project", menu)).toBeVisible();
    expect(
      menu
        .getByRole("button")
        .elements()
        .map((entry) => entry.textContent),
    ).toEqual(["Unseal project", "Delete project"]);

    await button("Unseal project", menu).click();
    expect(sock.frames("unseal_project")).toEqual([{ type: "unseal_project", projectId: "p1" }]);
    await expect.element(board.getByText("Sealed (read-only)")).toBeVisible();

    await actions.click();
    await button("Delete project", menu).click();
    const confirmation = page.getByRole("dialog", { name: "Delete project History?" });
    await expect.element(confirmation).toBeVisible();
    expect(sock.frames("delete_project")).toEqual([]);
    await button("Delete project", confirmation).click();
    expect(sock.frames("delete_project")).toEqual([{ type: "delete_project", projectId: "p1" }]);
  } finally {
    cleanupSocketApp();
  }
});

it("opens original Board receipts, updates verdicts and loads issue activity only on expansion", async () => {
  await page.viewport(1280, 800);
  const lead = workspace("lead", {
    agents: [agent("l")],
    projectLink: { projectId: "p1", role: "lead" },
  });
  const worker = workspace("worker", {
    name: "Engineer",
    archivedAt: 5,
    agents: [agent("w")],
    projectLink: { projectId: "p1", role: "worker" },
  });
  const oid = "core/parser";
  const board = (accepted: boolean) => ({
    ...boardProject([
      objective(oid, {
        title: "Check parser",
        sessions: [worker.id],
        tasks: [
          {
            id: "t1",
            text: "Empty input",
            state: accepted ? "done" : "review",
            session: worker.id,
            assignmentId: "brief",
            reportId: "r1",
          },
        ],
      }),
    ]),
    workRevision: accepted ? 3 : 2,
  });
  const issues = {
    p1: [
      issueModule("core", {
        issues: [issue("bug", { session: "worker" }), issue("gone", { session: "missing" })],
      }),
    ],
  };
  const report: WorkActivity = {
    seq: 2,
    kind: "report",
    workerId: worker.id,
    objectiveId: oid,
    taskIds: ["t1"],
    issueIds: ["bug"],
    links: [
      {
        kind: "report",
        reportId: "r1",
        state: "delivered",
        workspaceId: lead.id,
        messageId: "report-r1",
      },
    ],
  };
  const accepted: WorkActivity = {
    ...report,
    seq: 3,
    kind: "accept",
    links: [{ ...report.links[0], kind: "reviewed" }],
  };
  const missing: WorkActivity = {
    ...report,
    seq: 1,
    kind: "dispatch",
    links: [{ kind: "dispatch", state: "unavailable" }],
  };
  let acceptedNow = false,
    issueReads = 0;
  function boot() {
    const prior = window.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
      if (url.pathname !== new URL("api/project/work", location.href).pathname)
        return prior(input, options);
      if (url.searchParams.get("project") !== "p1")
        return Promise.resolve(new Response(null, { status: 404 }));
      const items = acceptedNow ? [accepted, report, missing] : [report, missing];
      if (url.searchParams.get("issue") === "bug") issueReads++;
      return Promise.resolve(
        Response.json(url.searchParams.size === 1 ? items.slice(0, 1) : items),
      );
    });
    const { sock } = mountSocketApp(
      lead.id,
      initFrame([lead, worker], { historyWindow: true, projects: [board(acceptedNow)], issues }),
    );
    const recv = socketReceiver(sock);
    recv.historyPage(lead.id, [], { hasMore: true });
    return { sock, ...recv };
  }
  try {
    const { sock, receive } = boot();
    const card = page.getByRole("button", { name: /Check parser/ });
    await button(/^Objectives of/).click();
    await expect.element(card.getByText("1 in review")).toBeVisible();
    await expect.element(card.getByText("Report · Engineer")).toBeVisible();
    await card.click();
    const detail = page.getByRole("complementary", { name: "Check parser" });
    await expect.element(detail.getByText("Dispatch & review")).toBeVisible();
    await expect.element(detail.getByText(/t1 · review/)).toBeVisible();
    acceptedNow = true;
    receive({ type: "project_updated", project: board(true) });
    await expect.element(card.getByText("Accepted · Engineer")).toBeVisible();
    await expect.element(detail.getByText(/t1 · done/)).toBeVisible();
    await button("Reviewed report", detail).click();
    expect(sock.frames("load_messages")).toContainEqual(
      expect.objectContaining({ workspaceId: "lead", around: "report-r1" }),
    );
    cleanupSocketApp();
    boot();
    await button(/^Objectives of/).click();
    await expect.element(card.getByText("Accepted · Engineer")).toBeVisible();
    await card.click();
    await expect.element(button("Reviewed report", detail)).toBeVisible();
    await button(/^Issues/).click();
    await expect.element(page.getByText("Missing session")).toBeVisible();
    await button(/text of bug/).click();
    const issuePane = page.getByRole("complementary", { name: "Issue bug" });
    await expect.element(issuePane.getByText("Engineer · archived")).toBeVisible();
    expect(issueReads).toBe(0);
    await button("Work history", issuePane).click();
    await expect.element(issuePane.getByText("Brief · History unavailable")).toBeVisible();
    await expect.element(button("Reviewed report", issuePane)).toBeVisible();
    expect(issueReads).toBe(1);
  } finally {
    cleanupSocketApp();
  }
});
