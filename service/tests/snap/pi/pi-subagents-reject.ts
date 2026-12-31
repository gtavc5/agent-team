import { expect } from "vitest";
import { fixture } from "../fixture.ts";
export default fixture({
  description: "A blocking workflow reports individual acceptance rejections before throwing.",
  steps: [{ op: "send", text: "launch-reject" }],
  verify(r) {
    const done = r.events.filter((e) => e.kind === "subagent_done").map((e) => e.subagent);
    expect(done).toHaveLength(2);
    for (const card of done) {
      expect(card?.status).toBe("rejected");
      expect(card?.summary).toContain("criterion-1");
    }
  },
});
