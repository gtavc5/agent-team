import { afterEach, beforeEach, expect, it } from "vitest";
import { within } from "@testing-library/react";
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

it("attributes a worker report to the source workspace's default agent", () => {
  showReports(report("progress", "Progress:\r\n\r\nThe build is still running."));
  expect(status("progress")?.textContent).toContain("Laffey Progress:");
  expect(document.querySelector("#msg-progress .message-content")?.textContent).not.toMatch(
    /^Progress:/,
  );
  expect(row("progress").getByText("The build is still running.")).toBeTruthy();
});
