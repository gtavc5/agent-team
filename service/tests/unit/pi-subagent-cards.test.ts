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
const redacted = "[prompt redacted]";
const jsonl = (...entries: object[]) =>
  entries.map((entry) => JSON.stringify(entry) + "\n").join("");
const assistant = (...content: object[]) => ({
  type: "message",
  message: { role: "assistant", content },
});
const answer = (text: string) => assistant({ type: "text", text });
const header = { type: "session", id: "child-session", version: 3 };
const trace = (events: StreamEvent[]) =>
  events.filter((event) => event.subagent?.events).at(-1)?.subagent?.events;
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
  it("preserves a seeded prompt and upgrades the title when the child reports its session name", () => {
    const { cards, events } = harness();
    cards.start("tool", {
      agent: "reviewer",
      label: "Check parser",
      task: "Inspect error handling",
    });
    cards.tool(
      "tool",
      { runId: "run", progress: [{ index: 0, task: redacted, label: redacted }] },
      false,
    );
    expect(events[0]).toMatchObject({
      kind: "subagent_start",
      toolUseId: "tool",
      subagent: {
        description: "Check parser",
        prompt: "Inspect error handling",
        agentType: "reviewer",
      },
    });
    cards.tool(
      "tool",
      { runId: "run", progress: [{ index: 0, sessionName: "Parser review", task: redacted }] },
      false,
    );
    cards.tool(
      "tool",
      {
        runId: "run",
        results: [{ index: 0, task: redacted, label: "Reported title", exitCode: 0 }],
      },
      true,
    );
    expect(
      events.filter((e) => e.kind === "subagent_enrichment").map((e) => e.subagent!.description),
    ).toEqual(["Parser review", "Reported title"]);
    expect(events.at(-1)?.subagent).toMatchObject({
      prompt: "Inspect error handling",
      status: "completed",
    });
    expect(JSON.stringify(events)).not.toContain(redacted);
  });

  it.each([
    [
      {
        tasks: [
          { agent: "scout", task: "Task one" },
          { agent: "scout", task: "Task two", label: "Second lane" },
        ],
      },
      ["step:0", "step:1"],
    ],
    [
      {
        workflow: "parallel",
        args: {
          tasks: [
            { agent: "scout", task: "Task one" },
            { agent: "scout", task: "Task two", label: "Second lane" },
          ],
        },
      },
      ["task-1", "task-2"],
    ],
    [
      {
        chain: [
          { agent: "scout", task: "Task one" },
          { parallel: [{ agent: "scout", task: "Task two", label: "Second lane" }] },
        ],
      },
      ["step-1", "step-2-1"],
    ],
  ] as const)("joins launch intent to the correct sibling (%j)", (args, ids) => {
    const { cards, events } = harness();
    cards.start("call", args);
    cards.tool(
      "call",
      {
        runId: "run",
        results: [...ids].reverse().map((id) => ({
          ...(id.startsWith("step:")
            ? { index: Number(id.slice(5)) }
            : { workflowKey: id, index: 0 }),
          task: redacted,
          exitCode: 0,
        })),
      },
      true,
    );
    expect(
      events
        .filter((e) => e.kind === "subagent_done")
        .map((e) => [e.subagent?.description, e.subagent?.prompt]),
    ).toEqual([
      ["Second lane", "Task two"],
      ["scout", "Task one"],
    ]);
  });

  it("does not seed or project management calls", () => {
    const { cards, events } = harness();
    cards.start("call", {
      action: "status",
      label: "Not a launch",
      agent: "scout",
      task: "Not a task",
    });
    cards.tool("call", { mode: "management", results: [{ task: redacted }] }, true);
    expect(events).toEqual([]);
  });

  it("follows a late-created native file once, including split UTF-8 and matched tool results", () => {
    const root = fs.realpathSync(dir());
    const parent = path.join(root, "parent.jsonl");
    const folder = path.join(root, "parent", "run", "run-0");
    fs.mkdirSync(folder, { recursive: true });
    const sessionFile = path.join(folder, "session.jsonl");
    const { cards, events } = harness([], parent);
    const update = (data: object = {}) =>
      cards.tool(
        "tool",
        { progress: [{ index: 0, agent: "tester", sessionFile, ...data }] },
        false,
      );
    update({ currentTool: "grep", currentToolArgs: "preview" });
    expect(trace(events)).toMatchObject([{ kind: "tool_use", toolName: "grep" }]);
    const tool = assistant(
      { type: "thinking", thinking: "Inspect café" },
      { type: "text", text: "Before grep" },
      { type: "toolCall", id: "grep-1", name: "grep", arguments: { pattern: "café", path: "src" } },
    );
    fs.writeFileSync(parent, jsonl({ ...header, id: "parent" }));
    const usage = { input: 11, output: 1, cacheRead: 30, cacheWrite: 1, totalTokens: 43 };
    const bytes = Buffer.from(
      jsonl({ ...header, parentSession: parent }, { ...tool, message: { ...tool.message, usage } }),
    );
    const cut = bytes.indexOf(Buffer.from("é")) + 1;
    fs.writeFileSync(sessionFile, bytes.subarray(0, cut));
    update(); // Linked history is not proof of a fresh context.
    expect(trace(events)?.[0].toolName).toBe("grep");
    update({ context: "fresh" });
    expect(trace(events)).toEqual([]);
    fs.appendFileSync(sessionFile, bytes.subarray(cut));
    update();
    expect(events.at(-1)?.subagent?.usage?.totalTokens).toBe(12);
    const before = events.length;
    update();
    expect(events).toHaveLength(before);
    expect(trace(events)).toMatchObject([
      { kind: "thinking", content: "Inspect café" },
      { kind: "text", content: "Before grep" },
      {
        kind: "tool_use",
        toolName: "grep",
        toolUseId: "grep-1",
        content: "**Grep** `café` in `src`",
      },
    ]);
    fs.appendFileSync(
      sessionFile,
      jsonl(
        {
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "grep-1",
            toolName: "grep",
            content: [{ type: "text", text: "match" }, { type: "image" }],
            isError: true,
          },
        },
        {
          type: "message",
          message: { ...answer("Final answer").message, usage: { input: 2, output: 2 } },
        },
      ),
    );
    update({ tokens: 12, toolCount: 1 }); // The status writer is one message behind JSONL.
    expect(events.at(-1)?.subagent?.usage).toMatchObject({ totalTokens: 16, toolUses: 1 });
    const fresh = harness([], parent);
    fresh.cards.tool(
      "tool",
      { progress: [{ index: 0, agent: "tester", context: "fresh", sessionFile, toolCount: 1 }] },
      false,
    );
    expect(trace(fresh.events)).toEqual(trace(events));
    expect(fresh.events.at(-1)?.subagent?.usage).toEqual(events.at(-1)?.subagent?.usage);
    expect(trace(events)).toHaveLength(3);
    expect(trace(events)?.[2]).toMatchObject({
      toolResult: "match\n[image]",
      toolResultIsError: true,
    });
    cards.tool(
      "tool",
      {
        results: [
          {
            index: 0,
            exitCode: 0,
            finalOutput: "Final answer",
            usage: { input: 13, output: 3, cacheRead: 3, cacheWrite: 1 },
            progressSummary: { toolCount: 1, durationMs: 25 },
          },
        ],
      },
      true,
    );
    expect(events.at(-1)?.subagent).toMatchObject({
      summary: "Final answer",
      status: "completed",
      usage: { totalTokens: 16, toolUses: 1, durationMs: 25 },
    });
    expect(trace(events)?.map((event) => event.content)).not.toContain("Final answer");
  });

  it("removes the final answer from a live trace when a later assistant turn has no text", () => {
    const root = fs.realpathSync(dir());
    const nativeDir = path.join(root, "parent");
    fs.mkdirSync(nativeDir);
    const sessionFile = path.join(nativeDir, "session.jsonl");
    const endedBy = { type: "thinking", thinking: "Last thought" };
    fs.writeFileSync(
      sessionFile,
      jsonl(header, answer("Intermediate"), answer("Final"), assistant(endedBy)),
    );
    const { cards, events } = harness([], path.join(root, "parent.jsonl"));
    cards.tool("tool", { progress: [{ index: 0, sessionFile }] }, false);
    expect(trace(events)?.map((event) => event.content)).toEqual([
      "Intermediate",
      "Final",
      "Last thought",
    ]);
    cards.tool("tool", { results: [{ index: 0, exitCode: 0, finalOutput: "Final" }] }, true);
    expect(trace(events)?.map((event) => event.content)).toEqual(["Intermediate", "Last thought"]);
    expect(events.at(-1)?.subagent?.summary).toBe("Final");
  });

  it("uses tool previews without repeating current, completed or bare tool observations", () => {
    const { cards, events } = harness();
    const update = (data: object) =>
      cards.tool("tool", { progress: [{ index: 0, ...data }] }, false);
    const recentTools = [{ tool: "grep", args: "pattern", endMs: 20 }];
    const current = { currentTool: "grep", currentToolArgs: "pattern", currentToolStartedAt: 10 };
    update(current);
    update({ currentTool: "grep" });
    update({ ...current, recentTools });
    update({ recentTools });
    update({ currentTool: "grep", recentTools });
    update({ recentTools: [...recentTools, { tool: "grep", args: "pattern", endMs: 30 }] });
    expect(trace(events)).toMatchObject([
      { kind: "tool_use", toolName: "grep", content: "**grep** pattern" },
      { kind: "tool_use", toolName: "grep", content: "**grep** pattern" },
    ]);
    expect(events.flatMap((event) => event.subagent?._innerEvent ?? [])).toEqual([]);
  });

  it("does not read symlink, hard-link or foreign session history", () => {
    const root = fs.realpathSync(dir()),
      child = path.join(root, "parent");
    fs.mkdirSync(child);
    const outside = path.join(root, "other.jsonl");
    fs.writeFileSync(outside, jsonl(header, answer("Private text")));
    const hard = path.join(child, "hard.jsonl"),
      linkedDir = path.join(child, "linked"),
      foreign = path.join(child, "foreign.jsonl");
    fs.linkSync(outside, hard);
    fs.symlinkSync(root, linkedDir, process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(foreign, jsonl({ ...header, parentSession: outside }, answer("Private text")));
    for (const sessionFile of [outside, hard, path.join(linkedDir, "other.jsonl"), foreign]) {
      const { cards, events } = harness([], path.join(root, "parent.jsonl"));
      cards.tool(
        "tool",
        {
          results: [
            {
              index: 0,
              sessionFile,
              context: "fresh",
              exitCode: 0,
              toolCalls: [{ text: "$ echo preview", expandedText: "$ echo preview" }],
            },
          ],
        },
        true,
      );
      expect(JSON.stringify(events)).not.toContain("Private text");
      expect(trace(events)).toMatchObject([{ kind: "tool_use", toolName: "bash" }]);
    }
  });

  it("deduplicates live background status, stops only the selected child and delivers retained output", async () => {
    const { cards, request, events } = harness();
    cards.tool("tool", { runId: "run", asyncDir: dir() }, true);
    await cards.refresh();
    await cards.refresh();
    expect(
      events.filter((e) => e.kind === "subagent_progress").map((e) => e.subagent),
    ).toMatchObject([
      { lastTool: "read", summary: "Checking" },
      { lastTool: "read", summary: "Checking" },
    ]);
    expect(trace(events)).toBeUndefined();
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
  it("follows the owned async step's native session when the RPC snapshot has no path", async () => {
    const root = fs.realpathSync(dir());
    const asyncDir = path.join(root, "run"),
      owner = path.join(root, "parent.jsonl");
    const nativeDir = path.join(root, "parent", "run", "run-0");
    const sessionFile = path.join(nativeDir, "session.jsonl");
    fs.mkdirSync(asyncDir);
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.writeFileSync(
      sessionFile,
      jsonl(header, assistant({ type: "thinking", thinking: "Native async trace" })),
    );
    const writeStatus = (sessionId: string) =>
      fs.writeFileSync(
        path.join(asyncDir, "status.json"),
        JSON.stringify({
          runId: "run",
          sessionId,
          steps: [
            {
              sessionFile,
              sessionName: "Async tester",
              tokens: { input: 9, output: 3, total: 12 },
              toolCount: 0,
            },
          ],
        }),
      );
    writeStatus("another owner");
    const { cards, events } = harness([], owner);
    cards.tool("tool", { runId: "run", asyncDir }, true);
    await cards.refresh();
    expect(trace(events)).toBeUndefined();
    writeStatus(owner);
    await cards.refresh();
    expect(trace(events)).toMatchObject([{ kind: "thinking", content: "Native async trace" }]);
    expect(events.at(-1)?.subagent).toMatchObject({
      description: "Async tester",
      usage: { totalTokens: 12, toolUses: 0 },
    });
    fs.appendFileSync(sessionFile, jsonl(answer("Retained answer")));
    cards.tool(
      "run",
      { results: [{ index: 0, status: "completed", finalOutput: "Retained answer" }] },
      true,
    );
    expect(events.at(-1)?.subagent).toMatchObject({ summary: "Retained answer" });
    expect(trace(events)).toHaveLength(1);
  });

  it("waits for resolved workflow context and measured foreground counters", () => {
    const root = fs.realpathSync(dir()),
      owner = path.join(root, "parent.jsonl");
    const folder = path.join(root, "parent"),
      sessionFile = path.join(folder, "session.jsonl");
    fs.mkdirSync(folder);
    fs.writeFileSync(
      sessionFile,
      jsonl(
        { ...header, parentSession: owner },
        assistant({ type: "thinking", thinking: "Fresh thought" }),
      ),
    );
    const { cards, events } = harness([], owner);
    cards.start("tool", { tasks: [{ agent: "tester", task: "inspect" }] });
    const update = (context: string, measured = {}) =>
      cards.tool(
        "tool",
        {
          context,
          workflowChildren: {
            children: [
              {
                childId: "task-1",
                sessionFile,
                activity: { tokens: 0, toolCount: 1, ...measured },
              },
            ],
          },
        },
        false,
      );
    update("mixed");
    expect(trace(events)).toBeUndefined();
    expect(events.at(-1)?.subagent?.usage).toEqual({ toolUses: 1, durationMs: 0 });
    update("fresh");
    expect(trace(events)).toMatchObject([{ kind: "thinking", content: "Fresh thought" }]);
    update("fresh", { turnCount: 1 }); // A turn alone does not prove zero usage.
    expect(events.at(-1)?.subagent?.usage?.totalTokens).toBeUndefined();
    update("fresh", { turnCount: 1, inputTokens: 0, outputTokens: 0 });
    expect(events.at(-1)?.subagent?.usage?.totalTokens).toBe(0);
  });

  it("ignores foreground progress and usage initialized to zero before any assistant usage", () => {
    const { cards, events } = harness();
    cards.tool("tool", { progress: [{ index: 0, toolCount: 1, tokens: 0 }] }, false);
    expect(events.at(-1)?.subagent?.usage).toEqual({ toolUses: 1, durationMs: 0 });
    cards.tool(
      "tool",
      {
        results: [
          {
            index: 0,
            usage: { input: 0, output: 0, turns: 0 },
            progressSummary: { tokens: 0, toolCount: 1 },
            exitCode: 1,
          },
        ],
      },
      true,
    );
    expect(events.at(-1)?.subagent?.usage?.totalTokens).toBeUndefined();
  });

  it("keeps a fork preview-only when later observations omit the launch context", () => {
    const root = fs.realpathSync(dir());
    const owner = path.join(root, "parent.jsonl");
    const folder = path.join(root, "parent");
    fs.mkdirSync(folder);
    const sessionFile = path.join(folder, "session.jsonl");
    fs.writeFileSync(
      sessionFile,
      jsonl({ ...header, parentSession: owner }, answer("Copied history")),
    );
    const { cards, events } = harness([], owner);
    cards.start("tool", { context: "fork", agent: "tester" });
    cards.tool(
      "tool",
      { progress: [{ sessionFile, recentTools: [{ tool: "read", args: "preview", endMs: 1 }] }] },
      false,
    );
    cards.tool("tool", { results: [{ exitCode: 0, sessionFile }] }, true);
    expect(trace(events)).toMatchObject([{ kind: "tool_use", content: "**read** preview" }]);
    expect(JSON.stringify(events)).not.toContain("Copied history");
  });

  it("joins only an owned workflow child's live telemetry, including during cold recovery", async () => {
    const root = fs.realpathSync(dir());
    const owner = path.join(root, "parent.jsonl");
    const asyncDir = path.join(root, "run"),
      childDir = path.join(root, "worker");
    const folder = path.join(root, "parent"),
      sessionFile = path.join(folder, "session.jsonl");
    for (const d of [asyncDir, childDir, folder]) fs.mkdirSync(d);
    fs.writeFileSync(
      sessionFile,
      jsonl(
        { ...header, parentSession: owner },
        assistant({ type: "thinking", thinking: "Native history" }),
      ),
    );
    const step = {
      workflowKey: "step:0",
      label: "Parent label",
      sessionFile,
      runId: "worker",
      status: "running",
    };
    const write = (dir: string, value: object) =>
      fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(value));
    write(asyncDir, { mode: "workflow", runId: "run", sessionId: owner, steps: [step] });
    const child = {
      mode: "single",
      runId: "worker",
      sessionId: owner,
      parentWorkflowRunId: "run",
      steps: [
        {
          context: "fork",
          sessionFile: "not the workflow session",
          label: "Not the workflow label",
          workflowKey: "wrong-key",
          tokens: 19,
          toolCount: 3,
          recentTools: [{ tool: "grep", args: "preview", endMs: 1 }],
          progressText: "Checking child",
          thinking: "medium",
          model: "child-model",
          durationMs: 29,
        },
      ],
    };
    const target = { asyncDir, runId: "run", taskId: "pi:run/step%3A0" };
    const { cards, events, request } = harness([target], owner);
    request.mockResolvedValue({
      asyncSnapshot: {
        runs: [
          {
            id: "run",
            kind: "workflow",
            children: [{ ...progress, activity: { currentTool: "read", toolCount: 2 } }],
          },
        ],
      },
    });
    for (const wrong of [
      { sessionId: "other" },
      { parentWorkflowRunId: "other" },
      { mode: "parallel" },
    ]) {
      write(childDir, { ...child, ...wrong });
      await cards.refresh();
      expect(events.at(-1)?.subagent?.usage?.totalTokens).toBeUndefined();
      expect(events.at(-1)?.subagent?.usage?.toolUses).toBe(2);
      expect(trace(events)).toBeUndefined();
    }
    write(childDir, child);
    await cards.refresh();
    const info = events.at(-1)?.subagent;
    expect(info).toMatchObject({
      taskId: target.taskId,
      description: "Parent label",
      model: "child-model",
      effort: "medium",
      summary: "Checking child",
      usage: { totalTokens: 19, toolUses: 3, durationMs: 29 },
    });
    expect(trace(events)).toMatchObject([{ kind: "tool_use", content: "**grep** preview" }]);
    const restored = harness([target], owner);
    await restored.cards.recover(owner);
    expect(trace(restored.events)).toEqual(trace(events));
    expect(restored.events.at(-1)?.subagent?.usage).toEqual(info?.usage);
    write(childDir, { ...child, steps: [{ ...child.steps[0], context: "fresh", tokens: 0 }] });
    const fresh = harness([target], owner);
    await fresh.cards.recover(owner);
    expect(trace(fresh.events)).toMatchObject([{ kind: "thinking", content: "Native history" }]);
    expect(fresh.events.at(-1)?.subagent?.usage?.totalTokens).toBe(0);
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
