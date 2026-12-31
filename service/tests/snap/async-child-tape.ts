import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { PiRpcPlayer, readRecording, recordingPath, type PiFrame } from "./harness";
import { piFrames } from "./pi-wire";
import { writeSession } from "../unit/helpers/pi-wire-harness";

export function asyncChildTape(root: string) {
  const player = new PiRpcPlayer(root, "pi-e2e/scenario", 100000);
  vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) => player.connect(options!));
  const { entries } = readRecording(recordingPath("pi", "pi-subagents-async"));
  const cut = entries.findIndex((e) => "panel" in e);
  const status = entries[cut];
  if (!("panel" in status) || status.panel.kind !== "status") throw Error("Missing Pi status");
  const result = status.panel.result as {
    asyncSnapshot: { runs: { children: Record<string, unknown>[] }[] };
  };
  const children = result.asyncSnapshot.runs[0].children;
  const file = join(root, "session", "child.jsonl");
  mkdirSync(join(root, "session"));
  Object.assign(children[0], { label: "Alpha", sessionFile: file, context: "fresh" });
  children[1].label = "Beta";
  return {
    player,
    prompt: "pi-e2e-launch:reconcile",
    async start() {
      for (const e of entries.slice(0, cut + 1)) {
        if ("sent" in e) await player.expect(e.sent as PiFrame);
        else if ("frame" in e) player.play(e.frame as PiFrame);
        else if ("panel" in e) player.panel(e.panel);
      }
    },
    writeTrace() {
      const messages = piFrames("tools-bash-edit")
        .filter((f) => f.type === "message_end")
        .map((f) => f.message!);
      const selected = messages.slice(-3, -1);
      writeSession(
        file,
        "child",
        root,
        selected.map((message) => ({ type: "message", message: { ...message, usage: undefined } })),
      );
    },
    async inspectStatus(message = "check progress") {
      await player.expect({ type: "prompt", message });
      for (const frame of piFrames("messages/subagent-status-midrun")) player.play(frame);
      await player.expect({ type: "get_session_stats" });
      for (const entry of entries) {
        if ("frame" in entry && (entry.frame as PiFrame).command === "get_session_stats") {
          player.play(entry.frame as PiFrame);
          break;
        }
      }
    },
  };
}
