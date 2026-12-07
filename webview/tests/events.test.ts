// @vitest-environment node
import { describe, it, expect } from "vitest";
import { splitEvents, timelineBlocks, hasOutstandingSubagents } from "../src/chat/events";
import { originLabel as chatOriginLabel } from "../src/chat/messages";
import { originLabel } from "../src/workspace/originLabel";
import { streamEvent as ev, subagentEvent } from "./helpers/fixtures";

const start = (taskId: string) =>
  subagentEvent("subagent_start", taskId, { description: taskId, status: "running" });
const done = (taskId: string) =>
  subagentEvent("subagent_done", taskId, { status: "completed", eventCount: 0 });
const tool = (toolName: string, toolUseId?: string) => ev("tool_use", { toolName, toolUseId });

describe("splitEvents", () => {
  it("folds late child updates into the original task without reopening it or changing its neighbor", () => {
    const first = start("first");
    const second = start("second");
    const progress = subagentEvent("subagent_progress", "first", { eventCount: 2, model: "opus" });
    const stale = subagentEvent("subagent_progress", "first", { status: "running" });
    const lifecycle = [first, ev("compact"), second, progress, done("first"), stale];
    const read = tool("Read");
    const { regular, banners, subagents } = splitEvents([
      ...lifecycle,
      ev("subagent_progress"),
      read,
    ]);
    expect(regular).toEqual([read]);
    expect(banners.map((e) => e.kind)).toEqual(["compact"]);
    expect(subagents).toMatchObject([
      {
        kind: "subagent_done",
        subagent: {
          taskId: "first",
          description: "first",
          status: "completed",
          eventCount: 0,
          model: "opus",
        },
      },
      { subagent: { taskId: "second", status: "running" } },
    ]);
    expect(hasOutstandingSubagents(subagents)).toBe(true);
    expect(hasOutstandingSubagents(splitEvents([...subagents, done("second")]).subagents)).toBe(
      false,
    );
  });
});

describe("timelineBlocks", () => {
  it("keeps the card at its start, splits step runs, and hides only the Agent tool behind a card", () => {
    const read = tool("Read");
    const shell = tool("Bash", "b");
    const card = { ...start("agent"), toolUseId: "a" };
    const shellCard = {
      ...subagentEvent("subagent_start", "shell", { taskType: "local_bash", agentType: "shell" }),
      toolUseId: "b",
    };
    const notice = ev("notice", { content: "fyi" });
    const blocks = timelineBlocks([
      tool("Agent", "a"),
      card,
      read,
      shell,
      shellCard,
      notice,
      done("agent"),
      read,
    ]);
    expect(blocks).toMatchObject([
      { kind: "subagent", ev: { subagent: { taskId: "agent", status: "completed" } } },
      { kind: "steps", events: [read, shell] },
      { kind: "subagent", ev: { subagent: { taskId: "shell" } } },
      { kind: "banner", ev: notice },
      { kind: "steps", events: [read] },
    ]);
  });

  it("gives only actions in the panel namespace their own line", () => {
    const read = tool("mcp__panel__read_session");
    const impostor = tool("mcp__other__start_session");
    const events = [
      read,
      tool("mcp__panel__start_session"),
      impostor,
      tool("mcp__panel__manage_session"),
    ];
    expect(timelineBlocks(events)).toMatchObject([
      { kind: "steps", events: [read] },
      { kind: "action", action: "start_session" },
      { kind: "steps", events: [impostor] },
      { kind: "action", action: "manage_session" },
    ]);
    expect(splitEvents(events).regular).toEqual([read, impostor]);
  });

  it("reuses a folded card for unrelated rows but replaces it after settlement changes", () => {
    const started = start("task");
    const finished = done("task");
    const card = (...events: Parameters<typeof timelineBlocks>[0]) =>
      timelineBlocks([started, ...events]).find((b) => b.kind === "subagent")?.ev;
    const completed = card(finished);
    expect(card(finished, tool("Read"))).toBe(completed);
    const stopped = card(subagentEvent("subagent_done", "task", { status: "stopped" }));
    expect(stopped).not.toBe(completed);
    expect(stopped?.subagent?.status).toBe("stopped");
  });
});

it("shares the localized originLabel and re-exports it for chat callers", () => {
  expect(chatOriginLabel).toBe(originLabel);
  const origin = { workspaceId: "workspace", name: "Alpha" };
  expect(originLabel({ ...origin, role: "lead" })).toBe("Lead");
  expect(originLabel({ ...origin, role: "worker" })).toBe("Alpha");
  expect(originLabel({ ...origin, role: "peer" })).toBe("Alpha (lead)");
  expect(originLabel({ ...origin, role: "panel" })).toBe("Panel: Alpha");
});
