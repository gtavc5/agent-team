import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import { originLabel } from "../../../shared/workspace-types";
import { ProjectStore } from "../../src/project/store";
import { newMessageFrame, workspaceMessagesFrame } from "../../src/server/transcript-wire";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { Workspace } from "../../src/workspace/workspace";
import { savedAgent, SEEDED_CODEX_MODELS, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

function seedAtlasAndChat() {
  const base = testDirectory("agent-team-chat-peer-");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  const root = path.join(base, "repo");
  fs.mkdirSync(root, { recursive: true });
  const store = new ProjectStore(base);
  const project = store.create("Atlas", root);
  project.lead = { workspaceId: "ws-lead", hostId: "local" };
  store.save(project);
  const now = Date.now();
  saveWorkspace(base, {
    id: "ws-lead",
    name: "Atlas",
    project: "repo",
    hostId: "local",
    cwd: root,
    agents: [savedAgent("a-lead", "Lead", root)],
    createdAt: now,
    archivedAt: null,
    projectLink: { projectId: project.id, role: "lead" },
    messages: [],
  });
  saveWorkspace(base, {
    id: "ws-chat",
    name: "Ideas",
    project: "repo",
    hostId: "local",
    cwd: root,
    agents: [savedAgent("a-chat", "Assistant", root)],
    createdAt: now,
    archivedAt: null,
    messages: [],
  });
  saveIndex(base, ["ws-lead", "ws-chat"]);
  closeHistory(base);
  return { base, project };
}

function holdAgents(...workspaces: Workspace[]) {
  const until = Date.now() + 60_000;
  for (const w of workspaces) {
    const id = w.resolveAgent()?.info.id;
    if (id) w.pauseAgent(id, until);
  }
}

it("accepts Chat replies only from a contacted Lead and preserves the grant and identity on reload", async () => {
  const { base, project } = seedAtlasAndChat();
  let liveFrom!: NonNullable<ReturnType<typeof newMessageFrame>["message"]["from"]>;
  {
    await using run = await startSeededServer(base, base, SEEDED_CODEX_MODELS);
    const manager = run.server["projects"];
    const lead = run.server["registry"].root("ws-lead")!;
    const chat = run.server["registry"].root("ws-chat")!;
    holdAgents(lead, chat);
    const call = (w: Workspace, tool: string, args: Record<string, unknown> = {}) =>
      manager
        .toolsFor(w)
        .tools.find((t) => t.name === tool)!
        .handler(args);
    const send = (sender: Workspace, target: string) =>
      call(sender, "message_project", { project_id: target, message: "investigate" });

    expect(await call(lead, "list_projects", {})).not.toContain(chat.id);
    await expect(send(lead, chat.id)).rejects.toThrow(/replying/);
    await send(chat, project.id);
    const delivered = lead.getMessages().find((m) => m.from)!;
    const prompt = delivered.queuedEnvelope?.text;
    expect(prompt).toContain('Chat agent "Ideas"');
    expect(prompt).toContain(`message_project(project_id="${chat.id}"`);
    expect(prompt).toContain("read-only");
    expect(prompt).toContain("verify");
    liveFrom = newMessageFrame(lead.id, delivered).message.from!;
    expect(originLabel(liveFrom)).toBe("Ideas (chat)");
    // Mark the inbound peer prompt as delivered so it persists across restart without re-dispatching.
    delivered.status = "done";
    delete delivered.queuedEnvelope;
    delete delivered.queuedFor;
    run.server["residency"].flush(lead.id);
  }

  await using fresh = await startSeededServer(base, base, SEEDED_CODEX_MODELS);
  const manager = fresh.server["projects"];
  const back = fresh.server["registry"].root("ws-lead")!;
  const chat = fresh.server["registry"].root("ws-chat")!;
  holdAgents(back, chat);
  const send = (sender: Workspace, target: string) =>
    manager
      .toolsFor(sender)
      .tools.find((t) => t.name === "message_project")!
      .handler({ project_id: target, message: "investigate" });

  await send(back, chat.id);
  const reply = chat.getMessages().find((m) => m.from)!;
  expect(originLabel(reply.from!)).toBe("Atlas (lead)");
  expect(workspaceMessagesFrame(back, null, 50).messages.find((m) => m.from)!.from).toEqual(
    liveFrom,
  );
  expect(fresh.server["transcript"].listTurns(back.id, "req")).toMatchObject({
    turns: [{ senderName: "Ideas", senderRole: "chat" }],
  });

  // Settle chat before archiving through the real host boundary.
  reply.status = "done";
  delete reply.queuedEnvelope;
  delete reply.queuedFor;
  chat.endPause(chat.resolveAgent()!.info.id);
  expect(fresh.server["workspaceHub"].projectHost().archiveWorkspace(chat)).toBe(true);
  await expect(send(back, chat.id)).rejects.toThrow(/archived/);
  expect(chat.isArchived).toBe(true);
  fresh.server["workspaceHub"].removeWorkspace(chat.id);
  await expect(send(back, chat.id)).rejects.toThrow(/not found/);
});

it("counts both directions against the same peer limit after promotion", async () => {
  const { base, project } = seedAtlasAndChat();
  await using run = await startSeededServer(base, base, SEEDED_CODEX_MODELS);
  const manager = run.server["projects"];
  const lead = run.server["registry"].root("ws-lead")!;
  const chat = run.server["registry"].root("ws-chat")!;
  holdAgents(lead, chat);
  const send = (sender: Workspace, target: string) =>
    manager
      .toolsFor(sender)
      .tools.find((t) => t.name === "message_project")!
      .handler({ project_id: target, message: "investigate" });

  for (let i = 0; i < 3; i++) {
    await send(chat, project.id);
    await send(lead, chat.id);
  }
  const promoted = manager.planAttachment(chat);
  chat.projectLink = { projectId: promoted.id, role: "lead" };
  manager.publishAttachment(promoted, chat);
  await expect(send(lead, promoted.id)).rejects.toThrow(/6 messages/);
});
