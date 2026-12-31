import { expect } from "vitest";
import { agentMessages, fixture } from "../fixture.ts";

export default fixture({
  description:
    "Continuous real-Pi fault journey covering plain Stop interrupt, foreground workflow Stop, acceptance rejection, and foreground timeout with empty end details.",
  steps: [
    { op: "send", text: "fault-step:stream-abort" },
    { op: "interrupt" },
    { op: "check", name: "aborting" },
    { op: "send", text: "fault-step:workflow-abort" },
    { op: "interrupt" },
    { op: "send", text: "fault-step:workflow-reject" },
    { op: "send", text: "fault-step:foreground-timeout" },
  ],
  verify(r) {
    const replies = agentMessages(r);
    expect(replies).toHaveLength(4);

    // 1. Plain streaming Stop interrupt.
    expect(r.pi!.sent.filter((m) => m.type === "abort")).toHaveLength(2);
    expect(r.pi!.checkpoints.aborting).toMatchObject({
      runState: "working",
      terminalCount: 0,
    });
    const results = r.events.filter((e) => e.kind === "result");
    expect(results.slice(0, 2)).toEqual([
      expect.objectContaining({ interrupted: true }),
      expect.objectContaining({ interrupted: true }),
    ]);
    expect(replies[0].content).toContain("interrupted");
    expect(replies[1].content).toContain("interrupted");

    // 2. Active foreground workflow Stop interrupt.
    const done = r.events.filter((e) => e.kind === "subagent_done").map((e) => e.subagent!);
    expect(done).toHaveLength(5);
    for (const card of done.slice(0, 2)) {
      expect(card.status).toBe("stopped");
      expect(card.summary).toContain("user Stop");
      expect(card.durationMs).toBeGreaterThan(0);
    }

    // 3. Blocking workflow acceptance rejection.
    for (const card of done.slice(2, 4)) {
      expect(card.status).toBe("rejected");
      expect(card.summary).toContain("Acceptance rejected");
      expect(card.summary).toContain("criterion-1");
    }

    // 4. Genuine foreground timeout with empty tool_execution_end details.
    const timeoutCard = done[4];
    expect(timeoutCard).toMatchObject({
      status: "failed",
      model: "pi-e2e/scenario",
    });
    expect(timeoutCard.summary).toContain("timed out");
    const timeoutReply = replies[3];
    expect(
      timeoutReply.events
        ?.filter((e) => e.kind === "subagent_start")
        .map((e) => e.subagent?.status),
    ).toEqual(["failed"]);
    expect(
      timeoutReply.events?.filter((e) => e.kind === "subagent_done").map((e) => e.subagent?.status),
    ).toEqual(["failed"]);
  },
});
