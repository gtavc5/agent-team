import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { fireEvent } from "@testing-library/react";
import {
  bootProjectApp as boot,
  cliceProject,
  cliceSessions,
  resetProjectApp,
  setupProjectApp,
} from "./helpers/projectApp";

const NOW = Date.now();
const { lead, worker } = cliceSessions(NOW);

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

describe("archiving from the chat header", () => {
  it("is offered for a session, not for a lead, which goes with its project", () => {
    const { sock } = boot([lead, worker], [cliceProject(NOW)], "lead");
    expect(document.querySelector(".ws-archive-btn")).toBeNull();
    fireEvent.click(
      [...document.querySelectorAll(".task-item .task-name-text")].find(
        (entry) => entry.textContent === "modules",
      )!,
    );
    fireEvent.click(document.querySelector(".ws-archive-btn")!);
    expect(sock.frames().at(-1)).toMatchObject({
      type: "archive_workspace",
      workspaceId: "w1",
    });
  });
});

describe("archived session banner", () => {
  it("explains that restoring or sending restores an archived project", () => {
    const archivedAt = NOW - 10 * 60_000;
    const archivedLead = { ...lead, archivedAt };
    const { sock } = boot([archivedLead], [cliceProject(NOW, { archivedAt })], archivedLead.id);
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
      [cliceProject(NOW, { status: "sealed", sealedAt: NOW - 5 * 60_000 })],
      archivedWorker.id,
    );
    const banner = document.querySelector(".archived-banner")!;
    expect(banner.textContent).toMatch(/^Archived .+\.$/);
    expect(banner.textContent).not.toContain("Sending a message restores it.");
    expect(banner.textContent).not.toContain("idle for over");
    expect(banner.querySelector("button")).toBeNull();
  });
});
