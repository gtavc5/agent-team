import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, within, act } from "@testing-library/react";
import type { AgentInfo, Workspace } from "../src/domain/client";
import { agentsActions as actions, renderAgents } from "./helpers/agentsPanel";
import { agent as makeAgent, workspace } from "./helpers/fixtures";
import { bootProjectApp, stubAppSocket } from "./helpers/projectApp";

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

const busy = ws("indexer", [
  agent("kisara", {
    state: "waiting",
    backgroundTasks: [
      { id: "b1", type: "local_bash", description: "npm run build", since: NOW - 95_000 },
      { id: "a1", type: "local_agent", description: "Profile the indexer", since: NOW - 5_000 },
    ],
  }),
  agent("alice"),
]);
const quiet = ws("docs", [agent("bob")]);
const localAgentTask = (id: string, description: string, status: "queued" | "paused") =>
  ({ id, type: "local_agent", description, status, since: NOW - 1000 }) as const;
const shellTask = { id: "b1", type: "local_bash", description: "sleep", since: NOW } as const;
const composer = () => within(document.querySelector<HTMLElement>(".input-row")!);
const stopMenu = () => composer().getByRole("button", { name: "Stop running agents (2)" });

const panel = (sessions: Workspace[], a = actions(), overview = false) =>
  renderAgents(sessions, { actions: a, overview }).container;

describe("a session's background work, in its card", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("is listed by agent, with its age", () => {
    const container = panel([busy]);
    const rows = [...container.querySelectorAll(".tp-task")].map((r) =>
      [...r.querySelectorAll(".tp-type, .tp-desc, .tp-when")].map((e) => e.textContent),
    );
    expect(rows).toEqual([
      ["shell", "npm run build", "1m 35s"],
      ["agent", "Profile the indexer", "5s"],
    ]);
    // Each agent's under its own row, not under a name of its own again.
    expect(
      [...container.querySelectorAll(".tp-tasks")].map(
        (t) => t.previousElementSibling!.querySelector(".ap-agent-name")!.textContent,
      ),
    ).toEqual(["kisara"]);
    // A quiet session has none to list.
    expect(panel([quiet]).querySelector(".tp-tasks")).toBeNull();
  });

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
    expect(within(container).getByRole("button", { name: "Stop Queued child" })).toBeTruthy();
  });

  it("summarizes background work only when folded and keeps Stop everything available", () => {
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
    expect(row.queryByRole("button", { name: "Stop foreground child" })).toBeNull();
    expect(row.getByRole("button", { name: "Stop everything" })).toBeTruthy();
  });

  it("stops one task or stops everything of the session", () => {
    const a = actions();
    const card = within(panel([busy], a));
    fireEvent.click(card.getByLabelText("Stop npm run build"));
    fireEvent.click(card.getByText("Stop everything"));
    expect(a.onStopTask).toHaveBeenCalledWith("indexer", "kisara", "b1");
    expect(a.onStopAll).toHaveBeenCalledWith("indexer");
  });
});

describe("Stop in the app", () => {
  beforeEach(stubAppSocket);
  afterEach(() => vi.unstubAllGlobals());

  const boot = (workspaces: Workspace[]) => bootProjectApp(workspaces, [], workspaces[0].id).sock;

  it("offers Stop as soon as a prompt opens from waiting", () => {
    const sock = boot([ws("w", [agent("a", { state: "waiting", busy: false })])]);
    const row = composer();
    expect(row.queryByRole("button", { name: "Stop a" })).toBeNull();
    act(() =>
      sock.receive({ type: "agent_busy", workspaceId: "w", agentId: "a", streamAt: Date.now() }),
    );
    fireEvent.click(row.getByRole("button", { name: "Stop a" }));
    expect(sock.frames()).toContainEqual({ type: "interrupt", workspaceId: "w", agentId: "a" });
  });

  it("lists only working agents, including a legacy busy agent, and stops the chosen turns", () => {
    const sock = boot([
      ws("w", [
        agent("a", { state: "working", busy: false }),
        agent("b", { busy: true }),
        agent("waiting", { state: "waiting", busy: true }),
      ]),
    ]);
    const row = composer();
    const toggle = stopMenu();
    expect(row.queryByRole("button", { name: "Queue" })).toBeNull();
    fireEvent.change(row.getByRole("textbox"), { target: { value: "next turn" } });
    expect(row.getByRole<HTMLButtonElement>("button", { name: "Queue" }).disabled).toBe(false);

    fireEvent.click(toggle);
    const group = () => within(row.getByRole("group", { name: "Stop running turns" }));
    expect(
      group()
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Stop a", "Stop b", "Stop all (2)"]);
    fireEvent.click(group().getByRole("button", { name: "Stop b" }));
    expect(row.queryByRole("group")).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(group().getByRole("button", { name: "Stop all (2)" }));
    expect(sock.frames().filter((f) => f.type === "interrupt" || f.type === "abort")).toEqual([
      { type: "interrupt", workspaceId: "w", agentId: "b" },
      { type: "interrupt", workspaceId: "w", agentId: "a" },
      { type: "interrupt", workspaceId: "w", agentId: "b" },
    ]);

    act(() => sock.receive({ type: "agent_state", workspaceId: "w", agentId: "a", state: "idle" }));
    expect(row.getByRole("button", { name: "Stop b" })).toBeTruthy();
    expect(row.queryByRole("button", { name: "Stop running agents (2)" })).toBeNull();
  });

  it("leaves an agent that only waits on background work to its card's own stops", () => {
    const waiting = agent("a", {
      state: "waiting",
      backgroundTasks: [shellTask],
    });
    const sock = boot([ws("w", [waiting])]);
    expect(document.querySelector(".btn-abort")).toBeNull();
    const agents = document.querySelector(".agents-chip")!;
    fireEvent.click(agents);
    fireEvent.click(within(document.body).getByRole("button", { name: "Stop sleep" }));
    expect(sock.frames().at(-1)).toEqual({
      type: "cancel_subagent",
      workspaceId: "w",
      agentId: "a",
      taskId: "b1",
    });
  });
});
