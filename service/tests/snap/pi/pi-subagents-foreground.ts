import { expect } from "vitest";
import { fixture } from "../fixture.ts";

export default fixture({
  description: "Foreground child results reconstruct separate detail cards.",
  steps: [{ op: "send", text: "pi-e2e-launch:foreground" }],
  verify(r) {
    expect(
      r.events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [
          e.subagent?.taskId,
          e.subagent?.model,
          e.subagent?.prompt,
          e.subagent?.summary,
        ]),
    ).toEqual([
      ["pi:run-1/task-1", "pi-e2e/scenario", "x".repeat(43), "x".repeat(18)],
      ["pi:run-1/task-2", "pi-e2e/scenario", "x".repeat(42), "x".repeat(17)],
    ]);
  },
});
