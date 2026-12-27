import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { StreamProjection } from "../../../shared/stream-projection";
import { projectReplyEvent, projectSubagentEvent } from "../../src/workspace/stream-projection";
import { toWireEvent } from "../../src/workspace/summary";
import { historyMessage } from "./helpers/history";
import { PiSubagents } from "../../src/session/pi-subagents";
import { childCompletion } from "../../src/session/panel-dispatch";
import type { StreamEvent } from "../../src/session/types";
import { testDirectory } from "./helpers/temp-directory";
import { assistant as acpMessages } from "../snap/agy-slices.json";

const dir = () => testDirectory("pi-card-test-");
const writeStatus = (dir: string, value: object) =>
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(value));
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
const statusReply = (children: object[]) => ({
  asyncSnapshot: { runs: [{ id: "run", kind: "parallel", children }] },
});
const snapshot = statusReply([progress, { ...progress, id: "step:1" }]);
const jsonl = (...entries: object[]) =>
  entries.map((entry) => JSON.stringify(entry) + "\n").join("");
const header = { type: "session", id: "child-session", version: 3 };
function ownedTranscript(...entries: object[]) {
  const root = fs.realpathSync(dir());
  const owner = path.join(root, "parent.jsonl");
  const folder = path.join(root, "parent");
  fs.mkdirSync(folder);
  const sessionFile = path.join(folder, "session.jsonl");
  fs.writeFileSync(sessionFile, jsonl({ ...header, parentSession: owner }, ...entries));
  return { root, owner, sessionFile };
}

function harness(
  targets?: ConstructorParameters<typeof PiSubagents>[2],
  owner: string | null = null,
) {
  const events: StreamEvent[] = [];
  const request = vi.fn((method: string, params?: object): Promise<unknown> =>
    Promise.resolve(method === "status" && params ? { text: "retained tail" } : snapshot),
  );
  const cards = new PiSubagents(
    (e) => events.push(e),
    request,
    targets,
    () => owner,
  );
  return { cards, events, request };
}
describe("Pi child cards", () => {
  it("retires missing siblings only after a complete snapshot", async () => {
    const { cards, events, request } = harness([], "owner");
    cards.start("launch", { async: true, tasks: [{ agent: "tester" }, { agent: "tester" }] });
    cards.tool("launch", { runId: "run", asyncDir: dir() }, true);
    await cards.refresh();

    await cards.recover("owner");
    for (const reply of [
      { text: "no snapshot" },
      { asyncSnapshot: { runs: [], omitted: { runs: 1 } } },
    ]) {
      request.mockResolvedValueOnce(reply);
      await cards.refresh();
      expect(cards.targets).toHaveLength(2);
    }
    request.mockResolvedValueOnce({ asyncSnapshot: { runs: [] } });
    await cards.refresh();
    expect(cards.targets).toEqual([]);
    expect(events.filter((e) => e.kind === "subagent_done")).toHaveLength(2);
  });

  it("projects foreground workflow traces and settled siblings before the group returns", () => {
    // Masked workflow receipt and child JSONL split at the UI snapshot.
    // pi-subagents 0.91 projected the live summary offline from the launch
    // metadata and completed runs. The receipt supplies the final state.
    const root = fs.realpathSync(dir());
    const owner = path.join(root, "parent.jsonl");
    const file = path.join(__dirname, "fixtures/pi-foreground.json.gz");
    const tape = JSON.parse(gunzipSync(fs.readFileSync(file)).toString(), (k, v: unknown) =>
      k === "sessionFile" ? path.join(root, "parent", String(v)) : v,
    ) as {
      args: Record<string, unknown>;
      live: unknown;
      terminal: { results: { sessionFile: string; finalOutput: string }[] };
      sessions: { header: object; before: object[]; after: object[] }[];
    };
    const write = (complete: boolean) =>
      tape.sessions.forEach(({ header, before, after }, i) => {
        const { sessionFile } = tape.terminal.results[i];
        if (complete) fs.appendFileSync(sessionFile, jsonl(...after));
        else {
          fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
          fs.writeFileSync(sessionFile, jsonl({ ...header, parentSession: owner }, ...before));
        }
      });
    const live = harness([], owner),
      replay = harness([], owner);
    for (const { cards } of [live, replay]) cards.start("tool", tape.args);
    write(false);
    live.cards.tool("tool", tape.live, false);
    expect.soft(live.cards.tasks.map((t) => t.id)).toEqual(["pi:group/task-1", "pi:group/task-2"]);
    expect
      .soft(
        live.events.flatMap((e) =>
          e.subagent?.events ? [e.subagent.events.filter((t) => t.toolResult).length] : [],
        ),
      )
      .toEqual([26, 27, 24, 5]);
    write(true);
    for (const { cards, events } of [live, replay]) {
      cards.tool("tool", tape.terminal, true);
      const msg = historyMessage("reply", "");
      const client = new StreamProjection<StreamEvent>({ content: "" });
      for (const event of events) {
        const projected =
          event.kind === "subagent_start"
            ? projectReplyEvent([msg], msg, event).projected
            : projectSubagentEvent(msg, event);
        if (projected) client.fold(toWireEvent(projected));
      }
      const saved = msg.events!.map(toWireEvent);
      expect(client.events).toEqual(saved);
      const cardsByTask = saved.filter((e) => e.kind === "subagent_start").map((e) => e.subagent!);
      expect
        .soft(cardsByTask.map((c) => [c.status, c.eventCount, c.usage?.toolUses, c.durationMs]))
        .toEqual([
          ["completed", 78, 43, 597416],
          ["completed", 73, 42, 614540],
          ["completed", 42, 24, 320088],
          ["completed", 5, 5, 36814],
        ]);
      expect(cardsByTask.map((c) => c.summary)).toEqual(
        tape.terminal.results.map((r) => r.finalOutput),
      );
      expect(saved.filter((e) => e.kind === "subagent_done")).toHaveLength(4);
    }
  });

  it("enriches a failed fork with the final safe preview even without assistant text", () => {
    const { owner, sessionFile } = ownedTranscript({
      type: "message",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "Copied history" }] },
    });
    const { cards, events } = harness([], owner);
    cards.start("group", { async: false, context: "fork" });
    const workflowChildren = { children: [{ childId: "task-1", sessionFile, state: "failed" }] };
    cards.tool("group", { workflowChildren }, false);
    const result = {
      workflowKey: "task-1",
      exitCode: 1,
      finalOutput: "",
      error: "failed",
      progressSummary: { toolCount: 1, durationMs: 128 },
      toolCalls: [{ text: "$ example" }],
    };
    cards.tool("group", { workflowChildren, results: [result] }, true);
    expect(JSON.stringify(events)).not.toContain("Copied history");
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_enrichment",
      subagent: { summary: "failed", durationMs: 128, events: [{ toolName: "bash" }] },
    });
  });

  it("omits unmeasured ACP token counts on recovery", async () => {
    const { owner, sessionFile, root } = ownedTranscript({
      type: "message",
      message: acpMessages[0],
    });
    const asyncDir = path.join(root, "run");
    fs.mkdirSync(asyncDir);
    const targets = [{ asyncDir, runId: "run", taskId: "pi:run/step%3A0" }];
    writeStatus(asyncDir, {
      mode: "single",
      runId: "run",
      sessionId: owner,
      steps: [
        { status: "running", context: "fresh", sessionFile, toolCount: 1, tokens: { total: 0 } },
      ],
    });
    const { cards, events } = harness(targets, owner);
    await cards.recover(owner);
    expect(events.at(-1)?.subagent?.usage).toMatchObject({ toolUses: 1, totalTokens: undefined });
  });

  it("tracks a detached runner independently and retires it when its status disappears", async () => {
    const root = dir(),
      asyncDir = path.join(root, "workflow"),
      childDir = path.join(root, "worker");
    for (const d of [asyncDir, childDir]) fs.mkdirSync(d);
    const target = { asyncDir, runId: "workflow", taskId: "pi:workflow/selected" };
    writeStatus(asyncDir, {
      runId: "workflow",
      sessionId: "owner",
      mode: "workflow",
      state: "complete",
      steps: [{ workflowKey: "selected", runId: "worker", status: "detached" }],
    });
    writeStatus(childDir, {
      runId: "worker",
      sessionId: "owner",
      mode: "single",
      parentWorkflowRunId: "workflow",
      pid: process.pid,
      state: "running",
      steps: [{ status: "running" }],
    });
    const { cards, events, request } = harness([target], "owner");
    await cards.recover("owner");
    await cards.stop(target.taskId, "owner");
    expect(request).toHaveBeenCalledWith("stop", { id: "worker" });
    fs.unlinkSync(path.join(childDir, "status.json"));
    await cards.recover("owner");
    expect(cards.targets).toEqual([]);
    expect(events.at(-1)?.subagent?.status).toBe("stopped");
  });

  it("recovers owned output and refuses linked output before falling back to a transcript", async () => {
    const asyncDir = dir();
    const target = { runId: "run", asyncDir, taskId: "pi:run/step%3A0" };
    const status = {
      runId: "run",
      sessionId: "owner",
      state: "complete",
      steps: [{ status: "completed", savedOutputPath: "final.md" }],
    };
    fs.writeFileSync(path.join(asyncDir, "final.md"), "cold output");
    for (const override of [{ sessionId: "other" }, { runId: "other" }, { steps: [] }]) {
      writeStatus(asyncDir, { ...status, ...override });
      const { cards, events } = harness([target]);
      await cards.recover("owner");
      expect(cards.targets).toEqual([]);
      expect(events.map((e) => [e.kind, e.subagent?.status, e.subagent?.summary])).toEqual([
        ["subagent_done", "stopped", undefined],
      ]);
    }
    const root = fs.realpathSync.native(asyncDir);
    const alias = path.join(path.dirname(root), path.basename(root).toUpperCase());
    const saved = fs.existsSync(alias) ? alias : root;
    const owner = path.join(root, "parent.jsonl");
    fs.writeFileSync(owner, "");
    writeStatus(asyncDir, {
      ...status,
      sessionId: path.join(saved, "parent.jsonl"),
      steps: [{ status: "completed", savedOutputPath: path.join(saved, "final.md") }],
    });
    const { cards, events } = harness([target]);
    await cards.recover(owner);
    expect(events.at(-1)).toMatchObject({
      kind: "subagent_done",
      subagent: { summary: "cold output" },
    });
    expect(events.filter((e) => e.kind === "subagent_start")).toHaveLength(0);
    const next = harness([target]);
    const outside = path.join(dir(), "outside.md");
    fs.writeFileSync(outside, "unrelated output");
    fs.linkSync(outside, path.join(asyncDir, "linked.md"));
    status.steps[0] = { status: "running", savedOutputPath: "linked.md" };
    writeStatus(asyncDir, status);
    next.request.mockResolvedValueOnce(statusReply([progress]));
    await next.cards.recover("owner", true);
    expect(next.cards.targets).toEqual([target]);
    await next.cards.recover("owner");
    expect(next.cards.targets).toEqual([]);
    expect(next.events.at(-1)?.subagent).toMatchObject({
      status: "completed",
      summary: "Checking",
    });
    next.request.mockResolvedValueOnce({ asyncSnapshot: { runs: [] } });
    await next.cards.recover("owner", true);
    expect(next.events.at(-1)?.subagent?.summary).toBe("Transcript tail:\nretained tail");
  });

  it("defers completion when the transcript disconnects mid-read", async () => {
    const { cards, request, events } = harness();
    cards.tool("tool", { runId: "run", asyncDir: dir() }, true);
    await cards.refresh();
    const aborted = Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
      cause: new Error("Panel connection closed"),
    });
    const complete = statusReply([{ ...progress, state: "complete" }]);
    request.mockResolvedValueOnce(complete).mockRejectedValueOnce(aborted);
    await cards.refresh();
    expect(events.filter((e) => e.kind === "subagent_done")).toEqual([]);
    expect(cards.tasks).toHaveLength(2);
    request.mockResolvedValueOnce(complete).mockResolvedValueOnce({ text: "reconciled tail" });
    await cards.refresh();
    expect(events.filter((e) => e.kind === "subagent_done")).toMatchObject([
      { subagent: { status: "completed", summary: "Transcript tail:\nreconciled tail" } },
    ]);
  });

  it("stops a ninth child omitted by the snapshot without settling its siblings", async () => {
    const asyncDir = dir();
    const steps = Array.from({ length: 9 }, (_, i) => ({
      workflowKey: `task-${i + 1}`,
      agent: "worker",
      status: "running",
    }));
    writeStatus(asyncDir, { runId: "run", sessionId: "owner", state: "running", steps });
    const { cards, events, request } = harness([], "owner");
    request.mockResolvedValue(
      statusReply(steps.slice(0, 8).map((s) => ({ ...progress, id: s.workflowKey }))),
    );
    cards.tool("launch-1", { runId: "run", asyncDir }, true);
    await cards.refresh();
    expect(cards.tasks).toHaveLength(9);
    expect(cards.targets.map((t) => t.taskId)).toContain("pi:run/task-9");
    await cards.stop("pi:run/task-9", "owner");
    expect(request).toHaveBeenCalledWith("stop", { id: "run", childId: "task-9" });

    // Parent completion with a status-less success:false sibling and a detached child only closes terminal children.
    const partial = childCompletion({
      runId: "run",
      results: [
        { index: 0, workflowKey: "task-1", success: false },
        { index: 1, workflowKey: "task-2", status: "completed", detached: true },
        { index: 8, workflowKey: "task-9", status: "completed", finalOutput: "ninth done" },
      ],
    });
    cards.onAsyncComplete(partial!);
    await Promise.all([cards.recover("owner"), cards.refresh()]);
    expect(events.filter((e) => e.kind === "subagent_done")).toMatchObject([
      { subagent: { taskId: "pi:run/task-9", status: "completed", summary: "ninth done" } },
    ]);
    expect(cards.targets).toHaveLength(8);
  });

  it("maps foreground execution.status and retires a previously shown card on detached handoff", () => {
    const { cards, events } = harness();
    cards.start("fg", {
      async: false,
      tasks: [{ agent: "a" }, { agent: "b" }, { agent: "c" }, { agent: "d" }],
    });
    cards.tool(
      "fg",
      { runId: "fg-run", progress: [{ index: 0, workflowKey: "task-1", agent: "a" }] },
      false,
    );
    cards.tool(
      "fg",
      {
        runId: "fg-run",
        results: [
          { index: 0, workflowKey: "task-1", exitCode: 0, execution: { status: "detached" } },
          { index: 1, workflowKey: "task-2", exitCode: 1, execution: { status: "paused" } },
          {
            index: 2,
            workflowKey: "task-3",
            exitCode: 0,
            execution: { status: "failed", timedOut: true, error: "timed out" },
          },
          { index: 3, workflowKey: "task-4", exitCode: 0, execution: { status: "detached" } },
        ],
      },
      true,
    );
    expect(cards.tasks).toEqual([]);
    expect(
      events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [e.subagent?.taskId, e.subagent?.status, e.subagent?.summary]),
    ).toEqual([
      ["pi:fg-run/task-1", "stopped", undefined],
      ["pi:fg-run/task-2", "paused", undefined],
      ["pi:fg-run/task-3", "failed", "timed out"],
    ]);
  });

  it("does not display the ACP effort twice on the child card", () => {
    const { cards, events } = harness();
    cards.tool("tool", { results: [{ exitCode: 0, model: "claude-opus-5-5-high:high" }] }, true);
    expect(events.at(-1)?.subagent).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
  });
});
