import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import type { Project } from "../src/domain/client";
import * as telemetry from "../src/ui/telemetry";
import { issue, issueModule } from "./helpers/board";
import { agent, message, newMessageFrame, objective } from "./helpers/fixtures";
import {
  bootProjectApp as boot,
  cliceProject,
  cliceSessions,
  frame,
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

const textarea = () => document.querySelector("textarea") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(textarea(), { target: { value: text } });
const boardOpener = () =>
  document.querySelector<HTMLButtonElement>('.side-rail [aria-label^="Objectives of"]')!;
const boardOpened = ["panel.board", "open"];
const openBoard = () =>
  act(async () => {
    fireEvent.click(boardOpener());
    await import("../src/project/BoardPage");
  });
const ask = () => {
  fireEvent.click(document.querySelector(".bp-card")!);
  fireEvent.click(document.querySelector(".bp-ask")!);
  frame();
};

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

describe("Ask the lead", () => {
  it.each(["stayed", "switched"])("seeds the lead's draft without a send (%s)", async (outcome) => {
    const { sock } = boot([lead, worker], [project()], "lead");
    type("Half-written question");
    if (outcome === "switched") {
      fireEvent.click(screen.getByText("modules", { selector: ".task-name .clip" }));
      frame();
      expect(textarea().value).toBe("");
    }
    using record = vi.spyOn(telemetry, "recordTelemetry");
    boardOpener().focus();
    await openBoard();
    ask();
    expect(document.querySelector(".panel-title")!.textContent).toBe("clice lead");
    expect(document.querySelector(".panel-title .task-role-tag")!.textContent).toBe("lead");
    expect(textarea().value).toBe("Half-written question\nAbout core/modules: ");
    expect(document.activeElement).toBe(textarea());
    expect(textarea().selectionStart).toBe(textarea().value.length);
    expect(sock.frames("send_message")).toEqual([]);
    expect(record.mock.calls).toEqual([boardOpened, ["board.ask_lead", outcome]]);
  });

  it.each([null, "missing"])("skips unavailable leads (%s)", async (leadWorkspaceId) => {
    using record = vi.spyOn(telemetry, "recordTelemetry");
    boot([worker], [project({ leadWorkspaceId })], "w1");
    await openBoard();
    fireEvent.click(document.querySelector(".bp-card")!);
    expect(document.querySelector(".bp-ask")).toBeNull();
    expect(record.mock.calls).toEqual([["panel.board", "open"]]);
  });
});

describe("Issues from the server", () => {
  const module = (id: string, issueId: string, text: string) =>
    issueModule(id, { updatedAt: NOW, issues: [issue(issueId, { text })] });
  const rows = () => [...document.querySelectorAll(".bi-row .bp-id")].map((e) => e.textContent);

  it("renders only the open project's issue frames and closes the board on deletion", async () => {
    using record = vi.spyOn(telemetry, "recordTelemetry");
    const paths = module("paths", "10-07#1", "Bad path");
    const { recv } = boot([lead, worker], [project()], "lead", { issues: { p1: [paths] } });
    const pushIssues = (projectId: string, ...modules: (typeof paths)[]) =>
      recv({ type: "project_issues", projectId, modules });
    await openBoard();
    fireEvent.click(screen.getByRole("button", { name: "Objectives" }));
    const issuesTab = screen.getByRole("button", { name: /^Issues/ });
    fireEvent.click(issuesTab);
    fireEvent.click(issuesTab);
    expect(record.mock.calls).toEqual([boardOpened, ["panel.issues", "activate"]]);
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

it("requires confirmation to seal a project and then hides its write actions", async () => {
  using record = vi.spyOn(telemetry, "recordTelemetry");
  const { sock, recv } = boot([lead, worker], [project()], "w1");
  await openBoard();
  const seal = () => sock.frames("seal_project");
  fireEvent.click(screen.getByRole("button", { name: "Seal project" }));
  expect(seal()).toEqual([]);
  fireEvent.click(document.querySelector(".dialog-confirm .btn-secondary")!);
  expect(seal()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Seal project" }));
  fireEvent.click(document.querySelector(".dialog-confirm .btn-danger")!);
  expect(seal()).toEqual([{ type: "seal_project", projectId: "p1" }]);

  recv({ type: "project_updated", project: project({ status: "sealed" }) });
  const page = screen.getByRole("dialog", { name: "clice objectives" });
  fireEvent.click(page.querySelector(".bp-card")!);
  expect(page.querySelector(".bp-ask, .bp-archive, .bp-delete, [title=Rename]")).toBeNull();
  expect(screen.queryByRole("button", { name: "Reports to lead" })).toBeNull();
  expect(record.mock.calls).toEqual([["panel.board", "open"]]);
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
