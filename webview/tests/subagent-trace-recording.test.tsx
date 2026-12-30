import { act, fireEvent, render, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { pilotServer, sandboxAgent } from "../../service/tests/e2e/pilot-server";
import { asyncChildTape } from "../../service/tests/snap/async-child-tape";
import { App } from "../src/App";
import { connectHub, waitForHubReply } from "./helpers/hub";
import type { StreamEvent } from "../src/domain/client";

it("keeps running Pi subagents on their launch reply after a status request", async () => {
  let tape: ReturnType<typeof asyncChildTape>;
  const taskId = "pi:run-1/task-1";
  await pilotServer(
    (root) => {
      tape = asyncChildTape(root);
      return [
        {
          id: "w",
          name: "Traces",
          project: "Traces",
          hostId: "local",
          cwd: root,
          createdAt: 1,
          agents: [sandboxAgent(root, root, "a")],
          messages: [],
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
        await expect.poll(() => hub.hydrated.has(socket)).toBe(true);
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
          expect(within(item).getByRole("img", { name: "running" })).toBeTruthy();
          expect(within(item).getByTitle("Cancel this subagent")).toBeTruthy();
        }
        // A loaded child trace renders its own events, without a second skip rail.
        const child = toggle("Alpha").closest<HTMLElement>(".subagent-item")!;
        fireEvent.click(toggle("Alpha"));
        await within(child).findByText("example in fixture.ts");
        expect(child.querySelector(".step-rail-col")).toBeNull();
      } finally {
        tape.player.close();
        app.unmount();
        hub.close();
      }
    },
  );
}, 15000);
