import { historyOf } from "../../service/src/workspace/state";
import { act, fireEvent, render, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { pilotServer, sandboxAgent } from "../../service/tests/e2e/pilot-server";
import { asyncChildTape } from "../../service/tests/snap/async-child-tape";
import { App } from "../src/App";
import { childTrace, historyMessage } from "../../service/tests/unit/helpers/history";
import { connectHub, holdHubReply, reconnectHub, waitForHubReply } from "./helpers/hub";
import type { StreamEvent } from "../src/domain/client";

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
        const socket = hub.sockets[0];
        const toggle = (name: string) =>
          app.getByRole("button", { name: "Expand subagent: " + name });
        await expect
          .poll(() => app.container.querySelector('[aria-label="Expand subagent: Other Alpha"]'))
          .toBeTruthy();
        const input = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
        expect(input.disabled).toBe(false);
        await act(async () => {
          const childStart = (childId: string) =>
            waitForHubReply(
              socket,
              (frame) => {
                const event = frame.event as StreamEvent | undefined;
                return (
                  frame.type === "stream_event" &&
                  frame.workspaceId === id &&
                  event?.kind === "subagent_start" &&
                  event.subagent?.taskId === childId
                );
              },
              childId,
            );
          const starts = [childStart(taskId), childStart("pi:run-1/task-2")];
          const start = Promise.resolve().then(() => {
            fireEvent.change(input, { target: { value: tape.prompt } });
            fireEvent.keyDown(input, { key: "Enter" });
            tape.writeTrace(true);
            return tape.start();
          });
          await Promise.all([...starts, start]);
          // The client batches live stream events on the next animation frame.
          await new Promise(requestAnimationFrame);
        });
        const first = toggle("Alpha");
        const launchMsg = first.closest<HTMLElement>(".message");
        // Recorded mid-run `action: "status"` must leave both cards running and cancellable.
        let settledState = "";
        await act(async () => {
          const settled = waitForHubReply(
            socket,
            (frame) => {
              if (
                frame.type === "agent_state" &&
                frame.workspaceId === id &&
                (frame.state === "waiting" || frame.state === "idle")
              ) {
                settledState = String(frame.state);
                return true;
              }
              return false;
            },
            "status-turn-settled",
          );
          const inspect = Promise.resolve().then(() => {
            fireEvent.change(input, { target: { value: "check progress" } });
            fireEvent.keyDown(input, { key: "Enter" });
            return tape.inspectStatus("check progress");
          });
          await Promise.all([settled, inspect]);
          await new Promise(requestAnimationFrame);
        });
        expect(settledState).toBe("waiting");
        for (const name of ["Alpha", "Beta"]) {
          const item = toggle(name).closest<HTMLElement>(".subagent-item")!;
          expect(item.closest<HTMLElement>(".message")).toBe(launchMsg);
          expect(item.matches(".subagent-running")).toBe(true);
          expect(item.matches(".subagent-failed")).toBe(false);
          expect(item.textContent).not.toContain("✗");
          expect(within(item).getByTitle("Cancel this subagent")).toBeTruthy();
        }
        const held = holdHubReply(socket, (f) => f.type === "subagent_trace_page");
        fireEvent.click(first);
        const stale = await held;
        for (const name of ["Other Alpha", "Beta"]) {
          fireEvent.click(toggle(name));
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
        expect(card.matches(".subagent-running")).toBe(true);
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
