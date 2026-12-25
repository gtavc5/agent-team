import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import type { MessageOrigin } from "../src/domain/client";
import { agent, message } from "./helpers/fixtures";
import {
  bootProjectApp,
  cliceProject,
  cliceSessions,
  frame,
  resetProjectApp,
  setupProjectApp,
} from "./helpers/projectApp";

const NOW = 1_800_000_000_000;
const { lead, worker } = cliceSessions(NOW);
const origin = { workspaceId: worker.id, name: worker.name, role: "worker" } as const;
const source = {
  ...worker,
  agents: [agent("other", { isDefault: false }), agent("laffey", { name: "Laffey" })],
};
const report = (id: string, content: string, from: MessageOrigin = origin) =>
  message(id, { kind: "user", agentId: null, content, from, timestamp: NOW });
const row = (id: string) => within(document.getElementById(`msg-${id}`)!);
const prefix = (id: string) => document.querySelector(`#msg-${id} .worker-report-prefix`);
const showReports = (...messages: ReturnType<typeof report>[]) => {
  const view = bootProjectApp([lead, source], [cliceProject(NOW)], lead.id);
  view.history(lead.id, messages);
  frame();
  return view;
};

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

it("labels Progress and Finished with the source's default agent and preserves useful output", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const progress = "Progress:\r\n\r\nThe build is still running.";
  const finished = "Finished:\n\nAll checks passed.";
  const { sock } = showReports(report("progress", progress), report("finished", finished));

  expect(document.querySelector("#msg-finished .message-header .from-author")?.textContent).toBe(
    "modules",
  );
  expect(document.querySelector("#msg-finished .message-header .message-time")).toBeNull();
  expect(
    document.querySelector("#msg-finished .message-status .message-time")?.textContent,
  ).toBeTruthy();
  expect(
    document.querySelector("#msg-finished .message-status > .worker-report-prefix"),
  ).not.toBeNull();
  expect(prefix("progress")?.textContent).toContain("Laffey Progress:");
  expect(prefix("finished")?.textContent).toContain("Laffey Finished:");
  expect(document.querySelector("#msg-finished .message-content")?.textContent).not.toMatch(
    /^Finished:/,
  );
  expect(row("progress").getByText("The build is still running.")).toBeTruthy();
  expect(row("finished").getByText("All checks passed.")).toBeTruthy();
  fireEvent.click(row("progress").getByRole("button", { name: "Copy message" }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(progress);

  fireEvent.click(row("finished").getByRole("button", { name: "modules" }));
  frame();
  expect(document.querySelector(".panel-title")?.textContent).toMatch(/^modules/);
  expect(sock.frames().filter((f) => f.type === "send_message")).toEqual([]);
});

it("preserves a report's Markdown structure when the prefix is itself a heading", () => {
  showReports(report("report", "Progress:\n---\n\nStill building."));
  expect(row("report").getByRole("heading", { level: 2 }).textContent).toContain("Progress:");
  expect(row("report").getByText("Still building.")).toBeTruthy();
});

it("does not mistake panel, lead, peer or lookalike text for a worker report", () => {
  showReports(
    report("panel", "Finished:", { ...origin, role: "panel" }),
    report("lead", "Finished:", { ...origin, role: "lead" }),
    report("peer", "Finished:", { ...origin, name: "clangd", role: "peer", projectId: "p2" }),
    report("lookalike", "Finished work:\n\nAll checks passed."),
  );

  for (const [id, sender] of [
    ["panel", "Panel: modules"],
    ["lead", "Lead"],
    ["peer", "clangd (lead)"],
    ["lookalike", "modules"],
  ]) {
    expect(prefix(id)).toBeNull();
    expect(row(id).getByRole("button", { name: sender })).toBeTruthy();
  }
  expect(row("lookalike").getByText("Finished work:")).toBeTruthy();
});

it("keeps report text and historical attribution after the source is removed", () => {
  const { recv, sock } = showReports(report("report", "Finished:\n\nAll checks passed."));
  expect(prefix("report")?.textContent).toContain("Laffey");
  recv({ type: "workspace_deleted", workspaceId: worker.id });
  frame();

  expect(prefix("report")).toBeNull();
  expect(row("report").getByText("Finished:")).toBeTruthy();
  expect(row("report").getByText("All checks passed.")).toBeTruthy();
  sock.sent = [];
  fireEvent.click(row("report").getByRole("button", { name: "modules" }));
  frame();
  expect(document.querySelector(".info-toast")?.textContent).toBe("That session no longer exists.");
  expect(row("report").getByText("All checks passed.")).toBeTruthy();
  expect(sock.frames().filter((f) => f.workspaceId === worker.id)).toEqual([]);
  expect(sock.frames().filter((f) => f.type === "send_message")).toEqual([]);
});
