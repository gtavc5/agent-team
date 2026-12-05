import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { pilotServer, pilotModel, sandboxAgent } from "../../service/tests/e2e/pilot-server";
import { PiRpcClient } from "../../service/src/session/pi-rpc";
import {
  PiRpcPlayer,
  readRecording,
  recordingPath,
  type PiFrame,
} from "../../service/tests/snap/harness";
import { useServer } from "../src/state/useServer";
import type { Workspace } from "../src/domain/client";
import { historyMessage } from "../../service/tests/unit/helpers/history";
import { connectHub, holdHubReply } from "./helpers/hub";
import { setVisibility } from "./helpers/stateTestKit";

const transcript = (ws: Workspace) => ({
  queued: ws.queued,
  messages: ws.messages.map((m) => ({
    ...m,
    events: m.events?.map((e) => ({ ...e, waitingSince: undefined })),
  })),
});

it.each(["pi-subagents-foreground", "single-queue-order"])(
  "resumes %s through the Hub without admitting a stale page",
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
          const continuous = renderHook(useServer);
          const reconnecting = renderHook(useServer);
          const live = () => continuous.result.current.workspaces[0];
          const current = () => reconnecting.result.current.workspaces[0];
          const wait = { timeout: 4000, interval: 10 };
          try {
            setVisibility("hidden");
            await expect.poll(() => current()?.id, wait).toBe(id);
            await expect.poll(() => live()?.id, wait).toBe(id);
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
                  void continuous.result.current.sendMessage(id, e.step.text);
                } else if ("step" in e && e.step.op === "check" && e.step.name === "queued") {
                  // The recording checks queue admission before the next text delta.
                  await expect
                    .poll(
                      () =>
                        live()
                          .messages.filter((m) => m.status === "queued")
                          .map((m) => m.content),
                      wait,
                    )
                    .toEqual(queued);
                }
              }
            };
            continuous.result.current.loadMessages(id);
            await expect.poll(() => live().messages[0]?.id, wait).toBe("anchor");
            // Lose the socket while Pi is starting, before the first reply opens.
            const firstFrame = tape.entries.findIndex((e) => "frame" in e);
            await play(0, firstFrame);
            await expect.poll(() => current().agents[0].busy, wait).toBe(true);
            const prior = hub.sockets[1];
            const epoch = reconnecting.result.current.connectionEpoch;
            const closed = new Promise<void>((resolve) => prior.once("close", resolve));
            prior.close();
            await closed;
            const reply = (ws: Workspace) => ws.messages.find((m) => m.kind === "agent")!;
            expect(reply(current())).toBeUndefined();
            await play(firstFrame, checkpoint + 1);
            await expect
              .poll(
                () =>
                  queued.length ? reply(live())?.content : reply(live())?.events?.at(-1)?.kind,
                wait,
              )
              .toBe(queued.length ? "xxxx" : "tool_use");
            expect(
              live()
                .messages.filter((m) => m.status === "queued")
                .map((m) => m.content),
            ).toEqual(queued);
            expect(live().queued).toBe(queued.length > 0);
            setVisibility("visible");
            await expect
              .poll(() => reconnecting.result.current.connectionEpoch, wait)
              .toBeGreaterThan(epoch);
            setVisibility("hidden");
            const socket = hub.sockets.at(-1)!;
            expect(socket).not.toBe(prior);
            const load = reconnecting.result.current.loadMessages;
            load(id, undefined, 1);
            await expect.poll(() => current().messagesLoaded, wait).toBe(true);
            const cursor = current().messages[0].timestamp;
            // Hold one real older page while a newer full history moves the cursor.
            const held = holdHubReply(
              socket,
              (f) =>
                f.type === "workspace_messages" &&
                f.before === cursor &&
                Array.isArray(f.messages) &&
                f.messages.length > 0,
            );
            load(id, cursor, 1);
            const release = await held;
            expect(current().loadingOlder).toBe(true);
            load(id, undefined, 50);
            await expect.poll(() => current().messages[0].timestamp, wait).toBeLessThan(cursor);
            for (const m of current().messages.filter((m) => m.events?.length))
              reconnecting.result.current.loadMessageDetails(id, m.id);
            const parity = () =>
              vi.waitFor(() => expect(transcript(current())).toEqual(transcript(live())), wait);
            await parity();
            expect(current().agents[0].busy).toBe(true);
            const before = current();
            act(() => release());
            expect(current()).toBe(before);
            await play(checkpoint + 1, settle);
            await expect
              .poll(
                () =>
                  queued.length
                    ? reply(current()).content.length > 4
                    : reply(current()).events?.filter((e) => e.kind === "subagent_done").length ===
                      2,
                wait,
              )
              .toBe(true);
            expect(reply(current()).status).toBe("streaming");
            if (!queued.length)
              await expect
                .poll(
                  () => reply(current()).events?.find((e) => e.kind === "tool_use")?.toolResult,
                  wait,
                )
                .toBeTruthy();
            await parity();
            await play(settle);
            await expect
              .poll(
                () =>
                  current().messages.filter((m) => m.kind === "agent" && m.status === "done")
                    .length,
                wait,
              )
              .toBe(queued.length + 1);
            await expect.poll(() => current().agents[0].busy, wait).toBe(false);
            expect(reply(current()).status).toBe("done");
            expect(current().queued).toBe(false);
            for (const text of queued)
              expect(current().messages.find((m) => m.content === text)?.status).toBe("done");
            await parity();
            player!.finish();
          } finally {
            continuous.unmount();
            reconnecting.unmount();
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
