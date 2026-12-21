import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import { flushLazyFilesPanel } from "./helpers/appTestKit";
import { textFile, jsonReply } from "./helpers/fileFixtures";
import type { Message, Project, Workspace } from "../src/domain/client";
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
const open = (name: string) =>
  fireEvent.click(
    [...document.querySelectorAll(".task-item .task-name-text")].find(
      (e) => e.textContent === name,
    )!,
  );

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
    history(worker.id, [fromMsg({ workspaceId: lead.id, name: "lead", role: "lead" })]);
    frame();
    const author = document.querySelector(".from-author")!;
    expect(author.textContent).toBe("Lead");
    fireEvent.click(author);
    frame();
    expect(document.querySelector(".ws-group-project.active")).not.toBeNull();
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
    const requests = () => sock.frames("purge_archived");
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
    open("modules");
    fireEvent.click(document.querySelector(".ws-archive-btn")!);
    expect(sock.frames().at(-1)).toMatchObject({
      type: "archive_workspace",
      workspaceId: "w1",
    });
  });
});

describe("reporting to the lead from the chat header", () => {
  it("dispatches only for the selected worker and loses the switch when its link is revoked", () => {
    const { sock, recv } = boot([lead, worker], [project()], "lead");
    const toggle = () => document.querySelector<HTMLButtonElement>(".ws-report-btn");
    const requests = () => sock.frames("set_reporting");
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
    const loads = () => sock.frames("load_messages").length;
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

describe("archived session banner", () => {
  it("shows honest copy without fake idle days for an ordinary archived session and stays read-only on open", () => {
    const archivedWorker = { ...worker, archivedAt: NOW - 5 * 60_000 };
    const { sock } = boot([lead, archivedWorker], [project()], archivedWorker.id);
    const banner = document.querySelector(".archived-banner")!;
    expect(banner.textContent).toContain("Archived");
    expect(banner.textContent).toContain("Sending a message restores it.");
    expect(banner.textContent).not.toContain("idle for over");
    expect(sock.frames("unarchive_workspace")).toEqual([]);
    expect(banner.querySelector<HTMLButtonElement>("button.btn-inline")?.textContent).toBe(
      "Restore",
    );
  });

  it("explains that restoring or sending restores an archived project", () => {
    const archivedAt = NOW - 10 * 60_000;
    const archivedLead = { ...lead, archivedAt };
    const { sock } = boot([archivedLead], [project({ archivedAt })], archivedLead.id);
    const banner = document.querySelector(".archived-banner")!;
    expect(banner.textContent).toContain("Project archived");
    expect(banner.textContent).toContain("Restoring or sending a message restores the project.");
    expect(banner.textContent).not.toContain("idle for over");
    const restore = banner.querySelector<HTMLButtonElement>("button.btn-inline");
    expect(restore?.textContent).toBe("Restore");
    fireEvent.click(restore!);
    expect(sock.frames("unarchive_workspace")).toEqual([
      { type: "unarchive_workspace", workspaceId: archivedLead.id },
    ]);
  });

  it("omits restore copy and Restore button for an archived session in a sealed project", () => {
    const archivedWorker = { ...worker, archivedAt: NOW - 10 * 60_000 };
    boot(
      [lead, archivedWorker],
      [project({ status: "sealed", sealedAt: NOW - 5 * 60_000 })],
      archivedWorker.id,
    );
    const banner = document.querySelector(".archived-banner")!;
    expect(banner.textContent).toMatch(/^Archived .+\.$/);
    expect(banner.textContent).not.toContain("Sending a message restores it.");
    expect(banner.textContent).not.toContain("idle for over");
    expect(banner.querySelector("button")).toBeNull();
  });
});

describe("a lead whose project the server could not read", () => {
  const orphan = ws("lead", {
    name: "clice · lead",
    projectLink: { projectId: "p-unreadable", role: "lead" },
  });

  it("is deleted like any workspace", () => {
    const { sock } = boot([orphan], [], "lead");
    expect(document.querySelector(".panel-title .task-role-tag")).toBeNull();
    const remove = document.querySelector('.task-item [title="Delete session"]')!;
    fireEvent.click(remove);
    expect(sock.frames("delete_workspace")).toEqual([]);
    fireEvent.click(document.querySelector(".dialog-confirm .btn-secondary")!);
    expect(sock.frames("delete_workspace")).toEqual([]);
    fireEvent.click(remove);
    fireEvent.click(document.querySelector(".dialog-confirm .btn-danger")!);
    expect(sock.frames("delete_workspace")).toEqual([
      { type: "delete_workspace", workspaceId: "lead" },
    ]);
  });

  it("keeps workspace names containing middle dots intact in the panel header", () => {
    boot([ws("custom", { name: "Shorekeeper · deploy-and-quota" })], [], "custom");
    expect(document.querySelector(".panel-title")!.textContent).toBe(
      "Shorekeeper · deploy-and-quota — repo",
    );
    expect(document.querySelector(".panel-title .task-role-tag")).toBeNull();
  });
});

describe("files named in a delivered message", () => {
  const fetchMock = vi.fn((url: string) => {
    const q = new URLSearchParams(url.split("?")[1]);
    const cwd = q.get("ws") === lead.id ? lead.cwd : `/${q.get("ws")}`;
    return jsonReply(textFile(`${cwd}/${q.get("path")}`));
  });
  const followRef = () =>
    flushLazyFilesPanel(() => fireEvent.click(document.querySelector(".file-ref")!));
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
    await followRef();
    const roots = [...document.querySelectorAll('aside[aria-label="Files"] .fp-roots option')];
    expect(roots.map((o) => o.textContent)).toEqual(["clice", "clice-modules"]);
  });

  const delivered = (from: Message["from"]) => fromMsg(from, "Fixed in `src/a.ts:12`.");

  it.each(["worker", "peer"] as const)(
    "opens file links in the sender's checkout (%s)",
    async (role) => {
      const peer = role === "peer";
      const other = ws("olead", {
        name: "other · lead",
        projectLink: { projectId: "p2", role: "lead" },
      });
      const sender = peer ? other : worker;
      const projects = [project()];
      if (peer) projects.push(project({ id: "p2", name: "other", leadWorkspaceId: other.id }));
      const { history } = boot(peer ? [lead, worker, other] : [lead, worker], projects, "lead");
      history("lead", [delivered({ workspaceId: sender.id, name: sender.name, role })], {
        hasMore: false,
      });
      frame();
      await followRef();
      expect(fetchMock.mock.calls.at(-1)![0]).toBe(
        peer ? "api/file?ws=olead&path=src%2Fa.ts" : "api/file?ws=w1&path=src%2Fa.ts",
      );
      if (peer)
        expect(document.querySelector('aside[aria-label="Files"] .fp-path')!.textContent).toBe(
          "/olead/src/a.ts",
        );
    },
  );
});
