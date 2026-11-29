import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { Server } from "../../src/server/server";
import {
  closeHistory,
  loadWorkspaceMessages,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { HistoryIndex } from "../../src/workspace/history-index";
import { historyFile, historyIndexFile } from "../../src/workspace/state";
import type { Message, WorkspaceState } from "../../src/workspace/workspace";
import { testDirectory } from "./helpers/temp-directory";
import { emptyPiUsage } from "./helpers/pi-test-scenarios";

it("loads archived history on cold completion and indexes retained output under the correct sibling", async () => {
  const base = testDirectory("yaat-cold-archive-");
  const workspaceId = "ws-siblings",
    agentId = "agent-siblings",
    runId = "async-run",
    sessionId = "parent";
  fs.writeFileSync(path.join(base, "config.toml"), "");
  const steps = ["alpha", "beta"].map((workflowKey) => ({
    childId: "",
    workflowKey,
    agent: workflowKey,
    status: "completed",
    savedOutputPath: workflowKey + ".md",
  }));
  for (const step of steps)
    fs.writeFileSync(path.join(base, step.savedOutputPath), step.agent + " final answer");
  fs.writeFileSync(path.join(base, "status.json"), JSON.stringify({ sessionId, runId, steps }));
  const asyncTasks = steps.map((step) => ({
    taskId: `pi:${runId}/${step.workflowKey}`,
    runId,
    asyncDir: base,
  }));
  const owner: Message = {
    id: "owner",
    kind: "agent",
    agentId,
    content: "Runner output",
    status: "done",
    timestamp: Date.now(),
    events: asyncTasks.map(({ taskId }) => ({
      kind: "subagent_start",
      content: "",
      subagent: { taskId, description: taskId, status: "running" },
    })),
  };
  const state: WorkspaceState = {
    id: workspaceId,
    name: "archive",
    project: "demo",
    hostId: "local",
    cwd: base,
    createdAt: owner.timestamp,
    archivedAt: Date.now(),
    projectLink: { projectId: "old-project", role: "worker" },
    agents: [
      {
        id: agentId,
        name: "Pi",
        model: "test/model",
        avatar: "",
        color: "",
        isDefault: true,
        session: {
          sessionId,
          config: { cwd: base, backend: "pi" },
          usage: { ...emptyPiUsage },
          asyncTasks,
        },
      },
    ],
    messages: [owner],
  };
  saveWorkspace(base, state);
  saveIndex(base, [workspaceId]);
  closeHistory(base);
  const server = new Server(0, base, base);
  try {
    await server.listening;
    await vi.waitFor(() => {
      const saved = loadWorkspaceMessages(base, workspaceId).find((m) => m.id === owner.id);
      expect(
        saved?.events
          ?.filter((e) => e.kind === "subagent_start")
          .every((e) => !e.subagent?.events?.length),
      ).toBe(true);
      expect(
        saved?.events
          ?.filter((e) => e.kind === "subagent_start")
          .map((e) => [e.subagent?.taskId, e.subagent?.status, e.subagent?.summary]),
      ).toEqual(
        steps.map((step, i) => [asyncTasks[i].taskId, "completed", step.agent + " final answer"]),
      );
    });
  } finally {
    await server.close();
    closeHistory(base);
  }
  const index = new HistoryIndex(historyIndexFile(base), historyFile(base));
  try {
    expect(index.sync(5000)).toBe(true);
    for (const [i, step] of steps.entries()) {
      const { hits } = index.search({
        terms: [step.agent + " final answer"],
        kinds: ["said"],
        depth: "subagents",
        limit: 10,
      });
      expect(hits.map((h) => h.subagentTaskId)).toEqual([asyncTasks[i].taskId]);
    }
  } finally {
    index.close();
  }
});
