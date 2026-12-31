import { expect } from "vitest";
import { fixture } from "../fixture.ts";
export default fixture({
  description: "Stop aborts both active foreground workflow children without a final duration.",
  steps: [{ op: "send", text: "launch-abort" }, { op: "interrupt" }],
  verify(r) {
    const done = r.events.filter((e) => e.kind === "subagent_done").map((e) => e.subagent);
    expect(done).toHaveLength(2);
    for (const card of done) {
      expect(card?.status).toBe("stopped");
      expect(card?.summary).toContain("user Stop");
      expect(card?.durationMs).toBeGreaterThan(0);
    }
  },
});
