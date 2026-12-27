import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { Server } from "../../src/server/server";
import {
  closeHistory,
  loadWorkspaceMessages,
  readWorkspaceMetadata,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { emptyUsage } from "./fakes";
import { historyMessage } from "./helpers/history";
import { testDirectory } from "./helpers/temp-directory";

it("reconciles a vanished Pi subagent in an unopened archive", async () => {
  const base = testDirectory("yaat-cold-archive-");
  const workspaceId = "ws-siblings";
  const agentId = "agent-siblings";
  const taskId = "pi:lost/gone";
  const owner = historyMessage("owner", "Runner output", Date.now(), {
    agentId,
    events: [
      {
        kind: "subagent_start",
        content: "",
        subagent: { taskId, description: taskId, status: "running", cancellable: true },
      },
    ],
  });
  const state: WorkspaceState = {
    id: workspaceId,
    name: "subagents",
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
          sessionId: "parent",
          config: { cwd: base, backend: "pi" },
          usage: { ...emptyUsage },
          asyncTasks: [{ taskId, runId: "lost", asyncDir: path.join(base, "missing") }],
        },
      },
    ],
    messages: [owner],
  };
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  saveWorkspace(base, state);
  saveIndex(base, [workspaceId]);
  closeHistory(base);

  const server = new Server(0, base, base);
  try {
    await server.listening;
    await vi.waitFor(() => {
      const saved = loadWorkspaceMessages(base, workspaceId).find((m) => m.id === owner.id);
      expect(saved?.events).toMatchObject([
        { kind: "subagent_start", subagent: { taskId, status: "stopped" } },
        { kind: "subagent_done", subagent: { taskId, status: "stopped" } },
      ]);
      expect([...readWorkspaceMetadata(base)][0].agents[0].session.asyncTasks).toEqual([]);
    });
  } finally {
    await server.close();
    closeHistory(base);
  }
});
