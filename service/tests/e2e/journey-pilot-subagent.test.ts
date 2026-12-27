import { expect, it } from "vitest";
import { loadFixture, readRecording, recordingPath, replay } from "../snap/harness";
import { pilotBrowser, sandboxAgent } from "./pilot-browser";

it("renders a recorded foreground child result once in the expanded trace", async () => {
  const name = "pi-subagents-foreground";
  const fixture = await loadFixture("pi", name);
  const projected = await replay("pi", readRecording(recordingPath("pi", name)), fixture);
  const reply = projected.messages.find((message) =>
    message.events?.some((event) => event.kind === "subagent_start"),
  )!;

  await pilotBrowser(
    (root) => {
      const agent = sandboxAgent(root, root);
      return [
        {
          id: "trace-pilot",
          name: "Trace reader",
          project: "Trace reader",
          hostId: "local",
          cwd: root,
          createdAt: 1,
          agents: [agent],
          messages: projected.messages.map((message) => ({
            ...message,
            agentId: message.agentId ? agent.id : null,
          })),
        },
      ];
    },
    async (page) => {
      const card = page.locator(`#msg-${reply.id} .subagent-item`).first();
      await card.getByRole("button", { name: /^Expand subagent:/ }).click();
      const result = card.locator(".subagent-details").getByText("x".repeat(18), { exact: true });
      await expect.poll(() => result.count()).toBe(1);
    },
  );
}, 45_000);
