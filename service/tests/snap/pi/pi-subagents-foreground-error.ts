import { expect } from "vitest";
import { fixture } from "../fixture.ts";

export default fixture({
  description:
    "A foreground subagent that times out after streaming progress settles as failed even when tool_execution_end carries empty details.",
  steps: [{ op: "send", text: "pi-e2e-launch:foreground-timeout" }],
  verify(r) {
    const done = r.events.filter((e) => e.kind === "subagent_done");
    expect(done.map((e) => [e.subagent?.taskId, e.subagent?.status, e.subagent?.model])).toEqual([
      ["pi:run-1/step%3A0", "failed", "pi-e2e/scenario"],
    ]);
    expect(done[0]?.subagent?.summary).toMatch(/^x+$/);
    const reply = r.messages.at(-1);
    expect(
      reply?.events?.filter((e) => e.kind === "subagent_start").map((e) => e.subagent?.status),
    ).toEqual(["failed"]);
    expect(
      reply?.events?.filter((e) => e.kind === "subagent_done").map((e) => e.subagent?.status),
    ).toEqual(["failed"]);
  },
});
