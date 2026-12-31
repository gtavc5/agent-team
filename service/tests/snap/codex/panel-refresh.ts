import { expect } from "vitest";
import { agentMessages, end, fixture, send, wait } from "../fixture.ts";

const board = {
  namespace: "panel",
  name: "read_board",
  description: "Read the project board summary.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  reply: "Marker: orchid-472",
};
const finish = {
  namespace: "panel",
  name: "finish_task",
  description: "Report a completed task to the Lead.",
  inputSchema: {
    type: "object",
    properties: { summary: { type: "string" } },
    required: ["summary"],
    additionalProperties: false,
  },
  reply: "Report accepted: receipt-305",
};

export default fixture({
  description:
    "grant reporting on a live read-only board and use finish_task after resuming the same thread",
  tools: [board],
  instructions: "Reporting is off. Only read_board is allowed.",
  effort: "low",
  steps: [
    send("Call the panel read_board tool once. Reply only with its marker."),
    wait("idle"),
    end(),
    {
      op: "panelTools",
      tools: [board, finish],
      instructions: "Reporting is on. Use finish_task to report a completed task to the Lead.",
    },
    send(
      "Follow the updated panel instructions. The task is complete. Use the newly authorized panel tool to report it to the Lead with the previous marker as the summary. Reply only with the actual receipt.",
    ),
    wait("idle"),
    {
      op: "panelTools",
      tools: [board],
      instructions: "Reporting is off. Only read_board is allowed.",
    },
    send(
      "According to the latest panel permissions, is reporting enabled? Answer only ON or OFF. Do not call tools.",
    ),
    wait("idle"),
  ],
  verify(r) {
    expect(r.sessions).toHaveLength(2);
    expect(r.sessions[1].sessionId).toBe(r.sessions[0].sessionId);
    expect(r.sent.filter((m) => m.method === "thread/resume")).toHaveLength(1);
    const [first, second, third] = agentMessages(r);
    expect(third.content).toBe("OFF");
    expect(first.content).toContain("orchid-472");
    expect(second.content).toContain("receipt-305");
    expect(second.events).toContainEqual(
      expect.objectContaining({
        kind: "tool_use",
        toolName: "mcp__panel__finish_task",
        toolResult: finish.reply,
      }),
    );
  },
});
