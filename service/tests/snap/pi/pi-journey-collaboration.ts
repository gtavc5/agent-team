import { expect } from "vitest";
import { agentMessages, fixture } from "../fixture.ts";

export default fixture({
  description:
    "Continuous real-Pi collaboration journey covering thinking, built-in tools, foreground/detached/async/busy subagents, and queued prompt ordering.",
  steps: [
    { op: "send", text: "journey-step:intro" },
    { op: "check", name: "introStats" },
    { op: "send", text: "journey-step:tools" },
    { op: "send", text: "journey-step:foreground" },
    { op: "send", text: "journey-step:detached" },
    { op: "check", name: "detachedWaiting" },
    { op: "send", text: "journey-step:async" },
    { op: "check", name: "asyncWaiting" },
    { op: "check", name: "asyncNotified" },
    { op: "send", text: "journey-step:busy" },
    { op: "check", name: "busyNotified" },
    { op: "send", text: "journey-step:followup" },
    { op: "send", text: "journey-step:queued" },
    { op: "check", name: "queued" },
    { op: "check", name: "drained" },
  ],
  verify(r) {
    const replies = agentMessages(r);
    const {
      introStats,
      detachedWaiting,
      asyncWaiting,
      asyncNotified,
      busyNotified,
      queued,
      drained,
    } = r.pi!.checkpoints;

    // 1. Streaming thinking + text + reported context stats.
    const thinking = r.events.filter((e) => e.kind === "thinking_delta");
    expect(thinking[0]).toMatchObject({ content: "", startedAt: expect.any(Number) as unknown });
    expect(thinking.at(-1)).toMatchObject({
      content: "",
      durationMs: 75,
      thinkingFollows: true,
    });
    expect(introStats.contextUsage).toMatchObject({
      totalTokens: 3214,
      maxTokens: 100000,
      model: "pi-e2e/scenario",
    });

    // 2. Built-in bash + edit tools.
    const toolCalls = replies[1].events!.filter((e) => e.kind === "tool_use");
    expect(toolCalls.map((e) => e.toolName)).toEqual(["bash", "edit"]);
    expect(
      toolCalls.every((e) => e.toolSource === "builtin" && !!e.toolResult && !e.toolResultIsError),
    ).toBe(true);
    expect(toolCalls[0].content).toBe("**Bash**\n```bash\npwd\n```");
    expect(toolCalls[0].timeoutSeconds).toBe(4);
    expect(toolCalls[1].toolInput).toMatchObject({ tool: "Edit", file_path: "fixture.ts" });

    // 3. Foreground parallel subagents reconstruct separate detail cards.
    const allDone = r.events.filter((e) => e.kind === "subagent_done").map((e) => e.subagent!);
    expect(allDone.map((s) => s.taskId)).toEqual([
      "pi:run-1/task-1",
      "pi:run-1/task-2",
      "pi:run-5/step%3A0",
      "pi:run-6/task-1",
      "pi:run-6/task-2",
      "pi:run-10/task-1",
      "pi:run-10/task-2",
    ]);
    expect(
      allDone.slice(0, 2).map((s) => [s.taskId, s.model, s.status, s.prompt, s.summary]),
    ).toEqual([
      ["pi:run-1/task-1", "pi-e2e/scenario", "completed", "fg-hold", "Foreground hold child done."],
      ["pi:run-1/task-2", "pi-e2e/scenario", "completed", "fg-bash", "Foreground bash child done."],
    ]);

    // 4. Detached foreground child: supervisor request, waiting checkpoint, single completion across reconnect.
    expect(detachedWaiting).toMatchObject({
      runState: "waiting",
      terminalCount: 4,
      backgroundTasks: [{ id: "pi:run-5/step%3A0", status: "running", cancellable: true }],
    });
    expect(allDone[2]).toMatchObject({
      taskId: "pi:run-5/step%3A0",
      status: "completed",
      summary: "Probe finished.",
    });
    const wakeups = r.events.filter((e) => e.kind === "notice" && e.level === "wakeup");
    expect(wakeups.map((e) => e.content)).toEqual([
      expect.stringContaining("Continue probe?"),
      expect.stringContaining("Detached foreground task completed"),
      "Pi carried on",
      "Pi carried on",
    ]);

    // 5. Async parallel subagents: waiting checkpoint -> completion wake backfill.
    expect(asyncWaiting).toMatchObject({
      runState: "waiting",
      terminalCount: 6,
      backgroundTasks: [
        { id: "pi:run-6/task-1", cancellable: true },
        { id: "pi:run-6/task-2", cancellable: true },
      ],
    });
    expect(asyncNotified).toMatchObject({
      runState: "working",
      terminalCount: 6,
      backgroundTasks: [],
    });
    expect(allDone.slice(3, 5).map((s) => [s.taskId, s.status, s.summary])).toEqual([
      ["pi:run-6/task-1", "completed", "Async alpha finished."],
      ["pi:run-6/task-2", "completed", "Async beta finished."],
    ]);
    const asyncWakeReply = replies[6];
    expect(asyncWakeReply?.events).toMatchObject([
      { kind: "notice", level: "wakeup", contentOffset: 0 },
    ]);

    // 6. Busy wake joins launch reply before the next parent turn.
    expect(busyNotified).toMatchObject({
      runState: "working",
      terminalCount: 7,
      backgroundTasks: [],
    });
    expect(
      r.events.filter((e) => e.kind === "subagent_progress").map((e) => e.subagent?.taskId),
    ).toEqual([
      "pi:run-5/step%3A0",
      "pi:run-5/step%3A0",
      "pi:run-6/task-1",
      "pi:run-6/task-2",
      "pi:run-10/task-1",
      "pi:run-10/task-2",
    ]);
    expect(allDone.slice(5, 7).map((s) => [s.taskId, s.status, s.summary])).toEqual([
      ["pi:run-10/task-1", "completed", "Busy alpha finished."],
      ["pi:run-10/task-2", "completed", "Busy beta finished."],
    ]);
    const busyLaunchReply = replies[7];
    expect(busyLaunchReply?.events?.filter((e) => e.kind === "notice")).toMatchObject([
      {
        level: "wakeup",
        content: "Pi carried on",
        contentOffset: "Busy launch reply still running, ".length,
      },
    ]);

    // 7. Follow-up turn and queued prompt dispatch FIFO after settlement.
    expect(queued.steerTurnId).toEqual(expect.any(String));
    expect(queued.userStatuses.at(-1)).toBe("queued");
    expect(queued.userStatuses.slice(0, -1).every((s) => s === "done")).toBe(true);
    expect(drained.steerTurnId).toBeNull();
    expect(drained.userStatuses.every((s) => s === "done")).toBe(true);
    expect(drained.prompts.slice(-2)).toEqual(["journey-step:followup", "journey-step:queued"]);
  },
});
