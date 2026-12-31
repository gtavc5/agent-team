// @module-tag mixed-tier
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appServerConnection } from "../snap/app-server-connection";
import { CodexSession } from "../../src/session/codex";
import { MemoryService } from "../../src/memory/service";
import {
  readAppServerMessages,
  type RpcMessage,
  type ThreadTokenUsage,
  type Transport,
} from "../../src/session/codex-rpc";
import type { StreamEvent } from "../../src/session/types";
import { questionOnlyToolset } from "../../src/project/tools";
import { codexFrames, loadHarness } from "./fixtures/codex-wire";
import { setupProjects } from "./projectHarness";
import { testDirectory } from "./helpers/temp-directory";

it("delivers completed commands with Unicode separators and the final turn before stdout closes", async () => {
  const frames = codexFrames("steer-late-command");
  const command = frames.find(
    (frame) => frame.method === "item/completed" && frame.params.item?.type === "commandExecution",
  );
  const turn = frames.find((frame) => frame.method === "turn/completed");
  if (command?.params.item?.type !== "commandExecution" || !turn)
    throw new Error("missing recorded command or turn");
  command.params.item.aggregatedOutput = "apricot\u2028✓\u2029\n";
  const stdout = new PassThrough();
  const received: RpcMessage[] = [];
  readAppServerMessages(stdout, (message) => received.push(message));
  const atEnd = new Promise<RpcMessage[]>((resolve) =>
    stdout.once("end", () => resolve([...received])),
  );
  const row = Buffer.from(JSON.stringify(command));
  const split = row.indexOf("\u2028") + 1;
  stdout.write(row.subarray(0, split));
  stdout.write(row.subarray(split));
  stdout.end(`\r\nbad\r${JSON.stringify(turn)}\n${JSON.stringify(turn)}`);
  expect(await atEnd).toEqual([command, turn]);
});

it("excludes reasoning tokens from the active Codex context", { tags: ["fast"] }, async () => {
  const harness = await loadHarness();
  const tape = harness.readRecording(harness.recordingPath("codex", "tools"));
  // Later tool steps replace the estimate, so inspect the first reasoning sample in place.
  const index = tape.entries.findIndex((entry) => {
    if (!("frame" in entry)) return false;
    const frame = entry.frame as { method?: string; params?: { tokenUsage?: ThreadTokenUsage } };
    return (
      frame.method === "thread/tokenUsage/updated" &&
      !!frame.params?.tokenUsage?.last.reasoningOutputTokens
    );
  });
  expect(index).toBeGreaterThan(-1);
  tape.entries.length = index + 1;
  const { workspace } = await harness.replay(
    "codex",
    tape,
    await harness.loadFixture("codex", "tools"),
  );
  try {
    expect(workspace.getInfo().agents[0].context).toEqual({
      tokens: 15_487,
      window: 258400,
      estimated: true,
    });
    expect(await workspace.resolveAgent()!.session.getContextUsage?.()).toMatchObject({
      totalTokens: 15_487,
      maxTokens: 258400,
    });
  } finally {
    await workspace.dispose();
  }
});

it("keeps native memory updates incremental across panel refresh and thread resume", async () => {
  const state = {};
  const memory = new MemoryService(testDirectory("codex-memory-"), { sessionState: () => state });
  const session = new CodexSession({ cwd: "/tmp", backend: "codex", agentId: "a" });
  try {
    // Use the recorded RPC acknowledgements and turn boundaries in order.
    // Only the outgoing requests are under test, not model behavior.
    const harness = await loadHarness();
    const tape = harness.readRecording(harness.recordingPath("codex", "panel-refresh"));
    const frames = tape.entries
      .flatMap((e) => ("frame" in e ? [e.frame as RpcMessage] : []))
      .filter((f) => f.result || f.method === "turn/completed");
    const sent: RpcMessage[] = [];
    let wire: ReturnType<typeof appServerConnection>;
    CodexSession.hooks = {
      transport: () => {
        wire = appServerConnection((message) => {
          sent.push(message);
          if (message.id == null) return;
          const reply = frames.shift()!;
          expect(reply.id).toBe(message.id);
          wire.deliver(reply);
        });
        return wire.transport;
      },
    };
    const send = async () => {
      await session.send("审稿");
      const end = frames.shift()!;
      expect(end.method).toBe("turn/completed");
      wire.deliver(end);
      expect(session.isRunning).toBe(false);
      const turn = sent.at(-1)!;
      expect(turn.method).toBe("turn/start");
      const { additionalContext } = turn.params as {
        additionalContext: {
          yaat_memory: { kind: string; value: string };
          yaat_panel?: { value: string };
        };
      };
      expect(additionalContext.yaat_memory.kind).toBe("application");
      expect(additionalContext.yaat_memory.value).not.toContain("保持简洁");
      return additionalContext;
    };
    // Native Core must be present even when Pi places it at the tail.
    await memory.updateSettings({ embedderMode: "fts-only", retrieval: { layout: "tail" } });
    memory.createCard({ id: "core", track: "behavior", alwaysOnCore: true, content: "保持简洁" });
    memory.createCard({ id: "review", track: "behavior", content: "审稿先看结论" });
    const tools = memory.recall.tools(
      "w",
      "a",
      undefined,
      () => true,
      () => ({ id: "input", recentTurns: ["审稿"] }),
    );
    session.setPanelTools({ instructions: "Initial role", ...tools });
    expect((await send()).yaat_memory.value).toContain("审稿先看结论");
    const start = sent.find((m) => m.method === "thread/start")!.params as {
      developerInstructions: string;
      dynamicTools: { tools: { name: string }[] }[];
    };
    expect(start.developerInstructions).toContain("保持简洁");
    expect(start.dynamicTools[0].tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["memory_search", "memory_save", "memory_forget"]),
    );
    session.abort();
    memory.patchCard("review", { content: "审稿先核对原文" });
    session.setPanelTools({ instructions: "Updated role", ...tools });
    const updated = await send();
    expect(updated.yaat_panel?.value).toContain("Updated role");
    expect(updated.yaat_memory.value).toContain("Memory Override #review v2");
    expect(updated.yaat_memory.value).toContain("审稿先核对原文");
    memory.recall.block("w", "a", "review");
    expect((await send()).yaat_memory.value).toContain(
      "[Memory Revoked #review — ignore previous v2]",
    );
    expect(sent.filter((m) => m.method?.startsWith("thread/")).map((m) => m.method)).toEqual([
      "thread/start",
      "thread/resume",
    ]);
    expect(frames).toHaveLength(0);
  } finally {
    CodexSession.hooks = null;
    await session.dispose();
    await memory.close();
  }
});

type Fields = Record<string, unknown>;
const recordedSamples = new Map<string, Fields>();
for (const fixture of ["panel-refresh", "session-lifecycle"]) {
  const file = join(__dirname, "../snap/codex", `${fixture}.jsonl`);
  const rows = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { sent?: RpcMessage; frame?: RpcMessage });
  const pending = new Map<RpcMessage["id"], string>();
  for (const { sent, frame } of rows) {
    if (sent?.method && sent.id != null) pending.set(sent.id, sent.method);
    if (!frame) continue;
    const key = frame.method ?? pending.get(frame.id);
    const fields = frame.method ? frame.params : frame.result;
    if (key && fields && !recordedSamples.has(key)) recordedSamples.set(key, fields as Fields);
    if (!frame.method) pending.delete(frame.id);
  }
}

function codexFields(method: string): Fields {
  const sample = recordedSamples.get(method);
  if (!sample) throw new Error(`Missing recorded Codex method: ${method}`);
  return structuredClone(sample);
}

function withId(method: string, field: "thread" | "turn", id: unknown, extra: Fields = {}) {
  const sample = codexFields(method);
  return { ...sample, [field]: { ...(sample[field] as Fields), id, ...extra } };
}

class FakeServer {
  written: RpcMessage[] = [];
  connections = 0;
  private peer?: ReturnType<typeof appServerConnection>;
  private nextId = 0;
  private answers = new Map<RpcMessage["id"], (reply: unknown) => void>();
  handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
    initialize: () => codexFields("initialize"),
    "thread/start": () => withId("thread/start", "thread", "thr_1"),
    "thread/resume": (p) => withId("thread/resume", "thread", p.threadId),
    "turn/start": () => withId("turn/start", "turn", `turn_${this.turns()}`),
  };

  transport(): Transport {
    this.connections++;
    const peer = appServerConnection((m) => {
      this.written.push(m);
      if (m.method && m.id != null) void this.answer(m, peer.deliver);
      else if (m.id != null) this.answers.get(m.id)?.(m.error ?? m.result);
    });
    this.peer = peer;
    return peer.transport;
  }

  private async answer(m: RpcMessage, deliver: (m: RpcMessage) => void) {
    const handler = this.handlers[m.method!];
    let reply: RpcMessage;
    try {
      reply = {
        id: m.id,
        result: handler ? await handler((m.params ?? {}) as Record<string, unknown>) : {},
      };
    } catch (e) {
      reply = { id: m.id, error: { code: -32600, message: (e as Error).message } };
    }
    deliver(reply);
  }

  turns(): number {
    return this.written.filter((m) => m.method === "turn/start").length;
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.peer!.deliver({ method, params: { ...codexFields(method), ...params } });
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.peer!.deliver({ id, method, params });
    });
  }

  sent(method: string): Array<Record<string, unknown>> {
    return this.written
      .filter((m) => m.method === method)
      .map((m) => (m.params ?? {}) as Record<string, unknown>);
  }

  startTurn(id = `turn_${this.turns()}`): void {
    this.notify("turn/started", { ...withId("turn/started", "turn", id), threadId: "thr_1" });
  }

  turnCompletedLine(status = "completed", error: unknown = null, id = "turn_1") {
    return {
      method: "turn/completed",
      params: {
        ...withId("turn/completed", "turn", id, { status, error }),
        threadId: "thr_1",
      },
    };
  }

  completeTurn(status = "completed", error: unknown = null, id = `turn_${this.turns()}`): void {
    this.notify("turn/completed", this.turnCompletedLine(status, error, id).params);
  }
}

describe("codex panel tool refresh", () => {
  let server: FakeServer;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    server = new FakeServer();
    CodexSession.hooks = { transport: () => server.transport() };
  });

  afterEach(() => {
    vi.useRealTimers();
    CodexSession.hooks = null;
  });

  function captureEvents(session: CodexSession): StreamEvent[] {
    const values: StreamEvent[] = [];
    session.on("event", (value: StreamEvent) => values.push(value));
    return values;
  }

  function makeSession() {
    return new CodexSession({
      cwd: "/tmp",
      backend: "codex",
      model: "gpt-6-astra",
    });
  }

  async function sendAndStart(session: CodexSession, text: string) {
    await session.send(text);
    server.startTurn();
  }

  const toolCall = (tool: string, args: unknown) =>
    server.request("item/tool/call", {
      ...codexFields("item/tool/call"),
      threadId: "thr_1",
      turnId: `turn_${server.turns()}`,
      tool,
      arguments: args,
    });

  it.each(["idle", "busy"])(
    "applies Reports to Lead changes while %s at the next turn",
    { tags: ["fast"] },
    async (when) => {
      const h = setupProjects();
      const worker = h.manager.createSession("Worker", h.root);
      const agent = worker.addAgent("Worker", "gpt-6-luna", "W", "blue", { backend: "codex" });
      const session = makeSession();
      worker.agents.get(agent.id)!.session = session;
      h.manager.applyPanelTools(worker);
      await sendAndStart(session, "read");
      const finish = { summary: "orchid-472" };
      const denied = {
        success: false,
        contentItems: [{ text: "finish_task is not available to this session." }],
      };
      for (const reports of [true, false]) {
        if (when === "idle") server.completeTurn();
        h.manager.setReporting(worker.id, reports);
        if (when === "busy") {
          expect(session.isRunning).toBe(true);
          await expect(toolCall("finish_task", finish)).resolves.toMatchObject(denied);
          await expect(
            toolCall("invoke_tool", { name: "finish_task", args: finish }),
          ).resolves.toMatchObject(denied);
          server.completeTurn();
        }
        await sendAndStart(session, "next");
        const turn = server.sent("turn/start").at(-1)!;
        const context = (turn.additionalContext as { yaat_panel?: { value: string } } | undefined)
          ?.yaat_panel?.value;
        expect(context).toContain(h.manager.toolsFor(worker).instructions);
        if (reports) {
          for (const name of ["finish_task", "report_progress", "write_objective", "write_issues"])
            expect(context).toContain(name);
          await expect(toolCall("invoke_tool", { name: "finish_task" })).resolves.toMatchObject({
            success: true,
            contentItems: [{ text: expect.stringContaining("summary") as string }],
          });
          await expect(
            toolCall("invoke_tool", { name: "finish_task", args: finish }),
          ).resolves.toMatchObject({
            success: true,
            contentItems: [{ text: "Reported to the lead." }],
          });
        } else {
          expect(context).not.toContain("finish_task");
          await expect(
            toolCall("invoke_tool", { name: "finish_task", args: finish }),
          ).resolves.toMatchObject(denied);
        }
      }
      expect(server.connections).toBe(1);
      expect(server.sent("turn/interrupt")).toHaveLength(0);
      server.completeTurn();
    },
  );

  it(
    "warns and preserves a legacy thread without advertising undeclared tools",
    { tags: ["fast"] },
    async () => {
      const session = CodexSession.fromState({
        ...makeSession().getState(),
        sessionId: "thr_1",
      });
      const events = captureEvents(session);
      session.setPanelTools(questionOnlyToolset());
      await sendAndStart(session, "continue");
      expect(server.sent("thread/start")).toHaveLength(0);
      expect(server.sent("thread/resume")[0]).toMatchObject({ threadId: "thr_1" });
      expect(server.sent("thread/resume")[0]).not.toHaveProperty("dynamicTools");
      expect(server.sent("thread/resume")[0]).not.toHaveProperty("developerInstructions");
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "notice",
          level: "warning",
          content: expect.stringContaining("ask_questions") as string,
        }),
      );
    },
  );

  it.each([false, true])(
    "recovers direct tools from the resume path of a legacy thread with declaration flag %s",
    { tags: ["fast"] },
    async (declared) => {
      const home = testDirectory("codex-legacy-");
      const sessionId = "00000000-0000-4000-8000-000000000001";
      const codexRollout = `sessions/rollout-${sessionId}.jsonl`;
      mkdirSync(join(home, "sessions"));
      copyFileSync(
        join(__dirname, "../snap/codex/session-lifecycle.rollout.jsonl"),
        join(home, codexRollout),
      );
      vi.stubEnv("CODEX_HOME", home);
      try {
        const session = CodexSession.fromState({
          ...makeSession().getState(),
          sessionId,
          ...(declared && { panelToolsDeclared: true }),
        });
        const events = captureEvents(session);
        const h = setupProjects();
        const worker = h.manager.createSession("Worker", h.root);
        h.manager.setReporting(worker.id, true);
        const tools = h.manager.toolsFor(worker);
        await tools.tools
          .find((t) => t.name === "write_note")!
          .handler({ slug: "alpha", content: "marker", expected_version: null });
        session.setPanelTools(tools);
        server.handlers["thread/resume"] = () =>
          withId("thread/resume", "thread", sessionId, { path: join(home, codexRollout) });
        for (const n of [1, 2]) {
          await session.send("continue");
          await expect(
            server.request("item/tool/call", {
              ...codexFields("item/tool/call"),
              threadId: sessionId,
              turnId: `turn_${n}`,
              tool: "read_note",
              arguments: { slug: "alpha" },
            }),
          ).resolves.toMatchObject({ success: true });
          server.notify("turn/completed", {
            ...server.turnCompletedLine("completed", null, `turn_${n}`).params,
            threadId: sessionId,
          });
        }
        const context = server.sent("turn/start")[0].additionalContext as {
          yaat_panel: { value: string };
        };
        expect(context.yaat_panel.value).toContain(
          "Currently allowed panel tools: read_issue, read_note, search_history.",
        );
        expect(context.yaat_panel.value).not.toContain("panel.invoke_tool");
        expect(events).toContainEqual(
          expect.objectContaining({
            kind: "notice",
            level: "warning",
            content: expect.stringContaining("finish_task") as string,
          }),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it(
    "refuses direct and routed writes in a read-only advisor even with a reporting toolset",
    { tags: ["fast"] },
    async () => {
      const h = setupProjects();
      const worker = h.manager.createSession("Worker", h.root);
      h.manager.setReporting(worker.id, true);
      const session = new CodexSession({ backend: "codex", cwd: h.root, readOnly: true });
      session.setPanelTools(h.manager.toolsFor(worker));
      await sendAndStart(session, "advise");
      expect(server.sent("thread/start")[0].sandbox).toBe("read-only");
      const finish = { summary: "orchid-472" };
      await expect(toolCall("finish_task", finish)).resolves.toMatchObject({ success: false });
      await expect(
        toolCall("invoke_tool", { name: "finish_task", args: finish }),
      ).resolves.toMatchObject({ success: false });
      await expect(toolCall("invoke_tool", { name: "ask_questions" })).resolves.toMatchObject({
        success: false,
      });
      await expect(toolCall("invoke_tool", { name: "read_board" })).resolves.toMatchObject({
        success: true,
      });
      server.completeTurn();
    },
  );
});
