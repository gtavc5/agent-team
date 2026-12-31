import { expect, it, onTestFinished } from "vitest";
import { LocalHost } from "../../src/session/host";
import { Workspace, type WorkspaceEvent } from "../../src/workspace/workspace";
import { userMessage } from "./helpers/history";
import { testDirectory } from "./helpers/temp-directory";
import { createWorkspace, workspaceRegistry } from "./helpers/workspace-fixture";

function localHost() {
  const host = new LocalHost("local", "Local");
  onTestFinished(() => host.close());
  return host;
}

it("keeps the newest extension snapshot and resolves each dropped dialog once", async () => {
  const host = localHost();
  const { ws, agent } = createWorkspace(host, {}, "model", { backend: "pi" });
  const session = ws.agents.get(agent.id)!.session;
  const seen: WorkspaceEvent[] = [];
  ws.on((event) => seen.push(event));
  for (const processGeneration of [2, 1]) {
    session.emit("extension_ui", {
      processGeneration,
      change: { kind: "status", key: "k", text: String(processGeneration) },
    });
  }
  expect(ws.getExtensionUi()).toMatchObject([{ processGeneration: 2, statuses: [{ text: "2" }] }]);
  expect(seen.map((e) => e.type)).toEqual(["extension_ui"]);

  const request = { processGeneration: 2, requestId: "r1", method: "confirm", title: "Continue?" };
  session.emit("ui_dialog_request", request);
  const second = ws.addAgent("B", "model", "", "#000", { backend: "pi" });
  ws.agents.get(second.id)!.session.emit("ui_dialog_request", request);
  expect(ws.getPendingDialogs().map((d) => d.agentId)).toEqual([agent.id, second.id]);
  expect(
    ws.respondToUiDialog(agent.id, 2, "r1", { requestId: "r1", confirmed: true }, "lead"),
  ).toBe("forbidden");
  ws.removeAgent(agent.id);
  session.emit("ui_dialog_resolved", request);
  expect(ws.getPendingDialogs().map((d) => d.agentId)).toEqual([second.id]);
  expect(ws.respondToUiDialog(agent.id, 2, "r1", { requestId: "r1", confirmed: true })).toBe(
    "not_found",
  );
  await ws.dispose();
  expect(ws.hasPendingDialogs).toBe(false);
  const resolved = seen.filter((e) => e.type === "ui_dialog_resolved");
  expect(resolved.map((e) => e.reason)).toEqual(["stopped", "stopped"]);
  expect(resolved.map((e) => e.dialog)).toEqual(
    [agent.id, second.id].map((agentId) => ({
      workspaceId: ws.id,
      agentId,
      processGeneration: 2,
      requestId: "r1",
    })),
  );
});

it("preserves Aside topic and reply summaries through eviction and restore", () => {
  const host = localHost();
  const registry = workspaceRegistry(host);
  const cwd = testDirectory("yaat-aside-summary-");
  const ws = new Workspace(
    "aside",
    "Aside",
    "project",
    "local",
    cwd,
    registry,
    undefined,
    undefined,
    undefined,
    {
      parentWorkspaceId: "parent",
      anchorMessageId: "anchor",
      anchor: { messageId: "anchor", author: "Lead", content: "hi" },
      advisors: {},
    },
  );
  ws.addAgent("Oracle", "model", "", "#000", { backend: "pi" });
  ws.setMessages([userMessage("u1", "question", 1)]);
  const summary = ws.getInfo(false).aside;
  expect(summary).toMatchObject({ turnCount: 1, topicPreview: "question" });
  ws.unloadMessages();
  expect(ws.getInfo(false).aside).toEqual(summary);
  const restored = Workspace.fromState(ws.getState(), registry);
  expect(restored.getInfo(false).aside).toEqual(summary);
});

it("unsubscribes from workspace notifications", () => {
  const { ws, agent } = createWorkspace(localHost(), {}, "model", { backend: "pi" });
  const seen: WorkspaceEvent[] = [];
  const off = ws.on((event) => seen.push(event));
  ws.removeAgent(agent.id);
  expect(seen.some((e) => e.type === "commands_update" && e.agentId === agent.id)).toBe(true);
  const count = seen.length;
  off();
  const second = ws.addAgent("B", "model", "", "#000", { backend: "pi" });
  ws.removeAgent(second.id);
  expect(seen).toHaveLength(count);
});

it("rejects writes to restored sealed workspaces and releases their host handles", async () => {
  const host = localHost();
  const { ws, registry } = createWorkspace(host, {}, "openai-codex/gpt-6.2-sol", { backend: "pi" });
  await ws.seal();
  const restored = Workspace.fromState(ws.getState(), registry);
  expect(restored.deployBusyReason).toBeUndefined();
  await expect(restored.sendMessage("work")).rejects.toThrow("Workspace no longer accepts writes");
  expect([...host.getLiveBackends()]).toEqual(["pi"]);
  await restored.releaseSealedSessions();
  expect([...host.getLiveBackends()]).toEqual([]);
});
