import { afterEach, beforeEach, expect, it } from "vitest";
import { within } from "@testing-library/react";
import type { ReportKind } from "../src/domain/client";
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
const report = (id: string, content: string, reportKind?: ReportKind) =>
  message(id, { kind: "user", agentId: null, content, from: origin, reportKind, timestamp: NOW });
const row = (id: string) => within(document.getElementById(`msg-${id}`)!);
const status = (id: string) =>
  document.querySelector(`#msg-${id} .message-status > .worker-report-prefix`);
const showReports = (...messages: ReturnType<typeof report>[]) => {
  const view = bootProjectApp([lead, source], [cliceProject(NOW)], lead.id);
  view.history(lead.id, messages);
  frame();
  return view;
};

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

it("renders structured report labels above unmodified Markdown", () => {
  const { recv } = showReports(
    report("progress", "Build status\n---\n\nStill running.", "progress"),
    report("final", "All checks passed.", "final"),
    report("plain", "Finished:\n\nJust text."),
  );
  expect(status("progress")?.textContent).toContain("Laffey Progress:");
  expect(status("final")?.textContent).toContain("Laffey Finished:");
  expect(status("plain")).toBeNull();
  expect(row("progress").getByRole("heading", { name: "Build status" })).toBeTruthy();
  expect(row("progress").getByText("Still running.")).toBeTruthy();
  expect(row("final").getByText("All checks passed.")).toBeTruthy();
  expect(row("plain").getByText("Finished:")).toBeTruthy();

  recv({ type: "workspace_deleted", workspaceId: worker.id });
  frame();
  expect(status("final")?.textContent).toBe("Finished:");
});
