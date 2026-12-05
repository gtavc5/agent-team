import { historyOf } from "../../service/src/workspace/state";
import { act, fireEvent, render, renderHook, within } from "@testing-library/react";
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
import { asyncChildTape } from "../../service/tests/snap/async-child-tape";
import { App } from "../src/App";
import { childTrace, historyMessage } from "../../service/tests/unit/helpers/history";
import { connectHub, holdHubReply, reconnectHub } from "./helpers/hub";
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

it("routes held and refreshed Pi traces to their owner across a reconnect", async () => {
  let tape: ReturnType<typeof asyncChildTape>;
  let base: string;
  const taskId = "pi:run-1/task-1";
  const sibling = (id: string, name: string) =>
    childTrace(id, name, [{ kind: "text", content: name + " trace" }], { status: "completed" });
  await pilotServer(
    (root) => {
      base = root;
      tape = asyncChildTape(root);
      return [
        {
          id: "w",
          name: "Traces",
          project: "Traces",
          hostId: "local",
          cwd: root,
          createdAt: 1,
          agents: [
            sandboxAgent(root, root, "a"),
            { ...sandboxAgent(root, root, "b"), isDefault: false },
          ],
          messages: [
            historyMessage("other", "", 1, {
              agentId: "b",
              events: [sibling(taskId, "Other Alpha")],
            }),
          ],
        },
      ];
    },
    async (origin, _server, id) => {
      const hub = connectHub(origin, id);
      const app = render(<App />);
      try {
        const toggle = (name: string) =>
          app.findByRole("button", { name: "Expand subagent: " + name }, { timeout: 4000 });
        await expect.poll(() => hub.hydrated.has(hub.sockets[0])).toBe(true);
        const input = app.container.querySelector("textarea.chat-input")!;
        fireEvent.change(input, { target: { value: tape.prompt } });
        fireEvent.keyDown(input, { key: "Enter" });
        tape.writeTrace(true);
        await tape.start();
        const first = await toggle("Alpha");
        const socket = hub.sockets[0];
        const held = holdHubReply(socket, (f) => f.type === "subagent_trace_page");
        fireEvent.click(first);
        const stale = await held;
        for (const name of ["Other Alpha", "Beta"]) {
          fireEvent.click(await toggle(name));
          const siblingCard = (
            await app.findByRole("button", { name: "Collapse subagent: " + name })
          ).closest<HTMLElement>(".subagent-item")!;
          if (name === "Other Alpha") await within(siblingCard).findByText(name + " trace");
          else await within(siblingCard).findByText("0 tokens, 2 tools");
        }
        expect(app.queryByRole("button", { name: /^Result \(/ })).toBeNull();
        const fresh = hub
          .nextSocket()
          .then((next) =>
            holdHubReply(
              next,
              (f) =>
                f.type === "subagent_trace_page" &&
                Array.isArray(f.events) &&
                (f.events as { toolName?: string }[]).some(
                  (e) => e.toolName?.toLowerCase() === "grep",
                ),
            ),
          );
        await reconnectHub(socket);
        const release = await fresh;
        const next = hub.sockets[1];
        act(() => stale(next));
        expect(app.queryByRole("button", { name: /^Result \(/ })).toBeNull();
        release();
        const card = first.closest<HTMLElement>(".subagent-item")!;
        expect(card.matches(".subagent-running")).toBe(true);
        fireEvent.click(await within(card).findByRole("button", { name: /^Result \(/ }));
        await within(card).findByText("x".repeat(45));
        expect(card.querySelector(".subagent-usage")?.textContent).toBe("1 tools");
        const beta = (
          await app.findByRole("button", { name: "Collapse subagent: Beta" })
        ).closest<HTMLElement>(".subagent-item")!;
        await within(beta).findByText("Checking", { exact: true });
        expect(within(card).getByText("Checking", { exact: true })).toBeTruthy();
        fireEvent.click(within(beta).getByTitle("Cancel this subagent"));
        await expect.poll(() => tape.player.stops).toEqual([{ id: "run-1", childId: "task-2" }]);
        const output = "final answer\n".repeat(501);
        tape.completeSibling(output);
        await expect
          .poll(() => beta.querySelector(".subagent-summary")?.textContent?.trim())
          .toBe(output.slice(0, 4095) + "…");
        expect(within(beta).getByText("Some detail was shortened to fit this page.")).toBeTruthy();
        const saved = historyOf(base)
          .load(id)
          .flatMap((m) => m.events ?? [])
          .find((e) => e.kind === "subagent_start" && e.subagent?.taskId === "pi:run-1/task-2");
        expect(saved?.subagent?.summary).toBe(output);
        expect(within(card).getByTitle("Cancel this subagent")).toBeTruthy();
        expect(beta.querySelector(".subagent-model")?.textContent).toBe("scenario");
        expect(beta.querySelector(".subagent-header")?.textContent).toContain("high");
        tape.update(true);
        await within(card).findByText("42 tokens, 1 tools");
        await tape.finish();
        tape.player.finish();
        for (const reconnect of [false, true]) {
          if (reconnect) {
            await reconnectHub(next);
            await expect.poll(() => hub.hydrated.has(hub.sockets[2]), { timeout: 4000 }).toBe(true);
          }
          const completed = (
            await app.findByRole("button", { name: "Collapse subagent: Alpha" })
          ).closest<HTMLElement>(".subagent-item")!;
          await within(completed).findByText("42 tokens, 1 tools");
          expect(await within(completed).findAllByText("x".repeat(14))).toHaveLength(1);
          expect(completed.querySelector(".subagent-summary")?.textContent).toBe("x".repeat(14));
          expect(completed.querySelector(".subagent-prompt")?.textContent).toBe("x".repeat(38));
          expect(completed.querySelector(".subagent-events .chip-tool")?.textContent).toMatch(
            /grep/i,
          );
        }
      } finally {
        tape.player.close();
        app.unmount();
        hub.close();
      }
    },
  );
}, 15000);
