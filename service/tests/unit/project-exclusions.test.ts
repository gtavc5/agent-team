import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, expect, onTestFinished } from "vitest";
import { seededLeadTool, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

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
