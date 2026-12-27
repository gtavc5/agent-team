import { expect, it } from "vitest";
import { originLabel } from "../../../shared/workspace-types";
import { ProjectManager } from "../../src/project/manager";
import {
  TranscriptWire,
  newMessageFrame,
  workspaceMessagesFrame,
} from "../../src/server/transcript-wire";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { HistoryResidency } from "../../src/workspace/history-residency";
import { Workspace } from "../../src/workspace/workspace";
import { setupProjects } from "./projectHarness";

function setup() {
  const h = setupProjects();
  const { project, lead } = h.create("Atlas");
  const chat = new Workspace("ws-chat", "Ideas", "repo", "local", h.root, h.registry);
  h.workspaces.set(chat.id, chat);
  h.host.addAgent(chat, "Assistant", "gpt-5.4", "a", "#333");
  const send = (sender: Workspace, target: string) =>
    h.call(sender, "message_project", { project_id: target, message: "investigate" });
  return { ...h, project, lead, chat, send };
}

it("accepts Chat replies only from a contacted Lead and preserves the grant and identity on reload", async () => {
  const h = setup();
  const { lead, project, chat, send } = h;
  expect(await h.call(lead, "list_projects", {})).not.toContain(chat.id);
  await expect(send(lead, chat.id)).rejects.toThrow(/replying/);
  await send(chat, project.id);
  const prompt = h.session(lead).sent.at(-1);
  expect(prompt).toContain('Chat agent "Ideas"');
  expect(prompt).toContain(`message_project(project_id="${chat.id}"`);
  expect(prompt).toContain("read-only");
  expect(prompt).toContain("verify");
  const live = newMessageFrame(
    lead.id,
    lead.getMessages().find((m) => m.from)!,
  ).message.from!;
  expect(originLabel(live)).toBe("Ideas (chat)");
  h.endTurn(lead);
  h.store(lead, lead.getMessages());
  const back = h.restart(lead);
  h.manager.close();
  const manager = new ProjectManager(h.base, h.host);
  const registry = new WorkspaceRegistry();
  registry.add(back);
  const residency = new HistoryResidency(h.base, registry, (error) => {
    throw new Error(error);
  });
  try {
    h.session(back).setPanelTools(manager.toolsFor(back));
    await send(back, chat.id);
    expect(originLabel(chat.getMessages().find((m) => m.from)!.from!)).toBe("Atlas (lead)");
    expect(workspaceMessagesFrame(back, null, 50).messages.find((m) => m.from)!.from).toEqual(live);
    expect(new TranscriptWire(registry, residency).listTurns(back.id, "req")).toMatchObject({
      turns: [{ senderName: "Ideas", senderRole: "chat" }],
    });
    h.endTurn(chat);
    expect(h.host.archiveWorkspace(chat)).toBe(true);
    await expect(send(back, chat.id)).rejects.toThrow(/archived/);
    expect(chat.isArchived).toBe(true);
    h.host.removeWorkspace(chat.id);
    await expect(send(back, chat.id)).rejects.toThrow(/not found/);
  } finally {
    manager.close();
    await residency.close();
  }
});

it("counts both directions against the same peer limit after promotion", async () => {
  const { chat, lead, project, send, manager, endTurn } = setup();
  for (let i = 0; i < 3; i++) {
    await send(chat, project.id);
    endTurn(lead);
    await send(lead, chat.id);
    endTurn(chat);
  }
  const promoted = manager.planAttachment(chat);
  chat.projectLink = { projectId: promoted.id, role: "lead" };
  manager.publishAttachment(promoted, chat);
  await expect(send(lead, promoted.id)).rejects.toThrow(/6 messages/);
});
