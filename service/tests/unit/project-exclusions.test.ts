import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_OPTIONS } from "../../src/config/presets";
import { it, expect, onTestFinished } from "vitest";
import { connectClient, seededLeadTool, startSeededServer } from "./helpers/seeded-server";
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
  const running = await startSeededServer(base, base, MODEL_OPTIONS);
  onTestFinished(running.stop);
  running.send({ type: "create_workspace", name: "Manual", path: base });
  const lead = (await running.next("workspace_created")).workspace as { id: string };
  const manual = (await running.next("workspace_created")).workspace as { id: string };
  return {
    ...running,
    base,
    leadId: lead.id,
    workspaceId: manual.id,
  };
}

it("enforces exact and wildcard exclusions only for project dispatch", async () => {
  const { base, server, leadId, init, next, send, workspaceId, port } = await start([
    blocked,
    "gpt-6-luna*",
    "antigravity-acp/claude-*",
  ]);
  expect(server.modelDiscoverySnapshot().defaultModel).toBe(allowed);
  expect(await next("agent_added")).toMatchObject({
    workspaceId: leadId,
    agent: { model: allowed, avatar: "G" },
  });
  const call = seededLeadTool(server, leadId);
  const status = await call("project_status", {});
  expect(status).toContain(allowed);
  expect(status).toContain("General");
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
  await call("start_session", { title: "auto", cwd: base, task: "test" });
  expect(init.models).toContainEqual(expect.objectContaining({ id: blocked }));
  expect((init.config as { presets: unknown[] }).presets).toContainEqual(
    expect.objectContaining({ name: "Allen" }),
  );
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
  const { init: reopened } = await connectClient(port);
  expect(reopened.asides).toMatchObject([{ id: "aside", agents: [{ model: blocked }] }]);
}, 15000);

it("keeps manual session creation available with all dispatch models excluded", async () => {
  const { workspaceId, leadId, send, next, server, port } = await start(["*"]);
  const snapshot = server.modelDiscoverySnapshot();
  expect(snapshot.defaultModel).toBeNull();
  expect(snapshot.issues).toContainEqual(
    expect.objectContaining({ source: "projects.disabled_models" }),
  );
  const { init } = await connectClient(port);
  expect(init.workspaces).toContainEqual(expect.objectContaining({ id: leadId, agents: [] }));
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

it("guards raw and canonical disabled ACP models without creating an exclusion bypass and canonicalizes available defaults", async () => {
  const opus = "antigravity-acp/claude-opus-5-5";
  const opusHigh = "antigravity-acp/claude-opus-5-5-high";
  const flash = "antigravity-acp/gemini-3.8-flash";
  const catalog = [
    {
      id: opus,
      backend: "pi" as const,
      label: "Claude Opus 5.5",
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: flash,
      backend: "pi" as const,
      label: "Gemini 3.8 Flash",
      effortLevels: ["low", "medium", "high"],
    },
  ];

  async function boot(disabled: string[], defaultModel = opusHigh) {
    const base = testDirectory("acp-dispatch-guard-");
    writeFileSync(
      join(base, "config.toml"),
      `
[pi]
enabled = false
[projects]
model = "${defaultModel}"
disabled_models = ${JSON.stringify(disabled)}
[[agent_presets]]
name = "Perseus"
model = "${opusHigh}"
avatar = "P"
color = "silver"
[[agent_presets]]
name = "General"
avatar = "G"
color = "green"
`,
    );
    const running = await startSeededServer(base, base, catalog);
    onTestFinished(running.stop);
    running.send({ type: "create_project", root: null, cwd: base, name: "repo" });
    const lead = (await running.next("workspace_created")).workspace as { id: string };
    return { ...running, base, leadId: lead.id };
  }

  // Allowed legacy default canonicalizes cleanly without configured_model_unavailable.
  const ok = await boot([]);
  const okSnap = ok.server.modelDiscoverySnapshot();
  expect(okSnap.defaultModel).toBe(opus);
  expect(okSnap.issues.some((i) => i.code === "configured_model_unavailable")).toBe(false);
  expect(await ok.next("agent_added")).toMatchObject({
    workspaceId: ok.leadId,
    agent: { model: opus, effort: "high" },
  });

  // Disabling the canonical ID must also reject legacy -high requests and legacy presets.
  const canonicalBlocked = await boot([opus], flash);
  const callCanonical = seededLeadTool(canonicalBlocked.server, canonicalBlocked.leadId);
  expect(await callCanonical("project_status", {})).not.toContain("Perseus");
  await expect(
    callCanonical("start_session", {
      title: "blocked-canonical",
      cwd: canonicalBlocked.base,
      task: "test",
      model: opusHigh,
    }),
  ).rejects.toThrow(/disabled/i);

  // Disabling the raw legacy ID must not be bypassed by canonicalizing to opus.
  const rawBlocked = await boot([opusHigh], flash);
  const callRaw = seededLeadTool(rawBlocked.server, rawBlocked.leadId);
  expect(await callRaw("project_status", {})).not.toContain("Perseus");
  await expect(
    callRaw("start_session", {
      title: "blocked-raw",
      cwd: rawBlocked.base,
      task: "test",
      model: opusHigh,
    }),
  ).rejects.toThrow(/disabled/i);
  await expect(
    callRaw("start_session", {
      title: "allowed-canonical",
      cwd: rawBlocked.base,
      task: "test",
      model: opus,
    }),
  ).resolves.toContain(opus);
}, 20000);
