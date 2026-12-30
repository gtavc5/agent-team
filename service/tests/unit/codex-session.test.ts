// @module-tag mixed-tier
import { expect, it } from "vitest";
import { PassThrough } from "node:stream";
import {
  readAppServerMessages,
  type RpcMessage,
  type ThreadTokenUsage,
} from "../../src/session/codex-rpc";
import { codexFrames, loadHarness } from "./fixtures/codex-wire";

it("delivers completed commands with Unicode separators and the final turn before stdout closes", async () => {
  const frames = codexFrames("steer-late-command");
  const command = frames.find(
    (frame) => frame.method === "item/completed" && frame.params.item?.type === "commandExecution",
  );
  const turn = frames.find((frame) => frame.method === "turn/completed");
  if (command?.params.item?.type !== "commandExecution" || !turn)
    throw new Error("missing recorded command or turn");
  command.params.item.aggregatedOutput = "apricot\u2028✓\u2029\n";
  const stdout = new PassThrough();
  const received: RpcMessage[] = [];
  readAppServerMessages(stdout, (message) => received.push(message));
  const atEnd = new Promise<RpcMessage[]>((resolve) =>
    stdout.once("end", () => resolve([...received])),
  );
  const row = Buffer.from(JSON.stringify(command));
  const split = row.indexOf("\u2028") + 1;
  stdout.write(row.subarray(0, split));
  stdout.write(row.subarray(split));
  stdout.end(`\r\nbad\r${JSON.stringify(turn)}\n${JSON.stringify(turn)}`);
  expect(await atEnd).toEqual([command, turn]);
});

it("excludes reasoning tokens from the active Codex context", { tags: ["fast"] }, async () => {
  const harness = await loadHarness();
  const tape = harness.readRecording(harness.recordingPath("codex", "tools"));
  // Later tool steps replace the estimate, so inspect the first reasoning sample in place.
  const index = tape.entries.findIndex((entry) => {
    if (!("frame" in entry)) return false;
    const frame = entry.frame as { method?: string; params?: { tokenUsage?: ThreadTokenUsage } };
    return (
      frame.method === "thread/tokenUsage/updated" &&
      !!frame.params?.tokenUsage?.last.reasoningOutputTokens
    );
  });
  expect(index).toBeGreaterThan(-1);
  tape.entries.length = index + 1;
  const { workspace } = await harness.replay(
    "codex",
    tape,
    await harness.loadFixture("codex", "tools"),
  );
  try {
    expect(workspace.getInfo().agents[0].context).toEqual({
      tokens: 15_487,
      window: 258400,
      estimated: true,
    });
    expect(await workspace.resolveAgent()!.session.getContextUsage?.()).toMatchObject({
      totalTokens: 15_487,
      maxTokens: 258400,
    });
  } finally {
    await workspace.dispose();
  }
});
