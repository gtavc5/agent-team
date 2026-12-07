import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { PiRpcPlayer, readRecording, recordingPath, type PiFrame } from "./harness";
import { piFrames } from "./pi-wire";
import { writeSession } from "../unit/helpers/pi-wire-harness";

export function asyncChildTape(root: string, label = "Alpha") {
  const player = new PiRpcPlayer(root, "pi-e2e/scenario", 100000);
  vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) => player.connect(options!));
  const { entries } = readRecording(recordingPath("pi", "pi-subagents-async"));
  const cut = entries.findIndex((e) => "panel" in e);
  const status = entries[cut];
  const completion = entries.find((e) => "panel" in e && e.panel.kind === "jobs_changed");
  if (
    !("panel" in status) ||
    status.panel.kind !== "status" ||
    !completion ||
    !("panel" in completion) ||
    completion.panel.kind !== "jobs_changed" ||
    !completion.panel.completion
  )
    throw new Error("Missing async Pi status or completion");
  const result = status.panel.result as {
    asyncSnapshot: { runs: { children: Record<string, unknown>[] }[] };
  };
  const children = result.asyncSnapshot.runs[0].children;
  const file = join(root, "session", "child.jsonl");
  mkdirSync(join(root, "session"));
  Object.assign(children[0], {
    label,
    thinking: "high",
    durationMs: 4200,
    model: "claude-opus-5-5",
    sessionFile: file,
    context: "fresh",
    toolCount: 1,
    progressText: "Checking",
  });
  Object.assign(children[1], {
    label: "Beta",
    tokens: 0,
    toolCount: 2,
    progressText: "Checking",
    thinking: "high",
  });
  const terminal = completion.panel.completion;
  const play = async (from: number, to: number, provisional = false) => {
    for (const e of entries.slice(from, to)) {
      if ("sent" in e) await player.expect(e.sent as PiFrame);
      else if ("frame" in e) player.play(e.frame as PiFrame);
      else if ("panel" in e) {
        if (provisional && e === completion)
          player.panel({
            kind: "jobs_changed",
            completion: {
              ...terminal,
              results: terminal.results.map((r) => ({ ...r, finalOutput: undefined })),
            },
          });
        else player.panel(e.panel);
      }
    }
  };
  return {
    player,
    prompt: "pi-e2e-launch:reconcile",
    start: () => play(0, cut + 1),
    finish: (provisional = false) => play(cut + 1, entries.length, provisional),
    complete: () => player.panel(completion.panel),
    completeSibling(output: string) {
      player.panel({
        kind: "jobs_changed",
        completion: {
          ...terminal,
          results: [
            { ...terminal.results[0], status: "running", finalOutput: undefined },
            { ...terminal.results[1], finalOutput: output },
          ],
        },
      });
    },
    writeTrace(tool: boolean) {
      const messages = piFrames("tools-bash-edit")
        .filter((f) => f.type === "message_end")
        .map((f) => f.message!);
      const selected = tool
        ? messages.slice(-3, -1)
        : piFrames("pi-subagents-async")
            .filter(
              (f) =>
                f.type === "message_end" &&
                f.message?.role === "assistant" &&
                f.message.stopReason === "stop",
            )
            .map((f) => f.message!);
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
    update(measured = false) {
      if (measured) Object.assign(children[0], { tokens: 42 });
      player.panel(status.panel);
    },
  };
}
