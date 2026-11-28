import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import type { Message, Project, Workspace } from "../src/state/useServer";
import { message, newMessageFrame } from "./helpers/fixtures";
import {
  bootProjectApp as boot,
  cliceProject,
  cliceSessions,
  frame,
  repoSession,
  resetProjectApp,
  setupProjectApp,
} from "./helpers/projectApp";

const NOW = Date.now();

const ws = (id: string, fields?: Partial<Workspace>) => repoSession(id, NOW, fields);
const project = (fields?: Partial<Project>) => cliceProject(NOW, fields);

const { lead, worker } = cliceSessions(NOW);
const fromMsg = (from: Message["from"], content = "do it") =>
  message("m1", { kind: "user", agentId: null, content, timestamp: NOW - 1000, from });

const title = () => document.querySelector(".panel-title")!.textContent;

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

describe("opening a project session from a link", () => {
  it("re-expands its collapsed project group", () => {
    const other = ws("other", { lastMessageAt: NOW });
    localStorage.setItem("wsGroupOverrides", JSON.stringify({ "project:p1": false }));
    const { history } = boot([other, lead, worker], [project()], "other");
    history("other", [fromMsg({ workspaceId: "w1", name: "modules", role: "worker" })]);
    frame();
    fireEvent.click(document.querySelector(".from-author")!);
    frame();
    expect(title()).toMatch(/^modules/);
    expect(document.querySelector(".task-item.active")).not.toBeNull();
    expect(JSON.parse(localStorage.getItem("wsGroupOverrides")!)).toEqual({ "project:p1": true });
  });
});

describe("purging archived workspaces", () => {
  it("sends only the confirmed project scope and excludes its lead from the count", () => {
    const archivedAt = NOW - 100;
    const other = ws("foreign", { archivedAt, projectLink: { projectId: "p2", role: "worker" } });
    const { sock } = boot(
      [
        ws("live"),
        { ...lead, archivedAt },
        { ...worker, archivedAt },
        ws("old", { archivedAt }),
        other,
      ],
      [project(), project({ id: "p2", name: "other" })],
      "live",
    );
    const click = (selector: string) => fireEvent.click(document.querySelector(selector)!);
    const clear = '[title="Delete the archived sessions of clice"]';
    const requests = () => sock.frames().filter((f) => f.type === "purge_archived");
    click(".ws-archive-toggle");
    click(clear);
    expect(document.querySelector(".dialog-body")!.textContent).toContain(
      "the 1 archived session(s) of clice",
    );
    click(".dialog-confirm .btn-secondary");
    expect(requests()).toEqual([]);
    click(clear);
    click(".dialog-confirm .btn-danger");
    expect(requests()).toEqual([{ type: "purge_archived", projectId: "p1" }]);
  });
});

describe("archiving from the chat header", () => {
  it("is offered for a session, not for a lead, which goes with its project", () => {
    const { sock } = boot([lead, worker], [project()], "lead");
    expect(document.querySelector(".ws-archive-btn")).toBeNull();
    fireEvent.click(
      [...document.querySelectorAll(".task-item .task-name-text")].find(
        (e) => e.textContent === "modules",
      )!,
    );
    fireEvent.click(document.querySelector(".ws-archive-btn")!);
    expect(sock.frames().at(-1)).toMatchObject({
      type: "archive_workspace",
      workspaceId: "w1",
    });
  });
});

describe("reporting to the lead from the chat header", () => {
  const open = (name: string) =>
    fireEvent.click(
      [...document.querySelectorAll(".task-item .task-name-text")].find(
        (e) => e.textContent === name,
      )!,
    );

  it("dispatches only for the selected worker and loses the switch when its link is revoked", () => {
    const { sock, recv } = boot([lead, worker], [project()], "lead");
    const toggle = () => document.querySelector<HTMLButtonElement>(".ws-report-btn");
    const requests = () => sock.frames().filter((f) => f.type === "set_reporting");
    expect(toggle()).toBeNull();
    open("modules");
    expect(toggle()?.textContent).toBe("Reports to lead");
    expect(toggle()?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle()!);

    recv({
      type: "workspace_updated",
      workspace: { ...worker, projectLink: { ...worker.projectLink, unreported: true } },
    });
    expect(toggle()?.textContent).toBe("Not reporting");
    expect(toggle()?.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle()!);
    recv({ type: "workspace_updated", workspace: { ...worker, projectLink: undefined } });
    expect(toggle()).toBeNull();
    expect(requests()).toEqual([
      { type: "set_reporting", workspaceId: "w1", reports: false },
      { type: "set_reporting", workspaceId: "w1", reports: true },
    ]);
  });
});

describe("the open workspace archived while in view", () => {
  it("reloads its history instead of spinning, then shows the delivered turn", () => {
    const plain = ws("plain", { lastMessageAt: NOW });
    const { sock, recv, history } = boot([plain], [], "plain");
    history("plain", []);
    frame();
    const loads = () => sock.frames().filter((f) => f.type === "load_messages").length;
    const before = loads();
    recv({ type: "workspace_archived", workspaceId: "plain", archivedAt: NOW });
    frame();
    expect(loads()).toBe(before + 1);
    history("plain", []);
    recv({ type: "workspace_unarchived", workspaceId: "plain" });
    recv(
      newMessageFrame("plain", {
        ...fromMsg({ workspaceId: "lead", name: "lead", role: "lead" }),
        id: "m2",
      }),
    );
    frame();
    expect(document.querySelector(".history-loading")).toBeNull();
    expect(document.querySelector(".from-author")!.textContent).toBe("Lead");
  });
});

describe("a lead whose project the server could not read", () => {
  const orphan = ws("lead", {
    name: "clice · lead",
    projectLink: { projectId: "p-unreadable", role: "lead" },
  });

  it("is deleted like any workspace", () => {
    const { sock } = boot([orphan], [], "lead");
    const remove = document.querySelector('.task-item [title="Delete session"]')!;
    fireEvent.click(remove);
    expect(sock.frames().filter((f) => f.type === "delete_workspace")).toEqual([]);
    fireEvent.click(document.querySelector(".dialog-confirm .btn-secondary")!);
    expect(sock.frames().filter((f) => f.type === "delete_workspace")).toEqual([]);
    fireEvent.click(remove);
    fireEvent.click(document.querySelector(".dialog-confirm .btn-danger")!);
    expect(sock.frames().filter((f) => f.type === "delete_workspace")).toEqual([
      { type: "delete_workspace", workspaceId: "lead" },
    ]);
  });
});

describe("files named in a delivered message", () => {
  const fetchMock = vi.fn((url: string) => {
    const q = new URLSearchParams(url.split("?")[1]);
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          kind: "text",
          path: `${q.get("ws") === lead.id ? lead.cwd : `/${q.get("ws")}`}/${q.get("path")}`,
          size: 2,
          content: "x\n",
          truncated: false,
        }),
    });
  });
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("offers only current-project folders as roots, not another project's or an unlinked session's", async () => {
    const other = ws("olead", { projectLink: { projectId: "p2", role: "lead" } });
    const personal = ws("personal");
    const { history } = boot(
      [lead, worker, other, personal],
      [project(), project({ id: "p2", leadWorkspaceId: other.id })],
      "lead",
    );
    history("lead", [message("reply", { content: "See `src/a.ts:12`.", timestamp: NOW })]);
    frame();
    fireEvent.click(document.querySelector(".file-ref")!);
    await act(async () => {});
    const roots = [...document.querySelectorAll('aside[aria-label="Files"] .fp-roots option')];
    expect(roots.map((o) => o.textContent)).toEqual(["clice", "clice-modules"]);
  });

  const delivered = (from: Message["from"]) => fromMsg(from, "Fixed in `src/a.ts:12`.");

  it("open in the sender's folder, which may be another checkout", async () => {
    const { history } = boot([lead, worker], [project()], "lead");
    history("lead", [delivered({ workspaceId: "w1", name: "modules", role: "worker" })], {
      hasMore: false,
    });
    frame();
    fireEvent.click(document.querySelector(".file-ref")!);
    await act(async () => {});
    expect(fetchMock.mock.calls.at(-1)![0]).toBe("api/file?ws=w1&path=src%2Fa.ts");
  });

  it("stay open when the sender is another project's lead", async () => {
    const other = ws("olead", {
      name: "other · lead",
      projectLink: { projectId: "p2", role: "lead" },
    });
    const { history } = boot(
      [lead, worker, other],
      [project(), project({ id: "p2", name: "other", leadWorkspaceId: "olead" })],
      "lead",
    );
    history("lead", [delivered({ workspaceId: "olead", name: "other · lead", role: "peer" })], {
      hasMore: false,
    });
    frame();
    fireEvent.click(document.querySelector(".file-ref")!);
    await act(async () => {});
    expect(fetchMock.mock.calls.at(-1)![0]).toBe("api/file?ws=olead&path=src%2Fa.ts");
    expect(document.querySelector('aside[aria-label="Files"] .fp-path')!.textContent).toBe(
      "/olead/src/a.ts",
    );
  });
});
