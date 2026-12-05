import { expect } from "vitest";
import { agentMessages, fixture, send, wait } from "../fixture.ts";

export default fixture({
  description: "a command ending after a steer is read closes the call on the original reply",
  steps: [
    send(
      "Start `sleep 9; echo apricot` with exec_command and yield_time_ms 100. Once it yields, poll it until it finishes, then reply with the printed word.",
    ),
    wait({ frame: '"type":"commandExecution"' }),
    send("Also include the word plum in your final reply."),
    wait("idle"),
  ],
  verify(r) {
    const [before, after] = agentMessages(r);
    expect(before.events?.find((e) => e.kind === "tool_use")).toMatchObject({
      toolResult: "apricot\n",
      durationMs: 9014,
    });
    expect(after.events ?? []).toEqual([]);
    expect(after.content).toBe("apricot plum");
  },
});
