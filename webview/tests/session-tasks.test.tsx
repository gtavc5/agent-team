import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import type { AgentInfo, Workspace } from "../src/domain/client";
import { agentsActions as actions, renderAgents } from "./helpers/agentsPanel";
import { agent as makeAgent, workspace } from "./helpers/fixtures";

const NOW = 1_800_000_000_000;
const agent = (id: string, over: Partial<AgentInfo> = {}) =>
  makeAgent(id, { name: id, color: "#fff", ...over });
const ws = (id: string, agents: AgentInfo[]) =>
  workspace(id, {
    cwd: `/w/${id}`,
    git: null,
    pr: null,
    agents,
    createdAt: NOW - 1000,
    lastMessageAt: NOW - 1000,
  });

const quiet = ws("docs", [agent("bob")]);
const localAgentTask = (id: string, description: string, status: "queued" | "paused") =>
  ({ id, type: "local_agent", description, status, since: NOW - 1000 }) as const;
const panel = (sessions: Workspace[], a = actions(), overview = false) =>
  renderAgents(sessions, { actions: a, overview }).container;

describe("a session's background work, in its card", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("counts queued tasks without showing elapsed time or including settled children", () => {
    const card = ws("work", [
      agent("a", {
        backgroundTasks: [
          localAgentTask("q", "Queued child", "queued"),
          localAgentTask("p", "Paused child", "paused"),
        ],
      }),
    ]);
    const container = panel([card]);
    expect(container.querySelectorAll(".tp-task")).toHaveLength(1);
    expect(container.querySelector(".tp-when")?.textContent).toBe("Queued");
    expect(
      within(container).getByRole("button", { name: "Cancel task: Queued child" }),
    ).toBeTruthy();
  });

  it("summarizes background work only when folded and keeps the session-wide stop available", () => {
    const card = ws("readonly", [
      agent("a", {
        state: "working",
        backgroundTasks: [
          {
            id: "foreground",
            type: "local_agent",
            description: "foreground child",
            since: NOW,
            cancellable: false,
          },
        ],
      }),
    ]);
    const container = panel([card, quiet], actions(), true);
    const row = within(container.querySelector<HTMLElement>('[aria-label="readonly"]')!);
    expect(row.getByText("1 in background")).toBeTruthy();
    fireEvent.click(row.getByRole("button", { name: /Unfold/ }));
    expect(row.getByText("foreground child")).toBeTruthy();
    expect(row.queryByText(/1 in background/)).toBeNull();
    expect(row.queryByRole("button", { name: "Cancel task: foreground child" })).toBeNull();
    expect(row.getByRole("button", { name: "Background task actions" })).toBeTruthy();
    expect(row.getByRole("button", { name: "Stop a" })).toBeTruthy();
  });
});
