import { expect } from "vitest";
import { fixture } from "../fixture.ts";

export default fixture({
  description: "Foreground child results reconstruct separate detail cards.",
  steps: [{ op: "send", text: "pi-e2e-launch:foreground" }],
  verify(r) {
    expect(
      r.events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [e.subagent?.taskId, e.subagent?.model, e.subagent?.summary]),
    ).toEqual([
      ["pi:id-1/id-4", "pi-e2e/scenario", "x".repeat(18)],
      ["pi:id-1/id-6", "pi-e2e/scenario", "x".repeat(17)],
    ]);
  },
});
