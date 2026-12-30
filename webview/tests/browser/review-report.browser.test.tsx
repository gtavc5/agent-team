import { act } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../src/styles.css";
import type { WorkActivity } from "../../../shared/workspace-types";
import { FakeSocket, initFrame } from "../fakeSocket";
import { button, cleanupSocketApp, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { agent, message, objective, project, workspace } from "../helpers/fixtures";

afterEach(cleanupSocketApp);

it("reads an internal review in Chat and Board through its journal reference across reconnect", async () => {
  await page.viewport(1280, 800);
  const session = (id: string) =>
    workspace(id, {
      agents: [agent(id)],
      projectLink: { projectId: "p", role: id === "lead" ? "lead" : "worker" },
    });
  const objectiveId = "core/parser";
  const snapshot = initFrame([session("lead"), session("author"), session("reviewer")], {
    projects: [
      project("p", {
        workRevision: 1,
        objectives: [objective(objectiveId, { title: "Check parser" })],
      }),
    ],
  });
  const proxy = message("review", {
    kind: "user",
    agentId: null,
    from: { role: "lead", workspaceId: "lead", name: "Lead" },
    content: "Rework requested.",
    reviewProxy: {
      role: "reviewer",
      workerId: "reviewer",
      workerName: "Verifier",
      mode: "report_challenge",
      round: 1,
      maxRounds: 4,
      projectId: "p",
      reportId: "r1",
    },
  });
  const activity: WorkActivity = {
    seq: 1,
    kind: "rework",
    objectiveId,
    workerId: "author",
    taskIds: [],
    issueIds: [],
    links: [
      {
        kind: "evidence",
        reportId: "r1",
        state: "delivered",
        workspaceId: "reviewer",
        journalProjectId: "p",
      },
    ],
  };
  const report = {
    workerId: "reviewer",
    workerName: "Verifier",
    text: "Empty input still throws.",
  };
  const requests: string[] = [];
  const prior = window.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
    if (
      url.pathname === new URL("api/project/work", location.href).pathname &&
      url.searchParams.get("project") === "p"
    )
      return Promise.resolve(Response.json([activity]));
    if (url.pathname === new URL("api/project/report", location.href).pathname) {
      requests.push(url.search);
      return Promise.resolve(
        url.search === "?project=p&report=r1"
          ? Response.json(report)
          : new Response(null, { status: 404 }),
      );
    }
    return prior(input, options);
  });
  const { sock } = mountSocketApp("author", snapshot);
  const live = socketReceiver(sock, "author");
  live.historyPage("author", []);
  live.append(proxy);
  await expect.element(page.getByText("Reviewer · Verifier")).toBeVisible();
  await expect.element(page.getByText("Acceptance · 1/4")).toBeVisible();
  expect(requests).toHaveLength(0);
  await button("Review findings").click();
  await expect.element(page.getByText(report.text)).toBeVisible();
  act(() => {
    sock.drop();
    window.dispatchEvent(new Event("online"));
  });
  const next = FakeSocket.instances.at(-1)!;
  expect(next).not.toBe(sock);
  act(() => {
    next.open();
    next.receive(snapshot);
  });
  await expect
    .poll(() => next.frames("load_messages").map((f) => f.workspaceId))
    .toContain("author");
  const restored = socketReceiver(next);
  restored.historyPage("author", [proxy]);
  await expect.element(button("Review findings")).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText(report.text)).toBeVisible();
  await button("Review findings").click();
  await expect.element(button("Review findings")).toHaveAttribute("aria-expanded", "false");
  await button("Open session").click();
  await expect
    .poll(() => next.frames("load_messages"))
    .toContainEqual(expect.objectContaining({ workspaceId: "reviewer" }));
  restored.historyPage("reviewer", [
    message("blind", {
      ...proxy,
      id: "blind",
      content: "Code Blind review.",
      reviewProxy: {
        ...proxy.reviewProxy!,
        role: "author",
        workerId: "author",
        workerName: "Engineer",
        mode: "code_blind",
        maxRounds: 2,
        reportId: undefined,
      },
    }),
  ]);
  await expect.element(page.getByText("Code Blind · 1/2")).toBeVisible();
  expect(button("Author report").query()).toBeNull();
  expect(requests).toHaveLength(1);

  await button(/^Objectives of/).click();
  await page.getByRole("button", { name: /Check parser/ }).click();
  const detail = page.getByRole("complementary", { name: "Check parser" });
  await button("Evidence", detail).click();
  await expect.element(detail.getByText(report.text)).toBeVisible();
  expect(detail.getByText(/History unavailable/).query()).toBeNull();
  expect(requests).toHaveLength(2);
});
