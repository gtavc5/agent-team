import { expect } from "vitest";
import { fixture } from "../fixture.ts";
import { captures } from "../pi-captures.ts";

export default fixture({
  ...captures["antigravity-acp-turn"],
  verify(r) {
    expect(r.pi!.checkpoints.stats.contextUsage).toMatchObject({
      model: "antigravity-acp/gemini-4-neon",
      totalTokens: 15444,
      maxTokens: 1000000,
    });
  },
});
