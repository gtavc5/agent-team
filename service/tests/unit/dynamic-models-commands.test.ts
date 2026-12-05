import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { localPiBinary } from "../local-pi";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";
import { DEPLOY_RETRY } from "../../src/server/deploy-control";
import * as codex from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import type { PiAvailableModel } from "../../src/config/presets";
import type { UiDialogRequest, UiDialogResponse } from "../../src/session/types";
import { FakeSession } from "./fakes";

class Session extends FakeSession {
  models: PiAvailableModel[] = [];
  levels?: string[];
  setEffort(level: string) {
    this.getState().config.effort = level;
  }
  current?: UiDialogRequest;
  getAvailableModels() {
    return this.models;
  }
  getAvailableThinkingLevels() {
    return this.levels;
  }
  reply = vi.fn<(value: UiDialogResponse) => void>();
  respondToUiDialog(id: string, value: UiDialogResponse) {
    if (this.current?.requestId !== id) return "not_found" as const;
    if (typeof value.confirmed !== "boolean") return "invalid" as const;
    const resolved = this.current;
    this.current = undefined;
    this.reply(value);
    this.emit("ui_dialog_resolved", resolved);
    return "accepted" as const;
  }
}

type Client = Awaited<ReturnType<typeof connectClient>>;

async function createProject({ send, next }: Client, name: string, cwd?: string) {
  send({ type: "create_project", root: null, cwd, name });
  const project = (await next("project_updated")).project as { leadWorkspaceId: string };
  expect(project).toMatchObject({ root: null, schemaVersion: 2 });
  return project.leadWorkspaceId;
}

function addAgent(
  { send }: Client,
  workspaceId: string,
  name: string,
  model: string,
  effort?: string,
) {
  send({ type: "add_agent", workspaceId, name, model, effort, avatar: "", color: "" });
}

afterEach(() => vi.restoreAllMocks());

it("isolates commands, merges runtime models, refreshes thinking levels and consumes one current dialog reply", async () => {
  const base = testDirectory("yaat-dynamic-ws-");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\n");
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
    {
      id: "provider/boot",
      provider: "provider",
      modelId: "boot",
      effortLevels: ["minimal", "xhigh"],
    },
  ]);
  const sessions = new Map<string, Session>();
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation((id, config) => {
    const s = new Session(config);
    sessions.set(id, s);
    return s;
  });
  await using one = await startSeededServer(base);
  expect(one.init.models).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "provider/boot", effortLevels: ["minimal", "xhigh"] }),
    ]),
  );
  const workspaceId = await createProject(one, "no git", base);
  addAgent(one, workspaceId, "Invalid", "provider/boot", "high");
  expect(await one.next("error")).toMatchObject({
    message: "provider/boot has no effort high",
  });
  addAgent(one, workspaceId, "Pi A", "provider/model-a", "max");
  addAgent(one, workspaceId, "Pi B", "provider/model-b");
  await vi.waitFor(() => expect(sessions.size).toBe(3));
  const [, [a, sa], [b, sb]] = [...sessions];
  const command = (content: string) =>
    one.send({ type: "send_message", workspaceId, target: a, content });
  command("/effort");
  await vi.waitFor(() => {
    const message = one.all("new_message").at(-1)?.message as { content?: string } | undefined;
    expect(message?.content).toContain("not yet known");
  });
  command("/model provider/boot");
  command("/effort xhigh");
  await vi.waitFor(() =>
    expect(one.all("agent_updated").at(-1)?.agent).toMatchObject({
      id: a,
      effort: "xhigh",
      effortLevels: ["minimal", "xhigh"],
    }),
  );
  for (const [session, modelId] of [
    [sa, "model-a"],
    [sb, "model-b"],
  ] as const)
    session.models = [{ id: `provider/${modelId}`, provider: "provider", modelId }];
  sa.emit("commands", [
    { source: "extension", name: "a-only" },
    { source: "skill", name: "model" },
    { source: "extension", name: "goal" },
  ]);
  sb.emit("commands", [{ source: "skill", name: "b-only" }]);
  await vi.waitFor(() =>
    expect(one.all("models_update").at(-1)?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "provider/model-a", backend: "pi" }),
        expect.objectContaining({ id: "provider/model-b", backend: "pi" }),
      ]),
    ),
  );
  sa.levels = ["low", "high"];
  sa.emit("thinking_levels");
  await vi.waitFor(() =>
    expect(one.all("agent_updated").at(-1)?.agent).toMatchObject({
      id: a,
      effortLevels: ["low", "high"],
    }),
  );
  command("/goal status");
  await vi.waitFor(() =>
    expect(one.all("new_message").at(-1)?.message).toMatchObject({ content: "/goal is disabled." }),
  );
  expect(sa.sent).toEqual([]);
  const owner = { workspaceId, agentId: a, processGeneration: 7 };
  const dialog: UiDialogRequest = {
    ...owner,
    requestId: "same-request-id",
    method: "confirm",
    title: "Permission",
    timeoutMs: 1000,
    createdAt: Date.now(),
    expiresAt: Date.now() + 1000,
  };
  const status = { key: "progress", text: "Ready" };
  const snapshot = {
    pendingDialogs: [dialog],
    extensionUi: [{ ...owner, statuses: [status], widgets: [] }],
  };
  const change = { kind: "status", ...status };
  sa.emit("extension_ui", { ...owner, change });
  sa.current = dialog;
  sa.emit("ui_dialog_request", dialog);
  expect(await one.next("extension_ui")).toMatchObject({ event: { ...owner, change } });
  expect(await one.next("ui_dialog_request")).toEqual({ type: "ui_dialog_request", dialog });
  const two = await connectClient(one.port);
  const init = two.init;
  expect(init).toMatchObject(snapshot);
  const commandMap = init.commandsByAgent as Record<
    string,
    Record<string, Array<{ name: string; source: string }>>
  >;
  const commands = (id: string) => commandMap[workspaceId][id].map((c) => `${c.source}:${c.name}`);
  expect(commands(a)).toEqual(
    expect.arrayContaining(["extension:a-only", "panel:model", "skill:model"]),
  );
  for (const hidden of ["skill:b-only", "extension:goal"])
    expect(commands(a)).not.toContain(hidden);
  expect(commands(b)).toContain("skill:b-only");
  two.send({ type: "open_workspace", workspaceId });
  expect(await two.next("workspace_messages")).toMatchObject(snapshot);
  const reply = {
    type: "ui_dialog_response",
    ...owner,
    requestId: dialog.requestId,
  };
  const resolved = { type: "ui_dialog_resolved", ...owner, requestId: dialog.requestId };
  one.send({ ...reply, processGeneration: 6, confirmed: false });
  expect(await one.next("ui_dialog_resolved")).toEqual({ ...resolved, processGeneration: 6 });
  expect(two.all("ui_dialog_resolved")).toEqual([]);
  one.send({ ...reply, value: "invalid confirm" });
  expect(await one.next("ui_dialog_rejected")).toEqual({
    ...resolved,
    type: "ui_dialog_rejected",
    reason: "Check your answer and try again.",
  });
  one.server["bootFence"] = "booting";
  one.send({ ...reply, confirmed: true });
  expect(await one.next("ui_dialog_rejected")).toMatchObject({ ...owner, reason: DEPLOY_RETRY });
  one.server["bootFence"] = undefined;
  expect(two.all("ui_dialog_rejected")).toEqual([]);
  one.send({ ...reply, confirmed: true });
  two.send({ ...reply, confirmed: true });
  for (const client of [one, two])
    expect(await client.next("ui_dialog_resolved")).toEqual(resolved);
  expect(sa.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ confirmed: true }));
  one.send({ type: "remove_agent", workspaceId, agentId: a });
  await vi.waitFor(() =>
    expect(one.frames).toContainEqual({
      type: "agent_commands_update",
      workspaceId,
      agentId: a,
      commands: [],
    }),
  );
  const again = (await connectClient(one.port)).init;
  expect((again.commandsByAgent as typeof commandMap)[workspaceId][a]).toBeUndefined();
  expect(again).toMatchObject({ extensionUi: [], pendingDialogs: [] });
});

it.skipIf(!localPiBinary)(
  "round trips an actual Pi extension_ui_request with two WebSocket clients",
  roundTripPiDialog,
  30_000,
);

async function roundTripPiDialog() {
  const base = testDirectory("yaat-real-dialog-");
  fs.writeFileSync(path.join(base, "config.toml"), "");
  const home = path.join(base, "pi-home");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "settings.json"), '{"packages":[]}');
  const extension = path.join(base, "confirm.mjs");
  const answers = path.join(base, "answers");
  fs.writeFileSync(
    extension,
    `import fs from "node:fs";
export default (pi) => {
  pi.on("input", async (_event, ctx) => {
    const accepted = await ctx.ui.confirm("Real Pi confirmation", "Confirm once", { timeout: 5000 });
    fs.appendFileSync(${JSON.stringify(answers)}, JSON.stringify(accepted));
    return { action: "handled" };
  });
};`,
  );
  // eslint-disable-next-line @typescript-eslint/unbound-method -- The wrapper supplies the actual LocalHost receiver.
  const createSession = LocalHost.prototype.createSession;
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(function (
    this: LocalHost,
    id,
    config,
  ) {
    return createSession.call(
      this,
      id,
      config.backend === "pi"
        ? {
            ...config,
            model: undefined,
            piAgentDir: home,
            piArgs: ["-e", extension],
            piBinary: localPiBinary,
          }
        : config,
    );
  });
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
    cliAvailable: true,
    authenticated: true,
    status: "authenticated",
    accountType: "apiKey",
    checkedAt: Date.now(),
  });
  await using one = await startSeededServer(base);
  const workspaceId = await createProject(one, "dialog project");
  addAgent(one, workspaceId, "Pi Dialog", "demo/model");
  await one.next("agent_added"); // project lead
  const { id: agentId, name } = (await one.next("agent_added")).agent as {
    id: string;
    name: string;
  };
  expect(name).toBe("Pi Dialog");
  one.send({ type: "send_message", workspaceId, target: agentId, content: "prompt" });
  const dialog = (await one.next("ui_dialog_request", 10_000)).dialog as UiDialogRequest;
  expect(dialog).toMatchObject({
    workspaceId,
    agentId,
    title: "Real Pi confirmation",
    method: "confirm",
  });
  const two = await connectClient(one.port);
  expect(two.init.pendingDialogs).toEqual([dialog]);
  const { requestId, processGeneration } = dialog;
  const reply = {
    type: "ui_dialog_response",
    workspaceId,
    agentId,
    requestId,
    processGeneration,
    confirmed: true,
  };
  one.send({ ...reply, confirmed: "yes" });
  expect(await one.next("ui_dialog_rejected")).toMatchObject({ requestId, processGeneration });
  one.send(reply);
  await two.next("ui_dialog_resolved");
  two.send(reply);
  await two.next("ui_dialog_resolved");
  await vi.waitFor(() => expect(fs.readFileSync(answers, "utf8")).toBe("true"));
  await vi.waitFor(() => expect(one.all("ui_dialog_resolved")).toHaveLength(1));
}
