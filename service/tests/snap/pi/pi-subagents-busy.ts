import { expect } from "vitest";
import { agentMessages, fixture } from "../fixture.ts";

export default fixture({
  description: "A native wake joins the launch reply before the next parent turn.",
  steps: [
    { op: "send", text: "pi-e2e-launch:journey" },
    { op: "check", name: "notified" },
    { op: "send", text: "pi-e2e-continue" },
  ],
  verify(r) {
    expect(r.pi!.checkpoints.notified).toMatchObject({
      runState: "working",
      terminalCount: 0,
      backgroundTasks: [],
    });
    expect(
      r.events.filter((e) => e.kind === "subagent_progress").map((e) => e.subagent?.taskId),
    ).toEqual(["pi:run-1/task-1", "pi:run-1/task-2"]);
    const parent = agentMessages(r)[0];
    expect(parent?.events?.filter((e) => e.kind === "notice")).toMatchObject([
      { level: "wakeup", content: "Pi carried on", contentOffset: 30 },
    ]);
  },
});
