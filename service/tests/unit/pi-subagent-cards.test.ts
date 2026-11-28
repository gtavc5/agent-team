import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { PiSubagents } from "../../src/session/pi-subagents";
import type { StreamEvent } from "../../src/session/types";
import { testDirectory } from "./helpers/temp-directory";

const dir = () => testDirectory("pi-card-test-");
const progress = {
  kind: "step",
  id: "step:0",
  state: "running",
  agent: "tester",
  model: "offline",
  thinking: "high",
  progressText: "Checking",
  activity: { currentTool: "read" },
};
const snapshot = {
  asyncSnapshot: {
    runs: [{ id: "run", kind: "parallel", children: [progress, { ...progress, id: "step:1" }] }],
  },
};
function harness(targets?: ConstructorParameters<typeof PiSubagents>[2]) {
  const events: StreamEvent[] = [];
  const request = vi.fn((method: string, params?: object) =>
    Promise.resolve(method === "status" && params ? { text: "retained tail" } : snapshot),
  );
  const cards = new PiSubagents((e) => events.push(e), request, targets);
  return { cards, events, request };
}
describe("Pi child cards", () => {
  it("keeps foreground progress and final output on one card per child", () => {
    const { cards, events } = harness();
    cards.tool(
      "tool",
      { runId: "foreground", progress: [{ index: 0, agent: "reviewer", currentTool: "read" }] },
      false,
    );
    cards.tool(
      "tool",
      {
        runId: "foreground",
        results: [{ index: 0, agent: "reviewer", exitCode: 0, finalOutput: "finished" }],
      },
      true,
    );
    expect(events.filter((e) => e.kind === "subagent_start")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_done",
      subagent: {
        taskId: events[0].subagent!.taskId,
        summary: "finished",
        lastTool: "read",
        cancellable: false,
      },
    });
  });
  it("deduplicates live progress lines, stops only the selected child and delivers retained output", async () => {
    const { cards, request, events } = harness();
    cards.tool("tool", { runId: "run", asyncDir: dir() }, true);
    await cards.refresh();
    await cards.refresh();
    expect(
      events.filter((e) => e.subagent?._innerEvent?.content === "read — Checking"),
    ).toHaveLength(2);
    const [first, second] = cards.tasks;
    await cards.stop(second.id, "owner");
    expect(request).toHaveBeenCalledWith("stop", { id: "run", childId: "step:1" });
    const output = "final answer\n".repeat(501);
    cards.tool(
      "run",
      {
        runId: "run",
        results: [
          {
            index: 1,
            workflowKey: "step:1",
            agent: "tester",
            status: "completed",
            finalOutput: output,
          },
        ],
      },
      true,
    );
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_done",
      subagent: { taskId: second.id, summary: output, model: "offline", effort: "high" },
    });
    expect(cards.tasks.map((t) => t.id)).toEqual([first.id]);
  });
  it("recovers a targeted transcript when status is terminal without an async completion notice", async () => {
    const { cards, request, events } = harness();
    cards.tool("tool", { runId: "run", asyncDir: dir() }, true);
    await cards.refresh();
    request.mockResolvedValueOnce({
      asyncSnapshot: {
        runs: [{ id: "run", kind: "parallel", children: [{ ...progress, state: "failed" }] }],
      },
    });
    await cards.refresh();
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_done",
      subagent: { taskId: "pi:run/step%3A0", summary: "Transcript tail:\nretained tail" },
    });
  });
  it("fails both restored cards when their detached runner exited without writing a terminal state", async () => {
    const asyncDir = dir(),
      pid = spawnSync(process.execPath, ["-e", ""]).pid;
    const steps = ["left", "right"].map((workflowKey) => ({ workflowKey, status: "running" }));
    fs.writeFileSync(
      path.join(asyncDir, "status.json"),
      JSON.stringify({ runId: "run", sessionId: "owner", pid, steps }),
    );
    const targets = steps.map(({ workflowKey }) => ({
      runId: "run",
      taskId: `pi:run/${workflowKey}`,
      asyncDir,
    }));
    const { cards, events, request } = harness(targets);
    await cards.recover("owner");
    expect(
      events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [e.subagent!.taskId, e.subagent!.status, e.content]),
    ).toEqual(targets.map((t) => [t.taskId, "failed", "Subagent runner exited"]));
    expect(cards.targets).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });
  it("stops only the verified single runner for a cold workflow child", async () => {
    const root = dir(),
      asyncDir = path.join(root, "workflow"),
      child = path.join(root, "worker"),
      bundle = path.join(root, "bundle");
    for (const d of [asyncDir, child, bundle]) fs.mkdirSync(d);
    fs.writeFileSync(
      path.join(bundle, "control-channel.js"),
      `exports.requestAsyncStop=(dir,payload)=>require('node:fs').writeFileSync(require('node:path').join(dir,'stop'),JSON.stringify(payload));`,
    );
    const disk = {
      runId: "workflow",
      sessionId: "owner",
      mode: "workflow",
      state: "running",
      steps: [{ workflowKey: "selected", runId: "worker", status: "running" }],
    };
    const target = { asyncDir, runId: "workflow", taskId: "pi:workflow/selected" };
    const store = (dir: string, v: unknown) =>
      fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(v));
    store(asyncDir, disk);
    const own = {
      runId: "worker",
      mode: "single",
      sessionId: "other",
      parentWorkflowRunId: "workflow",
      state: "running",
    };
    store(child, own);
    const { cards } = harness([target]);
    const stop = () => cards.stop(target.taskId, "owner", root, false);
    await expect(stop()).rejects.toThrow();
    store(child, { ...own, sessionId: "owner" });
    store(asyncDir, { ...disk, state: "paused" });
    await expect(stop()).rejects.toThrow();
    store(asyncDir, disk);
    await stop();
    expect(fs.existsSync(path.join(asyncDir, "stop"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(child, "stop"), "utf8"))).toEqual({
      source: "panel-host-fallback",
    });
  });
  it.each(["missing.md", "linked.md"])(
    "recovers owned output and falls back to a transcript for %s",
    async (fallback) => {
      const asyncDir = dir();
      const target = { runId: "run", asyncDir, taskId: "pi:run/step%3A0" };
      const status = {
        runId: "run",
        sessionId: "owner",
        state: "complete",
        steps: [{ status: "completed", savedOutputPath: "final.md" }],
      };
      fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(status));
      fs.writeFileSync(path.join(asyncDir, "final.md"), "cold output");
      const { cards, events } = harness([target]);
      await cards.recover("different-session");
      expect(events).toEqual([]);
      await cards.recover("owner");
      expect(events.at(-1)).toMatchObject({
        kind: "subagent_done",
        subagent: { summary: "cold output" },
      });
      expect(events.filter((e) => e.kind === "subagent_start")).toHaveLength(0);
      const next = harness([target]);
      const outside = path.join(dir(), "outside.md");
      fs.writeFileSync(outside, "unrelated output");
      fs.linkSync(outside, path.join(asyncDir, "linked.md"));
      status.steps[0].savedOutputPath = fallback;
      fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(status));
      await next.cards.recover("owner");
      expect(next.cards.targets).toEqual([target]);
      expect(next.request).not.toHaveBeenCalled();
      await next.cards.recover("owner", true);
      expect(next.request).toHaveBeenCalledWith("status", {
        id: "run",
        index: 0,
        view: "transcript",
        lines: 500,
      });
      expect(next.events.at(-1)?.subagent?.summary).toBe("Transcript tail:\nretained tail");
    },
  );
});
