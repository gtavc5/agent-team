import { expect } from "vitest";
import { captures } from "../pi-captures.ts";
import { fixture } from "../fixture.ts";

export default fixture({
  ...captures["single-queue-order"],
  verify(r) {
    const { queued, second, third } = r.pi!.checkpoints;
    expect(queued.steerTurnId).toEqual(expect.any(String));
    expect(second.steerTurnId).not.toBe(queued.steerTurnId);
    expect(third.steerTurnId).toBeNull();
    expect([queued, second, third].map((step) => step.userStatuses)).toEqual([
      ["done", "queued", "queued"],
      ["done", "done", "queued"],
      ["done", "done", "done"],
    ]);
    expect(
      [queued, second, third].map((step) => [step.prompts.length, step.terminalCount]),
    ).toEqual([
      [1, 0],
      [2, 1],
      [3, 3],
    ]);
    expect(third.prompts).toEqual(["First prompt.", "Second prompt.", "Third prompt."]);
  },
});
