import { describe, it, expect, onTestFinished } from "vitest";
import { appendLiveThinking, LIVE_THINKING_MAX_CHARS } from "../../../shared/stream-events";
import { LocalHost } from "../../src/session/host";
import { FakeHost, FakeSession } from "./fakes";
import {
  createWorkspace,
  workspaceCallbacks,
  workspaceRegistry,
} from "./helpers/workspace-fixture";
import { historyMessage, userMessage } from "./helpers/history";
import { Workspace, WorkspaceCallbacks } from "../../src/workspace/workspace";
import type { SessionConfig } from "../../src/session/types";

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
    const host = new LocalHost("local", "Local");
    onTestFinished(() => host.close());
    const { ws, agent, registry } = createWorkspace(host);
    const state = ws.getState();
    state.messages!.push(
      userMessage("user", "/fast on"),
      historyMessage("reply", "Fast mode for **A** turned **on**.", 2, {
        agentId: agent.id,
        turnId: "turn",
        events: [],
      }),
    );
    const restored = Workspace.fromState(state, registry, workspaceCallbacks);
    expect(restored.getInfo().agents[0].canSwitchBackend).toBe(false);
  });

  it("keeps an existing backend when a restored agent already has a native session ID", async () => {
    const host = new LocalHost("local", "Local");
    onTestFinished(() => host.close());
    const options = { ...workspaceCallbacks, modelOptions: () => models };
    const { ws, agent, registry } = createWorkspace(host, options);
    const state = ws.getState();
    state.agents[0].session.sessionId = "existing";
    const restored = Workspace.fromState(state, registry, options);
    const session = restored.agents.get(agent.id)!.session;
    expect(restored.getInfo().agents[0].canSwitchBackend).toBe(false);
    await restored.sendMessage("/model demo/model");
    expect(restored.agents.get(agent.id)!.session).toBe(session);
  });

  it.each(["busy", "finished turn"])("keeps an existing backend with %s", async (state) => {
    const { ws, host, agent, session, emit } = makeWorkspace({ modelOptions: () => models });
    if (state === "busy") session.isRunning = true;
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
  });
});

it("keeps queue rows only for agents restored after restart", () => {
  const host = new LocalHost("local", "Local");
  onTestFinished(() => host.close());
  const { ws: original, agent, registry } = createWorkspace(host);
  const queued = (id: string, queuedFor: string) =>
    historyMessage(id, id, 4, { kind: "user", agentId: null, status: "queued", queuedFor });
  const ws = Workspace.fromState(
    {
      ...original.getState(),
      messages: [userMessage("u", "go", 2), queued("q1", agent.id), queued("q2", "agent-gone")],
    },
    registry,
  );
  expect(ws.messages.map((m) => m.id)).toEqual(["u", "q1"]);
});
