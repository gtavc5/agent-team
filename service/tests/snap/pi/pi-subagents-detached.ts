import { expect } from "vitest";
import { fixture } from "../fixture.ts";
export default fixture({
  description:
    "A supervisor question detaches a foreground child until its own completion wakes Pi.",
  steps: [
    { op: "send", text: "launch-detached" },
    { op: "check", name: "waiting" },
  ],
  verify(r) {
    const done = r.events.filter((e) => e.kind === "subagent_done").map((e) => e.subagent);
    expect.soft(r.pi!.checkpoints.waiting).toMatchObject({
      runState: "waiting",
      backgroundTasks: [{ status: "running", cancellable: true }],
    });
    expect
      .soft(r.events.filter((e) => e.level === "wakeup").map((e) => e.content))
      .toEqual([
        expect.stringContaining("Continue probe?"),
        expect.stringContaining("Detached foreground task completed"),
      ]);
    expect(done).toMatchObject([{ status: "completed", summary: "Probe finished." }]);
  },
});
