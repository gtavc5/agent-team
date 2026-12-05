import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { localPiBinary } from "../local-pi";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";
import * as codex from "../../src/session/codex";
import { LocalHost } from "../../src/session/host";
import type { UiDialogRequest } from "../../src/session/types";
afterEach(() => vi.restoreAllMocks());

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
  one.send({ type: "create_project", root: null, name: "dialog project" });
  const { project } = await one.next("project_updated");
  expect(project).toMatchObject({ root: null, schemaVersion: 2 });
  const { leadWorkspaceId: workspaceId } = project as { leadWorkspaceId: string };
  one.send({
    type: "add_agent",
    workspaceId,
    name: "Pi Dialog",
    model: "demo/model",
    avatar: "",
    color: "",
  });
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
