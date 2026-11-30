import { HostRegistry, type Host } from "../../../src/session/host";
import type { StreamEvent } from "../../../src/session/types";
import { Workspace, type WorkspaceCallbacks } from "../../../src/workspace/workspace";
import { FakeHost } from "../fakes";

export function workspaceRegistry(host: Host = new FakeHost()) {
  const registry = new HostRegistry();
  registry.register(host);
  return registry;
}

export const workspaceCallbacks: WorkspaceCallbacks = {
  onNewMessage: () => {},
  onStreamEvent: () => {},
  onMessageDone: () => {},
};

export function createWorkspace(
  host: Host,
  callbacks: Partial<WorkspaceCallbacks> = {},
  model = "gpt-5.6-terra",
  options: Parameters<Workspace["addAgent"]>[4] = { backend: "codex" },
  account?: string,
) {
  const registry = workspaceRegistry(host);
  const ws = new Workspace("ws-1", "test", "project", host.id, "/tmp", registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("A", model, "a", "#888", options, account);
  const emit = (event: Partial<StreamEvent>) =>
    ws.agents.get(agent.id)!.session.emit("event", event);
  return { ws, agent, registry, emit };
}
