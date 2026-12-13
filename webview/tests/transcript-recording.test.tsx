import { expect, it, vi } from "vitest";
import { pilotServer, pilotModel, sandboxAgent } from "../../service/tests/e2e/pilot-server";
import { PiRpcClient } from "../../service/src/session/pi-rpc";
import {
  PiRpcPlayer,
  readRecording,
  recordingPath,
  type PiFrame,
} from "../../service/tests/snap/harness";
import { fireEvent, render } from "@testing-library/react";
import { App } from "../src/App";
import { historyMessage } from "../../service/tests/unit/helpers/history";
import { connectHub } from "./helpers/hub";
import { setVisibility } from "./helpers/stateTestKit";

function transcript(root: HTMLElement) {
  return [...root.querySelectorAll(".messages [id^=msg-]")].map((row) => ({
    id: row.id,
    content: [...row.querySelectorAll(".message-content")].map((el) => el.textContent),
    queued: !!row.querySelector(".queued-cancel"),
    children: [...row.querySelectorAll(".subagent-header")].map((el) => el.textContent),
  }));
}

it.each(["pi-subagents-foreground", "single-queue-order"])(
  "resumes %s mid-turn with the same visible transcript as a continuously connected reader",
  async (name) => {
    const tape = readRecording(recordingPath("pi", name));
    const queued = name === "single-queue-order" ? ["Second prompt.", "Third prompt."] : [];
    const id = "recorded";
    let player: PiRpcPlayer | undefined;
    try {
      await pilotServer(
        (root) => {
          player = new PiRpcPlayer(root, pilotModel, 100_000);
          vi.spyOn(PiRpcClient, "spawn").mockImplementation((opts) => player!.connect(opts!));
          return [
            {
              id,
              name,
              project: name,
              hostId: "local",
              cwd: root,
              createdAt: 1,
              agents: [sandboxAgent(root, root)],
              messages: [
                historyMessage("anchor", "Earlier history", 1, { kind: "user", agentId: null }),
              ],
            },
          ];
        },
        async (origin) => {
          const hub = connectHub(origin, id);
          const live = render(<App />);
          const reader = render(<App />);
          const wait = { timeout: 4000, interval: 10 };
          try {
            await expect.poll(() => hub.hydrated.size, wait).toBe(2);
            await expect.poll(() => transcript(reader.container)[0]?.id, wait).toBe("msg-anchor");
            const checkpoint = tape.entries.findIndex(
              (e) =>
                "frame" in e &&
                (queued.length
                  ? (e.frame as { assistantMessageEvent?: { type: string } }).assistantMessageEvent
                      ?.type === "text_delta"
                  : (e.frame as PiFrame).type === "tool_execution_start"),
            );
            const settle = tape.entries.findIndex(
              (e) => "frame" in e && (e.frame as PiFrame).type === "agent_settled",
            );
            expect(checkpoint).toBeGreaterThan(0);
            expect(settle).toBeGreaterThan(checkpoint);
            const play = async (from: number, to?: number) => {
              for (const e of tape.entries.slice(from, to)) {
                if ("sent" in e) await player!.expect(e.sent as PiFrame);
                else if ("frame" in e) player!.play(e.frame as PiFrame);
                else if ("step" in e && e.step.op === "send") {
                  const input =
                    live.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
                  fireEvent.change(input, { target: { value: e.step.text } });
                  fireEvent.keyDown(input, { key: "Enter" });
                  await expect.poll(() => input.value, wait).toBe("");
                } else if ("step" in e && e.step.op === "check" && e.step.name === "queued") {
                  await expect
                    .poll(() => transcript(live.container).filter((row) => row.queued).length, wait)
                    .toBe(queued.length);
                }
              }
            };
            // The second reader misses the beginning of this turn and resumes mid-stream.
            setVisibility("hidden");
            const prior = hub.sockets[1];
            const closed = new Promise<void>((resolve) => prior.once("close", resolve));
            prior.close();
            await closed;
            await play(0, checkpoint + 1);
            await expect
              .poll(
                () => live.container.querySelector(".message-agent .message-content")?.textContent,
                wait,
              )
              .toContain(queued.length ? "xxxx" : "subagent");
            const opening = hub.nextSocket();
            setVisibility("visible");
            const replacement = await opening;
            await expect.poll(() => hub.hydrated.has(replacement), wait).toBe(true);
            const parity = () =>
              vi.waitFor(
                () => expect(transcript(reader.container)).toEqual(transcript(live.container)),
                wait,
              );
            await parity();
            await play(checkpoint + 1, settle);
            await play(settle);
            await expect.poll(() => hub.completed.get(replacement)?.size, wait).toBeGreaterThan(0);
            await expect
              .poll(() => transcript(live.container).filter((row) => row.queued), wait)
              .toEqual([]);
            await parity();
            const rows = transcript(reader.container);
            expect(rows[0]?.id).toBe("msg-anchor");
            expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
            for (const text of queued)
              expect(reader.container.querySelector(".messages")?.textContent).toContain(text);
            player!.finish();
          } finally {
            live.unmount();
            reader.unmount();
            setVisibility("visible");
            hub.close();
          }
        },
      );
    } finally {
      player?.close();
    }
  },
  15000,
);
