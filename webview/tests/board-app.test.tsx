import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import type { Project } from "../src/domain/client";
import { issue, issueModule } from "./helpers/board";
import { agent, message, newMessageFrame, objective } from "./helpers/fixtures";
import {
  bootProjectApp as boot,
  cliceProject,
  cliceSessions,
  resetProjectApp,
  setupProjectApp,
} from "./helpers/projectApp";

const NOW = Date.now();

const project = (over: Partial<Project> = {}) =>
  cliceProject(NOW, {
    objectives: [
      objective("core/modules", {
        title: "C++20 modules",
        goal: "Serve modules",
        priority: "high",
        updatedAt: NOW,
      }),
    ],
    ...over,
  });

const { lead: leadSession, worker } = cliceSessions(NOW);
const lead = {
  ...leadSession,
  agents: [agent("a-lead", { name: "Lead", model: "m", avatar: "L", color: "#fff" })],
};

const boardOpener = () =>
  document.querySelector<HTMLButtonElement>('.side-rail [aria-label^="Objectives of"]')!;

const openBoard = () =>
  act(async () => {
    fireEvent.click(boardOpener());
    await import("../src/project/BoardPage");
  });
beforeEach(setupProjectApp);
afterEach(resetProjectApp);

describe("Issues from the server", () => {
  const module = (id: string, issueId: string, text: string) =>
    issueModule(id, { updatedAt: NOW, issues: [issue(issueId, { text })] });
  const rows = () => [...document.querySelectorAll(".bi-row .bp-id")].map((e) => e.textContent);

  it("renders only the open project's issue frames and closes the board on deletion", async () => {
    const paths = module("paths", "10-07#1", "Bad path");
    const { recv } = boot([lead, worker], [project()], "lead", { issues: { p1: [paths] } });
    const pushIssues = (projectId: string, ...modules: (typeof paths)[]) =>
      recv({ type: "project_issues", projectId, modules });
    await openBoard();
    fireEvent.click(screen.getByRole("button", { name: "Objectives" }));
    const issuesTab = screen.getByRole("button", { name: /^Issues/ });
    fireEvent.click(issuesTab);
    fireEvent.click(issuesTab);

    expect(rows()).toEqual(["10-07#1"]);

    recv({ type: "project_updated", project: project({ name: "clice!" }) });
    pushIssues("p2", module("paths", "10-07#9", "Other project"));
    expect(rows()).toEqual(["10-07#1"]);

    pushIssues("p1", paths, module("hosting", "10-07#2", "Host"));
    expect(rows()).toEqual(["10-07#1", "10-07#2"]);
    recv({ type: "project_deleted", projectId: "p1" });
    expect(screen.queryByRole("dialog", { name: /clice/ })).toBeNull();
  });
});

describe("the board over a session", () => {
  it("leaves the session's new messages unread while it covers it", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { sock, recv } = boot([lead, worker], [project()], "lead");
    const marks = () => sock.frames("mark_seen");
    await openBoard();
    sock.sent = [];
    recv(
      newMessageFrame("lead", message("n1", { agentId: "a-lead", content: "x", timestamp: NOW })),
    );
    expect(marks()).toEqual([]);
  });
});
