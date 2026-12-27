import { expect, it } from "vitest";
import { globalCommands } from "../../src/workspace/commands";
import { FakeHost } from "./fakes";
import { createWorkspace } from "./helpers/workspace-fixture";

it("discovers and runs /goal set, show, and clear on Codex", async () => {
  expect(globalCommands).toContainEqual(expect.objectContaining({ name: "goal" }));
  const host = new FakeHost();
  const { ws } = createWorkspace(host, {}, "gpt-6-astra");
  const session = host.lastSession!;

  await ws.sendMessage("/goal finish everything");
  expect(ws.getInfo().agents[0].goal).toBe("finish everything");
  expect(session.sent[0]).toContain("create_goal");
  expect(session.sent[0]).toContain("Objective:\nfinish everything");

  session.isRunning = false;
  session.emit("event", { kind: "result", content: "Started goal." });

  await ws.sendMessage("/goal show");
  expect(session.sent).toHaveLength(1);
  expect(ws.messages.at(-1)?.content).toContain("> finish everything");

  await ws.sendMessage("/goal clear");
  expect(ws.getInfo().agents[0].goal).toBeNull();
  expect(session.sent[1]).toContain("update_goal");
  await ws.dispose();
});
