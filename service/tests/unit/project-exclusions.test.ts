import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_OPTIONS } from "../../src/config/presets";
import { it, expect, onTestFinished } from "vitest";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";

const blocked = "gpt-6.3-astra[1m]";
const allowed = "gpt-6.2-sol[1m]";

async function start(patterns: string[]) {
  const base = testDirectory("dispatch-");
  writeFileSync(
    join(base, "config.toml"),
    `
[pi]
enabled = false
[projects]
model = "${blocked}"
disabled_models = ${JSON.stringify(patterns)}
disabled_presets = ["Allen"]
[[agent_presets]]
name = "Private"
model = "${blocked}"
avatar = "P"
color = "red"
when_to_use = "private hint"
[[agent_presets]]
name = "Allen"
model = "${allowed}"
avatar = "A"
color = "blue"
[[agent_presets]]
name = "General"
avatar = "G"
color = "green"
`,
  );
  const state = {
    name: "Parent",
    project: "repo",
    hostId: "local",
    cwd: base,
    createdAt: Date.now(),
    agents: [],
    messages: [],
  };
  saveWorkspace(base, { ...state, id: "parent" });
  saveWorkspace(base, {
    ...state,
    id: "aside",
    aside: {
      parentWorkspaceId: "parent",
      anchorMessageId: "anchor",
      anchor: { messageId: "anchor", author: "You", content: "Question" },
      advisors: {},
    },
  });
  saveIndex(base, ["parent", "aside"]);
  closeHistory(base);
  const { server, port, stop } = await startSeededServer(base);
  onTestFinished(stop);
  // Use the pinned native catalog offline. No account probe or model turn is needed.
  server["catalog"].models.push(...MODEL_OPTIONS);
  const running = await connectClient(port);
  running.send({ type: "create_workspace", name: "Manual", path: base });
  const lead = (await running.next("workspace_created")).workspace as { id: string };
  const manual = (await running.next("workspace_created")).workspace as { id: string };
  return {
    ...running,
    base,
    server,
    lead: server["registry"].root(lead.id)!,
    workspaceId: manual.id,
  };
}

it("enforces exact and wildcard exclusions only for project dispatch", async () => {
  const { base, server, lead, init, next, send, workspaceId } = await start([
    blocked,
    "gpt-6-luna*",
    "antigravity-acp/claude-*",
  ]);
  expect(server.modelDiscoverySnapshot().defaultModel).toBe(allowed);
  expect(lead.resolveAgent()?.info).toMatchObject({ model: allowed, avatar: "G" });
  const tools = server["projects"].toolsFor(lead).tools;
  const call = (name: string, args: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.handler(args);
  const status = await call("project_status", {});
  expect(status).toContain(allowed);
  expect(status).toContain('"General"');
  expect(status).not.toMatch(/Private|private hint|Allen|gpt-6\.3-astra|gpt-6-luna/);
  for (const choice of [
    { model: blocked },
    { model: "gpt-6-luna[1m]" },
    { model: "antigravity-acp/claude-opus" },
    { preset: "Private", model: allowed },
    { preset: "Allen" },
  ]) {
    await expect(
      call("start_session", { title: "excluded", cwd: base, task: "test", ...choice }),
    ).rejects.toThrow(/disabled|Unknown preset/);
  }
  // Reserve the immediate slot so the real worker stays queued throughout this test.
  server["projects"].takeStartSlot();
  await call("start_session", { title: "auto", cwd: base, task: "test" });
  expect(init.models).toContainEqual(expect.objectContaining({ id: blocked }));
  expect((init.config as { presets: unknown[] }).presets).toContainEqual(
    expect.objectContaining({ name: "Allen" }),
  );
  await next("agent_added");
  expect((await next("agent_added")).agent).toMatchObject({ name: "General", model: allowed });
  send({
    type: "add_agent",
    workspaceId,
    name: "Private",
    model: blocked,
    avatar: "P",
    color: "red",
    effort: "persistent",
  });
  const agent = (await next("agent_added")).agent as { id: string };
  expect(agent).toMatchObject({ model: blocked, effort: "persistent" });
  for (const model of [allowed, blocked]) {
    send({ type: "send_message", workspaceId, target: agent.id, content: `/model ${model}` });
    expect((await next("agent_updated")).agent).toMatchObject({ model });
  }
  send({
    type: "aside_invite",
    asideId: "aside",
    advisor: { name: "Private", model: blocked },
    requestId: "invite",
  });
  expect(await next("aside_result")).toMatchObject({ ok: true, newAgentName: "Private" });
  expect(server["registry"].aside("aside")?.resolveAgent()?.info.model).toBe(blocked);
}, 15000);

it("keeps manual session creation available with all dispatch models excluded", async () => {
  const { workspaceId, lead, send, next, server } = await start(["*"]);
  const snapshot = server.modelDiscoverySnapshot();
  expect(snapshot.defaultModel).toBeNull();
  expect(snapshot.issues).toContainEqual(
    expect.objectContaining({ source: "projects.disabled_models" }),
  );
  expect(lead.agents.size).toBe(0);
  send({
    type: "add_agent",
    workspaceId,
    name: "Private",
    model: blocked,
    avatar: "P",
    color: "red",
  });
  expect((await next("agent_added")).agent).toMatchObject({ model: blocked });
}, 15000);
