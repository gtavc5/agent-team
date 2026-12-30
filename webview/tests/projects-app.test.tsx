import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { workspace } from "./helpers/fixtures";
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

it("opens a standalone Chat for its Aside question and preserves the Aside draft on timeout", () => {
  const chat = workspace("chat", { name: "Scratch" });
  const aside = workspace("aside", {
    aside: {
      parentWorkspaceId: chat.id,
      anchorMessageId: "m",
      anchor: { messageId: "m", author: "A", content: "Hello" },
      advisors: {},
      turnCount: 0,
      latestPreview: "",
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  const identity = {
    workspaceId: aside.id,
    agentId: "a",
    processGeneration: 1,
    requestId: "question",
  };
  const dialog = {
    ...identity,
    method: "questions",
    title: "Choose",
    createdAt: NOW,
    expiresAt: NOW + 60_000,
    timeoutMs: 60_000,
    questions: [{ id: "q", question: "Which mode?", options: [{ label: "Quick" }] }],
  };
  const { recv, sock } = boot([lead, chat], [cliceProject(NOW)], lead.id, {
    asides: [aside],
    pendingDialogs: [dialog],
  });
  const alert = within(screen.getByRole("alert"));
  expect(alert.getByText("Which mode?")).toBeTruthy();
  expect(alert.getByText("Quick")).toBeTruthy();
  fireEvent.click(alert.getByRole("button", { name: "Open session" }));
  const modal = within(screen.getByRole("dialog", { name: "Choose" }));
  fireEvent.click(modal.getByLabelText("Quick"));
  fireEvent.click(modal.getByText("Submit"));
  expect(sock.frames("ui_dialog_response")).toMatchObject([identity]);
  expect(modal.getByRole("button", { name: "Waiting…", busy: true })).toBeTruthy();
  recv({ type: "ui_dialog_resolved", ...identity, reason: "timed_out" });
  const receipt = within(screen.getByRole("alert"));
  expect(receipt.getByRole("button", { name: "Copy draft" })).toBeTruthy();
  fireEvent.click(receipt.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("does not report a late answer when cancelling an untouched expired prompt", () => {
  const identity = { workspaceId: lead.id, agentId: "a", processGeneration: 1, requestId: "end" };
  const dialog = {
    ...identity,
    method: "confirm",
    title: "Continue?",
    createdAt: NOW - 60_000,
    expiresAt: NOW,
    timeoutMs: 60_000,
  };
  const { recv, sock } = boot([lead], [cliceProject(NOW)], lead.id, { pendingDialogs: [dialog] });
  fireEvent.click(within(screen.getByRole("dialog")).getByText("Cancel"));
  expect(sock.frames("ui_dialog_response")).toMatchObject([{ ...identity, cancelled: true }]);
  expect(screen.getByRole("button", { name: "Cancelling…", busy: true })).toBeTruthy();
  recv({ type: "ui_dialog_resolved", ...identity, reason: "timed_out" });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("offers archive on idle worker rows but not when work is queued", () => {
  const queued = { ...worker, id: "w2", name: "Waiting", queued: true };
  const { sock } = boot([lead, worker, queued], [cliceProject(NOW)], "lead");
  const row = (name: string) => within(screen.getByText(name).closest<HTMLElement>(".task-item")!);
  expect(row(queued.name).queryByRole("button", { name: "Archive session" })).toBeNull();
  fireEvent.click(row(worker.name).getByRole("button", { name: "Archive session" }));
  expect(sock.frames("archive_workspace")).toEqual([
    { type: "archive_workspace", workspaceId: "w1" },
  ]);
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
