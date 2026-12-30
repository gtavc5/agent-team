import { expect } from "vitest";
import { fixture, interrupt, send } from "../fixture.ts";

const original = "Read fixture.ts with the read tool and quote the value in it.";
const preQueued = "Queued before unconfirmed shutdown";
const followUp = "Follow-up message while Lead queue is held";

export default fixture({
  description:
    "A Lead queue holds queued work across Stop after unconfirmed ACP shutdown, then recovers in FIFO order on a fresh process when the user sends a follow-up.",
  piLead: true,
  steps: [
    send(original),
    send(preQueued),
    { op: "check", name: "afterIsolationFailed" },
    interrupt(),
    { op: "check", name: "afterStop" },
    send(followUp),
    { op: "check", name: "afterFollowUp" },
  ],
  verify({ pi, messages }) {
    expect(messages.filter((m) => m.kind === "system").at(-1)?.content).toBe(
      "⚠ **A**: ACP process shutdown could not be confirmed. The queue is held; no prompt was sent.",
    );
    for (const name of ["afterIsolationFailed", "afterStop"]) {
      expect(pi!.checkpoints[name]).toMatchObject({
        dispatchBlocked: true,
        runState: "idle",
        userStatuses: ["done", "queued"],
        prompts: [original],
        connections: [{ restored: false }],
      });
    }
    expect(pi!.checkpoints.afterFollowUp).toMatchObject({
      dispatchBlocked: false,
      runState: "idle",
      userStatuses: ["done", "done", "done"],
      prompts: [original, preQueued, followUp],
      connections: [{ restored: false }, { restored: true }],
    });
  },
});
