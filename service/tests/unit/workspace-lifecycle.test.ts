import { describe, it, expect } from "vitest";
import { appendLiveThinking, LIVE_THINKING_MAX_CHARS } from "../../../shared/stream-events";
import { summarizeMessages } from "../../src/workspace/summary";
import { LocalHost } from "../../src/session/host";
import { FakeHost, FakeSession } from "./fakes";
import {
  createWorkspace,
  workspaceCallbacks,
  workspaceRegistry,
} from "./helpers/workspace-fixture";
import { historyMessage, userMessage } from "./helpers/history";
import { Workspace, WorkspaceCallbacks } from "../../src/workspace/workspace";
import type { SessionConfig, StreamEvent } from "../../src/session/types";
import type { Message } from "../../src/workspace/types";

const summarizeMessage = (m: Message) => summarizeMessages([m])[0];

class LifecycleHost extends FakeHost {
  sessions = new Map<string, FakeSession>();
  createSession(id: string, config: SessionConfig) {
    const session = new FakeSession(config);
    session.abort = () => {
      session.isRunning = false;
    };
    this.sessions.set(id, session);
    return (this.lastSession = session);
  }
  replaceSession(id: string, config: SessionConfig) {
    this.sessions.get(id)?.removeAllListeners();
    void this.destroySession(id);
    return this.createSession(id, config);
  }
  destroySession(id: string) {
    this.sessions.get(id)?.abort();
    this.sessions.delete(id);
    return Promise.resolve();
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeWorkspace(cb?: Partial<WorkspaceCallbacks>) {
  const host = new LifecycleHost();
  const fixture = createWorkspace(host, cb);
  return { ...fixture, host, session: host.sessions.get(fixture.agent.id)! };
}

describe("Workspace teardown", () => {
  it.each(["dispose", "remove"])("does not dispatch queued work during %s", async (action) => {
    const { ws, host, agent, session } = makeWorkspace();
    await ws.sendMessage("running");
    await ws.sendMessage("queued");
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    const queued = ws.messages.find((m) => m.status === "queued")!;
    if (action === "dispose") await ws.dispose();
    else {
      expect(ws.removeAgent(agent.id)).toEqual([queued.id]);
      expect(ws.removeAgent(agent.id)).toBeNull();
      expect(ws.messages.some((m) => m.id === queued.id)).toBe(false);
      expect(reply.status).toBe("done");
      expect(ws.isIdle).toBe(true);
    }
    await tick();
    expect(session.sent).toEqual(["running"]);
    expect(host.sessions.size).toBe(0);
  });
});

it.each(["turn", "subagent"])(
  "folds out-of-order %s tool results into their exact calls",
  async (scope) => {
    const { ws, emit, session } = makeWorkspace();
    await ws.sendMessage("go");
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    const child = { taskId: "child", description: "read" };
    const nested = scope === "subagent";
    if (nested) emit({ kind: "subagent_start", content: "", subagent: child });
    const send = (event: StreamEvent) =>
      emit(
        nested
          ? { kind: "subagent_progress", content: "", subagent: { ...child, _innerEvent: event } }
          : event,
      );
    for (const id of ["first", "second"])
      send({ kind: "tool_use", content: "Read", toolUseId: id });
    if (!nested) {
      emit({ kind: "result", content: "" });
      session.isRunning = false;
    }
    for (const id of ["second", "first"])
      send({
        kind: "tool_result",
        content: id,
        toolUseId: id,
        isError: id === "first",
        isMarkdown: true,
        durationMs: 17,
      });
    const events = nested ? reply.events?.[0].subagent?.events : reply.events;
    expect(events).toMatchObject(
      ["first", "second"].map((id) => ({
        kind: "tool_use",
        toolUseId: id,
        toolResult: id,
        toolResultIsMarkdown: true,
        durationMs: 17,
      })),
    );
    expect(events?.map((e) => Boolean(e.toolResultIsError))).toEqual([true, false]);
    if (nested) expect(reply.events?.map((e) => e.kind)).toEqual(["subagent_start"]);
    else {
      expect(ws.messages.filter((m) => m.kind === "agent").map((m) => m.id)).toEqual([reply.id]);
    }
    session.isRunning = false;
    await ws.dispose();
  },
);

it("bounds in-flight liveThinking to the latest tail and clears it on block or turn end", async () => {
  const { ws, emit } = makeWorkspace();
  await ws.sendMessage("go");
  const reply = ws.messages.find((m) => m.kind === "agent")!;
  const head = "a".repeat(LIVE_THINKING_MAX_CHARS + 200);
  const tail = "\n[Antigravity tool: read_file]";
  emit({ kind: "thinking_delta", content: "", startedAt: 5000 });
  expect(summarizeMessage(reply)).toMatchObject({ liveThinking: "", liveThinkingSince: 5000 });
  emit({ kind: "thinking_delta", content: head, startedAt: 5000 });
  emit({ kind: "thinking_delta", content: tail, startedAt: 5000 });
  const snap = summarizeMessage(reply);
  expect(snap.liveThinkingSince).toBe(5000);
  expect(snap.liveThinking!.length).toBeLessThanOrEqual(LIVE_THINKING_MAX_CHARS);
  expect(snap.liveThinking!.startsWith("…")).toBe(true);
  expect(snap.liveThinking!.endsWith(tail)).toBe(true);
  expect(JSON.stringify(ws.getState())).not.toContain("Antigravity tool");
  // Closing thinking_delta clears the transient buffer immediately.
  emit({ kind: "thinking_delta", content: "", durationMs: 2500 });
  expect(summarizeMessage(reply).liveThinking).toBeUndefined();
  expect(summarizeMessage(reply).liveThinkingSince).toBeUndefined();
  // Starting a new thinking block and finishing the turn also clears liveThinking.
  emit({ kind: "thinking_delta", content: "second block", startedAt: 9000 });
  expect(summarizeMessage(reply).liveThinking).toBe("second block");
  emit({ kind: "result", content: "" });
  expect(summarizeMessage(reply).liveThinking).toBeUndefined();
  expect(summarizeMessage(reply).liveThinkingSince).toBeUndefined();
  await ws.dispose();
});

describe("appendLiveThinking", () => {
  it.each(["\n", "\r\n"])("keeps whole paragraphs and leaves room for later deltas (%j)", (eol) => {
    const head = `${"a".repeat(1000)}${eol}discard this too`;
    const body = `## Kept heading${eol}${eol}*${"b".repeat(LIVE_THINKING_MAX_CHARS - 100)}*`;
    const truncated = appendLiveThinking(head, `${eol}${eol}\r\n\n${body}`);
    expect(truncated).toBe(`…\n\n${body}`);

    const next = appendLiveThinking(truncated, `${eol}${eol}Next paragraph`);
    expect(next).toBe(`${truncated}${eol}${eol}Next paragraph`);
    expect(appendLiveThinking(next, ".")).toBe(`${next}.`);
  });

  it("falls back to a single newline when the next paragraph is outside the search window", () => {
    const body = `${"b".repeat(LIVE_THINKING_MAX_CHARS / 2)}\n\n${"c".repeat(LIVE_THINKING_MAX_CHARS / 2 - 100)}`;
    expect(appendLiveThinking("a".repeat(1024), `\n${body}`)).toBe(`…\n${body}`);
  });

  it("drops a leading low surrogate when falling back to a character cut", () => {
    const body = "b".repeat(LIVE_THINKING_MAX_CHARS - 2);
    expect(appendLiveThinking("discard me😀", body)).toBe(`…${body}`);
  });

  it("matches Workspace reconnect summaries after repeated paragraph truncation", async () => {
    const { ws, emit } = makeWorkspace();
    await ws.sendMessage("go");
    const reply = ws.messages.find((m) => m.kind === "agent")!;
    const body = `## Kept heading\n\n${"c".repeat(LIVE_THINKING_MAX_CHARS - 600)}`;
    const extension = "d".repeat(256);
    const last = "\n\nAnother paragraph.";
    const deltas = ["a".repeat(1024), "\n", `\n${"b".repeat(512)}\n\n${body}`, extension, last];
    let liveThinking = "";
    for (const content of deltas) {
      liveThinking = appendLiveThinking(liveThinking, content);
      emit({ kind: "thinking_delta", content, startedAt: 5000 });
      expect(summarizeMessage(reply).liveThinking).toBe(liveThinking);
    }
    expect(liveThinking).toBe(`…\n\n${body}${extension}${last}`);
    await ws.dispose();
  });
});

describe("Workspace model switching", () => {
  const models = [
    {
      id: "gpt-5.6-terra",
      label: "Terra",
      backend: "codex" as const,
      effortLevels: ["high", "low"],
    },
    { id: "demo/model", label: "Demo", backend: "pi" as const, effortLevels: ["low"] },
  ];

  it("does not let a model switch overtake the first prompt", async () => {
    const { ws, agent, session, host } = makeWorkspace({ modelOptions: () => models });
    const sending = ws.sendMessage("first prompt");
    const switching = ws.sendMessage("/model demo/model");
    await Promise.all([sending, switching]);
    expect(session.sent).toEqual(["first prompt"]);
    expect(host.sessions.get(agent.id)).toBe(session);
    expect(ws.messages.find((msg) => msg.kind === "agent" && msg.localCommand)?.content).toContain(
      "cannot move",
    );
  });

  it.each(["/model", "/fast on"])(
    "keeps backend switching available after restoring %s",
    async (prompt) => {
      const host = new LocalHost("local", "Local");
      const options = { ...workspaceCallbacks, modelOptions: () => models };
      try {
        const { ws } = createWorkspace(host, options);
        await ws.sendMessage(prompt);
        const state = ws.getState();
        await ws.dispose();
        const restored = Workspace.fromState(state, workspaceRegistry(host), options);
        expect(restored.getInfo().agents[0].canSwitchBackend).toBe(true);
        await restored.sendMessage("/model demo/model");
        expect(restored.getState().agents[0].session.config.backend).toBe("pi");
        expect(restored.getInfo(false).agents[0].context).toBeUndefined();
      } finally {
        await host.close();
      }
    },
  );

  it("does not infer local commands from unmarked historical reply text", () => {
    const { ws, host, agent } = makeWorkspace();
    const state = ws.getState();
    state.messages!.push(
      userMessage("user", "/fast on"),
      historyMessage("reply", "Fast mode for **A** turned **on**.", 2, {
        agentId: agent.id,
        turnId: "turn",
        events: [],
      }),
    );
    const restored = Workspace.fromState(state, workspaceRegistry(host), workspaceCallbacks);
    expect(restored.getInfo().agents[0].canSwitchBackend).toBe(false);
  });

  it.each(["busy", "native ID", "finished turn"])(
    "keeps an existing backend with %s",
    async (state) => {
      const { ws, host, agent, session, emit } = makeWorkspace({ modelOptions: () => models });
      if (state === "busy") session.isRunning = true;
      if (state === "native ID") session.sessionId = "existing";
      if (state === "finished turn") {
        await ws.sendMessage("go");
        emit({ kind: "text_delta", content: "done" });
        emit({ kind: "result", content: "" });
        session.isRunning = false;
        ws.clearContext(agent.id);
      }
      expect(ws.getInfo().agents[0].canSwitchBackend).toBe(false);
      await ws.sendMessage("/model demo/model");
      expect(host.sessions.get(agent.id)).toBe(session);
    },
  );
});

it("keeps queue rows only for agents restored after restart", () => {
  const { ws: original, agent } = makeWorkspace();
  const queued = (id: string, queuedFor: string) =>
    historyMessage(id, id, 4, { kind: "user", agentId: null, status: "queued", queuedFor });
  const ws = Workspace.fromState(
    {
      ...original.getState(),
      messages: [userMessage("u", "go", 2), queued("q1", agent.id), queued("q2", "agent-gone")],
    },
    workspaceRegistry(),
  );
  expect(ws.messages.map((m) => m.id)).toEqual(["u", "q1"]);
});
