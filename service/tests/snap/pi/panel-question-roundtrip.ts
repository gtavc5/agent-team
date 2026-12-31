import { expect } from "vitest";
import { captures } from "../pi-captures.ts";
import { agentMessages, fixture } from "../fixture.ts";

export default fixture({
  ...captures["panel-question-roundtrip"],
  verify(r) {
    const { dialogs, checkpoints } = r.pi!;
    const [request] = dialogs;
    expect(dialogs).toEqual([
      { kind: "request", id: request.id },
      { kind: "resolved", id: request.id },
    ]);
    expect(checkpoints.questionOpen).toMatchObject({
      runState: "working",
      terminalCount: 0,
      pendingDialogIds: [request.id],
    });
    expect(checkpoints.settled).toMatchObject({
      runState: "idle",
      terminalCount: 1,
      pendingDialogIds: [],
    });
    const [reply] = agentMessages(r);
    expect(reply).toMatchObject({ status: "done", content: "A" });
    const calls = reply.events!.filter((event) => event.kind === "tool_use");
    expect(calls).toMatchObject([{ toolSource: "panel", toolName: "mcp__panel__ask_questions" }]);
    expect(JSON.parse(calls[0].toolResult!)).toEqual({
      status: "answered",
      answers: [{ id: "q", selected: ["A"] }],
    });
  },
});
