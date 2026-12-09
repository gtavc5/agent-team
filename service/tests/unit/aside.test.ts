import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import * as path from "node:path";
import { createToolSearchExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  READ_ONLY_ADVISOR_INSTRUCTIONS,
  READ_ONLY_PI_TOOLS,
  type AsideInfo,
} from "../../../shared/aside";
import { Server } from "../../src/server/server";
import * as codex from "../../src/session/codex";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import type { HostSessionHandle } from "../../src/session/handle";
import { LocalHost } from "../../src/session/host";
import { PanelSocket } from "../../src/session/panel-socket";
import { PiSession } from "../../src/session/pi";
import piExtension from "../../src/session/pi-extension";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { yaatLayout } from "../../src/storage/layout";
import type {
  PromptEnvelope,
  SendHooks,
  SendReceipt,
  SessionConfig,
} from "../../src/session/types";
import {
  buildAsidePrompt,
  computeSeenMessageIds,
  formatAsideTranscriptForHandoff,
} from "../../src/workspace/aside-context";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { AgentInfo, Message } from "../../src/workspace/types";
import { Workspace } from "../../src/workspace/workspace";
import { FakeHost, FakeSession } from "./fakes";
import { connectClient, savedAgent, serverDirectories } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

afterEach(() => {
  CodexSession.hooks = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

class MockCodexTransport implements Transport {
  readonly sent: RpcMessage[] = [];
  private listeners: Array<(m: RpcMessage) => void> = [];
  private closers: Array<(reason: string) => void> = [];
  closed = false;

  onMessage(cb: (msg: RpcMessage) => void): void {
    this.listeners.push(cb);
  }

  onClose(cb: (reason: string) => void): void {
    this.closers.push(cb);
  }

  write(msg: RpcMessage): void {
    this.sent.push(msg);
    if (!("id" in msg) || !("method" in msg)) return;
    const id = msg.id;
    let result: unknown = {};
    if (msg.method === "thread/start") {
      result = { thread: { id: "thr-ro-1" }, model: "gpt-5.4", modelProvider: "openai" };
    } else if (msg.method === "turn/start") {
      result = { turn: { id: "turn-1" } };
    }
    queueMicrotask(() => {
      for (const cb of this.listeners) cb({ id, result });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of this.closers) cb("closed");
  }
}

describe("read-only session enforcement", () => {
  it("configures Codex threads with read-only sandbox, advisor instructions, and no dynamicTools", async () => {
    const dir = testDirectory("yaat-aside-codex-");
    const transport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => transport };

    const session = new CodexSession({
      cwd: dir,
      backend: "codex",
      model: "openai-codex/gpt-5.4",
      readOnly: true,
    });
    session.setPanelTools({
      instructions: "Panel notes",
      tools: [
        {
          tier: "core",
          access: "write",
          name: "ask_questions",
          description: "ask",
          shape: {},
          handler: () => Promise.resolve("ok"),
        },
      ],
    });

    const receipt = await session.send("Review this diff");
    expect(receipt).toBeUndefined();

    const startCall = transport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/start",
    );
    expect(startCall).toBeDefined();
    const params = startCall!.params as Record<string, unknown>;
    expect(params.sandbox).toBe("read-only");
    expect(params.dynamicTools).toBeUndefined();
    expect(String(params.developerInstructions)).toContain(READ_ONLY_ADVISOR_INSTRUCTIONS);

    await session.dispose();
  });

  it("launches Pi read-only sessions with --tools allowlist, YAAT_READ_ONLY=1, and zero panel tools", async () => {
    const dir = testDirectory("yaat-aside-pi-");
    let capturedOptions: { args: string[]; env: NodeJS.ProcessEnv } | undefined;

    let expectedSessionId = "pi-ro-1";
    class MockPiRpc extends EventEmitter {
      call(command: string) {
        if (command === "get_state") {
          return Promise.resolve({
            sessionId: expectedSessionId,
            sessionFile: `${dir}/pi-ro-1.jsonl`,
            thinkingLevel: "low",
            model: { provider: "openai", id: "gpt-5.4" },
          });
        }
        if (command === "get_available_models") return Promise.resolve({ models: [] });
        if (command === "get_commands") return Promise.resolve({ commands: [] });
        if (command === "get_available_thinking_levels")
          return Promise.resolve({ levels: ["low"] });
        return Promise.resolve({});
      }
      shutdown() {
        return Promise.resolve();
      }
      sendExtensionUIResponse() {
        return Promise.resolve();
      }
    }

    const session = new PiSession(
      {
        cwd: dir,
        dataDir: dir,
        backend: "pi",
        model: "openai/gpt-5.4",
        readOnly: true,
        piArgs: ["--tools", "read", "--no-tools", "--tools=bash", "--custom-flag"],
        piBridgeExtensionPath: __filename,
      },
      {
        rpcFactory: (opts) => {
          const env = opts.env ?? {};
          const args = opts.args ?? [];
          const idIdx = args.indexOf("--session-id");
          if (idIdx >= 0 && args[idIdx + 1]) expectedSessionId = args[idIdx + 1];
          capturedOptions = { args, env };
          const rpc = new MockPiRpc() as unknown as PiRpcClient;
          const key = env.YAAT_PANEL_KEY ?? "";
          const token = env.YAAT_PANEL_TOKEN ?? "";
          const port = Number(env.YAAT_PANEL_PORT);
          const client = PanelSocket.connect(port, key, token);
          client.read((frame) => {
            if ((frame as { kind?: string }).kind === "toolset") {
              expect((frame as { tools: unknown[] }).tools).toEqual([]);
              expect((frame as { instructions: string }).instructions).toBe(
                READ_ONLY_ADVISOR_INSTRUCTIONS,
              );
              client.send({
                kind: "ready",
                report: {
                  ownerToolNames: [],
                  quotaProviders: [],
                  requiredExtensionsRegistered: false,
                  subagentsSessionId: null,
                },
              });
              setImmediate(() => client.close());
            }
          });
          return rpc;
        },
      },
    );

    session.setPanelTools({
      instructions: "Should not leak",
      tools: [
        {
          tier: "core",
          access: "write",
          name: "finish_task",
          description: "finish",
          shape: {},
          handler: () => Promise.resolve("ok"),
        },
      ],
    });

    await session.ensureStarted();
    expect(capturedOptions).toBeDefined();
    expect(capturedOptions!.args.filter((a) => a === "--tools")).toHaveLength(1);
    expect(capturedOptions!.args).not.toContain("--no-tools");
    expect(capturedOptions!.args).not.toContain("--tools=bash");
    expect(capturedOptions!.args).toContain("--custom-flag");
    const toolsFlagIdx = capturedOptions!.args.indexOf("--tools");
    expect(toolsFlagIdx).toBeGreaterThan(-1);
    expect(capturedOptions!.args[toolsFlagIdx + 1]).toBe(READ_ONLY_PI_TOOLS.join(","));
    expect(capturedOptions!.env.YAAT_READ_ONLY).toBe("1");
    expect(capturedOptions!.env.YAAT_PI_SUBAGENTS_ROOT).toBeUndefined();

    await session.dispose();
  });

  it("blocks non-read-only tools and filters active tools in pi-extension when YAAT_READ_ONLY=1", async () => {
    const server = createServer((socket) => {
      socket.on("data", () => {});
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    onTestFinished(async () => {
      await once(server.close(), "close");
    });

    vi.stubEnv("YAAT_READ_ONLY", "1");
    vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
    vi.stubEnv("YAAT_PANEL_PORT", String((server.address() as AddressInfo).port));
    vi.stubEnv("YAAT_PANEL_KEY", "ro-key");
    vi.stubEnv("YAAT_PANEL_TOKEN", "ro-token");

    const hooks = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
    let active = ["read", "bash", "edit", "write", "grep", "tool_search", "finish_task"];
    const registered = new Map<string, { name: string }>();
    const pi = {
      registerCommand: () => {},
      events: { on: () => () => {} },
      on: (name: string, fn: (e: unknown, ctx: unknown) => unknown) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
      },
      getAllTools: () => [...registered.values()],
      getActiveTools: () => active,
      setActiveTools: (names: string[]) => {
        active = names;
      },
      registerTool: (t: { name: string }) => {
        registered.set(t.name, t);
      },
    } as unknown as ExtensionAPI;

    await createToolSearchExtension()(pi);
    piExtension(pi);

    const ctx = {
      sessionManager: { getSessionId: () => "s1", getHeader: () => ({}) },
      modelRegistry: {},
      model: {
        api: "openai-responses",
        compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true },
      },
    };
    for (const fn of hooks.get("session_start") ?? []) fn({}, ctx);

    const options = {
      selectedTools: ["read", "bash", "edit", "grep", "find", "ls", "tool_search", "finish_task"],
      sections: {} as Record<string, string>,
    };
    for (const fn of hooks.get("before_agent_start") ?? []) {
      await fn(
        {
          type: "before_agent_start",
          messageType: "user",
          prompt: "hi",
          systemPromptOptions: options,
        },
        ctx,
      );
    }
    expect(options.selectedTools).toEqual(["read", "grep", "find", "ls"]);

    const toolCallHandlers = hooks.get("tool_call") ?? [];
    const results = toolCallHandlers.map((fn) =>
      fn(
        { type: "tool_call", toolCallId: "tc1", toolName: "bash", input: { command: "rm -rf /" } },
        ctx,
      ),
    );
    expect(results).toContainEqual({
      block: true,
      reason: "Read-only aside session: only read, grep, find, ls tools are allowed.",
    });

    const readResults = toolCallHandlers.map((fn) =>
      fn(
        { type: "tool_call", toolCallId: "tc2", toolName: "read", input: { path: "README.md" } },
        ctx,
      ),
    );
    expect(readResults.every((r) => !(r as { block?: boolean } | undefined)?.block)).toBe(true);

    for (const fn of hooks.get("session_shutdown") ?? []) fn({}, ctx);
  });
});

describe("aside-context pure helpers", () => {
  const agents = new Map<string, AgentInfo>([
    [
      "a1",
      { id: "a1", name: "Perseus", model: "m1", avatar: "p.jpg", color: "#ccc", isDefault: true },
    ],
    [
      "a2",
      { id: "a2", name: "Laffey", model: "m2", avatar: "l.jpg", color: "#d8a", isDefault: false },
    ],
    [
      "a3",
      {
        id: "a3",
        name: "Shorekeeper",
        model: "m3",
        avatar: "s.jpg",
        color: "#7df",
        isDefault: false,
      },
    ],
  ]);

  const aside = {
    parentWorkspaceId: "ws-parent",
    anchorMessageId: "m-anchor",
    anchor: {
      messageId: "m-anchor",
      author: "Allen",
      content: "We should cache tokens in localStorage.",
      replyToContent: "How should we store tokens?",
    },
    advisors: {},
  };

  it("derives seen message IDs only from accepted inputs and excludes error/rejected inputs", () => {
    const messages: Message[] = [
      {
        id: "u1",
        kind: "user",
        agentId: null,
        queuedFor: "a1",
        content: "Turn 1",
        timestamp: 1,
        status: "done",
        aside: { fanout: "f1", index: 0, included: ["ext-1"] },
      },
      {
        id: "r1",
        kind: "agent",
        agentId: "a1",
        replyTo: "u1",
        content: "Reply 1",
        timestamp: 2,
        status: "done",
      },
      {
        id: "u-err",
        kind: "user",
        agentId: null,
        queuedFor: "a1",
        content: "Failed turn",
        timestamp: 3,
        status: "error",
        aside: { fanout: "f2", index: 0, included: ["ext-should-not-count"] },
      },
      {
        id: "u-unknown",
        kind: "user",
        agentId: null,
        queuedFor: "a1",
        content: "Unknown turn",
        timestamp: 4,
        status: "outcome_unknown",
        aside: { fanout: "f3", index: 0, included: ["ext-also-not-seen"] },
      },
    ];

    const seen = computeSeenMessageIds(messages, "a1");
    expect(seen).toEqual(new Set(["u1", "ext-1", "r1"]));
  });

  it("builds first-prompt context with carry-forward, anchor, collapsed fanout turns, and streaming notice, then delta catch-up on follow-up", () => {
    const messages: Message[] = [
      {
        id: "div-1",
        kind: "system",
        agentId: null,
        content: "Perseus · Laffey · blind parallel",
        timestamp: 1,
        status: "done",
        asideDivider: {
          kind: "parallel",
          advisorNames: ["Perseus", "Laffey"],
          advisorIds: ["a1", "a2"],
        },
      },
      {
        id: "u1-p",
        kind: "user",
        agentId: null,
        queuedFor: "a1",
        content: "Check security",
        timestamp: 2,
        status: "done",
        aside: { fanout: "f1", index: 0, included: [] },
      },
      {
        id: "u1-l",
        kind: "user",
        agentId: null,
        queuedFor: "a2",
        content: "Check security",
        timestamp: 3,
        status: "done",
        aside: { fanout: "f1", index: 1, included: [] },
      },
      {
        id: "r1-p",
        kind: "agent",
        agentId: "a1",
        replyTo: "u1-p",
        content: "XSS risk with localStorage.",
        timestamp: 4,
        status: "done",
      },
      {
        id: "r1-l",
        kind: "agent",
        agentId: "a2",
        replyTo: "u1-l",
        content: "Still checking CSRF...",
        timestamp: 5,
        status: "streaming",
      },
    ];

    const first = buildAsidePrompt({
      aside,
      messages,
      agents,
      targetAgentId: "a3",
      userText: "Synthesize this",
      carryForwardReply: { content: "Earlier I recommended HttpOnly cookies.", timestamp: 0 },
    });

    expect(first.included).toEqual(["u1-p", "r1-p"]);
    expect(first.prompt).toContain("[Prior aside conclusion (your own previous reply)]:");
    expect(first.prompt).toContain("Earlier I recommended HttpOnly cookies.");
    expect(first.prompt).toContain("[Anchored message context]:");
    expect(first.prompt).toContain("User prompt:\nHow should we store tokens?");
    expect(first.prompt).toContain("Allen:\nWe should cache tokens in localStorage.");
    expect(first.prompt).toContain("You:\nCheck security");
    expect(first.prompt).toContain("Perseus:\nXSS risk with localStorage.");
    expect(first.prompt).toContain("(Laffey still replying — omitted)");
    expect(first.prompt).not.toContain("Still checking CSRF...");
    expect(first.prompt.endsWith("Synthesize this")).toBe(true);

    messages[4] = { ...messages[4], status: "done", content: "Also need SameSite=Strict." };
    const followup = buildAsidePrompt({
      aside,
      messages,
      agents,
      targetAgentId: "a1",
      userText: "What do you think of Laffey's point?",
    });

    expect(followup.included).toEqual(["r1-l"]);
    expect(followup.prompt).not.toContain("[Anchored message context]:");
    expect(followup.prompt).not.toContain("You:\nCheck security");
    expect(followup.prompt).toContain("[New aside turns since your last reply]:");
    expect(followup.prompt).toContain("Laffey:\nAlso need SameSite=Strict.");
    expect(followup.prompt).toContain("What do you think of Laffey's point?");
  });

  it("formats handoff transcript in deterministic fanout index order", () => {
    const messages: Message[] = [
      {
        id: "u1-p",
        kind: "user",
        agentId: null,
        queuedFor: "a1",
        content: "Review",
        timestamp: 2,
        status: "done",
        aside: { fanout: "f1", index: 0, included: [] },
      },
      {
        id: "u1-l",
        kind: "user",
        agentId: null,
        queuedFor: "a2",
        content: "Review",
        timestamp: 3,
        status: "done",
        aside: { fanout: "f1", index: 1, included: [] },
      },
      {
        id: "r1-l",
        kind: "agent",
        agentId: "a2",
        replyTo: "u1-l",
        content: "Laffey point",
        timestamp: 4,
        status: "done",
      },
      {
        id: "r1-p",
        kind: "agent",
        agentId: "a1",
        replyTo: "u1-p",
        content: "Perseus point",
        timestamp: 5,
        status: "done",
      },
    ];

    const handoff = formatAsideTranscriptForHandoff(aside, messages, agents);
    const pIdx = handoff.indexOf("Perseus:\nPerseus point");
    const lIdx = handoff.indexOf("Laffey:\nLaffey point");
    expect(pIdx).toBeGreaterThan(-1);
    expect(lIdx).toBeGreaterThan(pIdx);
  });
});

describe("Workspace handoff and bundle quote", () => {
  it("keeps handoff if send is rejected before write claim and clears it only after persistWriteClaim", async () => {
    const dir = testDirectory("yaat-aside-handoff-");
    const host = new FakeHost();
    const updated: AgentInfo[] = [];
    const ws = new Workspace("ws-1", "Main", "proj", host.id, dir, workspaceRegistry(host), {
      ...workspaceCallbacks,
      onAgentUpdated: (_wsId, agent) => updated.push(agent),
    });

    const agent = ws.addAgent(
      "Perseus",
      "gpt-5.4",
      "p.jpg",
      "#ccc",
      { backend: "codex" },
      undefined,
      {
        announceText: "Perseus joined · from aside",
        handoff: { asideId: "ws-aside-1", text: "Aside summary", turnCount: 2 },
      },
    );
    const entry = ws.agents.get(agent.id)!;
    const session = entry.session;

    session.send = (): Promise<SendReceipt> =>
      Promise.resolve({ disposition: "rejected", error: "transient" });
    await ws.sendMessage("First attempt", agent.id);
    expect(entry.info.handoff).toEqual({
      asideId: "ws-aside-1",
      text: "Aside summary",
      turnCount: 2,
    });

    let sentPrompt = "";
    session.send = (input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt> => {
      sentPrompt = typeof input === "string" ? input : input.text;
      hooks?.onBeforeWrite?.({
        inputId: typeof input === "string" ? "i1" : input.inputId,
        generation: 1,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      return Promise.resolve({ disposition: "started" });
    };

    await ws.sendMessage("Please apply the fix", agent.id);
    expect(sentPrompt).toContain("[Handoff from Aside (2 turns)]:\nAside summary");
    expect(sentPrompt).toContain("Please apply the fix");
    expect(entry.info.handoff).toBeUndefined();
    expect(updated.some((a) => a.id === agent.id && a.handoff === undefined)).toBe(true);

    const userRows = ws.messages.filter((m) => m.kind === "user");
    expect(userRows.at(-1)?.content).toBe("Please apply the fix");
  });

  it("sends handoff seed once when a 2nd message queues before 1st write-claim and never double-prepends on retry", async () => {
    const dir = testDirectory("yaat-aside-handoff-queue-");
    const host = new FakeHost();
    const ws = new Workspace(
      "ws-1",
      "Main",
      "proj",
      host.id,
      dir,
      workspaceRegistry(host),
      workspaceCallbacks,
    );
    const agent = ws.addAgent(
      "Perseus",
      "gpt-5.4",
      "p.jpg",
      "#ccc",
      { backend: "codex" },
      undefined,
      {
        announceText: "Perseus joined · from aside",
        handoff: { asideId: "ws-aside-1", text: "Aside summary", turnCount: 2 },
      },
    );
    const entry = ws.agents.get(agent.id)!;
    const session = entry.session as unknown as FakeSession;
    session.on("event", (e: { kind: string }) => {
      if (e.kind === "result") session.isRunning = false;
    });

    let releaseFirst!: () => void;
    const sentInputs: string[] = [];
    let attemptNum = 0;
    (session as unknown as HostSessionHandle).send = async (
      input: string | PromptEnvelope,
      hooks?: SendHooks,
    ): Promise<SendReceipt> => {
      attemptNum += 1;
      const text = typeof input === "string" ? input : input.text;
      const inputId = typeof input === "string" ? `i-${attemptNum}` : input.inputId;
      if (attemptNum === 1) {
        // Retryable rejection before write-claim must not mutate queuedEnvelope or double-prepend later.
        return { disposition: "rejected", retryable: true, error: "busy" };
      }
      if (attemptNum === 2) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      sentInputs.push(text);
      session.isRunning = true;
      hooks?.onBeforeWrite?.({
        inputId,
        generation: 1,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      session.emit("user_message_accepted", { inputId });
      return { disposition: "started" };
    };

    // Start message 1 (gets retryable rejection, retries via dequeueNext and pauses before onBeforeWrite).
    const firstSend = ws.sendMessage("First message", agent.id);
    await vi.waitFor(() => {
      expect(releaseFirst).toBeTypeOf("function");
    });

    // Queue message 2 while message 1 has not yet crossed write-claim.
    await ws.sendMessage("Second message", agent.id);
    expect(entry.info.handoff).toBeDefined();

    // Release message 1, settle its turn, and wait for message 2 to dispatch.
    releaseFirst();
    await firstSend;
    session.emit("event", { kind: "result", content: "" });
    await vi.waitFor(() => {
      expect(sentInputs).toHaveLength(2);
    });

    expect(sentInputs[0]).toContain("[Handoff from Aside (2 turns)]:\nAside summary");
    expect(sentInputs[0].match(/\[Handoff from Aside/g)).toHaveLength(1);
    expect(sentInputs[0]).toContain("First message");
    expect(sentInputs[1]).not.toContain("[Handoff from Aside");
    expect(sentInputs[1]).toBe("Second message");
    expect(entry.info.handoff).toBeUndefined();
  });

  it("keeps handoff seed for 2nd message when 1st message is rejected before write-claim", async () => {
    const dir = testDirectory("yaat-aside-handoff-reject-");
    const host = new FakeHost();
    const ws = new Workspace(
      "ws-1",
      "Main",
      "proj",
      host.id,
      dir,
      workspaceRegistry(host),
      workspaceCallbacks,
    );
    const agent = ws.addAgent(
      "Perseus",
      "gpt-5.4",
      "p.jpg",
      "#ccc",
      { backend: "codex" },
      undefined,
      {
        announceText: "Perseus joined · from aside",
        handoff: { asideId: "ws-aside-1", text: "Aside summary", turnCount: 3 },
      },
    );
    const entry = ws.agents.get(agent.id)!;
    const session = entry.session as unknown as FakeSession;

    let rejectFirst!: () => void;
    const sentInputs: string[] = [];
    let callNum = 0;
    (session as unknown as HostSessionHandle).send = async (
      input: string | PromptEnvelope,
      hooks?: SendHooks,
    ): Promise<SendReceipt> => {
      callNum += 1;
      const text = typeof input === "string" ? input : input.text;
      const inputId = typeof input === "string" ? `i-${callNum}` : input.inputId;
      if (callNum === 1) {
        await new Promise<void>((resolve) => {
          rejectFirst = resolve;
        });
        return { disposition: "rejected", error: "denied before write" };
      }
      sentInputs.push(text);
      session.isRunning = true;
      hooks?.onBeforeWrite?.({
        inputId,
        generation: 1,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      session.emit("user_message_accepted", { inputId });
      return { disposition: "started" };
    };

    const firstSend = ws.sendMessage("First message", agent.id);
    await vi.waitFor(() => {
      expect(rejectFirst).toBeTypeOf("function");
    });

    await ws.sendMessage("Second message", agent.id);
    rejectFirst();
    await firstSend;

    await vi.waitFor(() => {
      expect(sentInputs).toHaveLength(1);
    });
    expect(sentInputs[0]).toContain("[Handoff from Aside (3 turns)]:\nAside summary");
    expect(sentInputs[0]).toContain("Second message");
    expect(entry.info.handoff).toBeUndefined();
  });

  it("formats bundled aside quote prompts and attaches structured forwardRef", async () => {
    const dir = testDirectory("yaat-aside-quote-");
    const host = new FakeHost();
    const ws = new Workspace(
      "ws-1",
      "Main",
      "proj",
      host.id,
      dir,
      workspaceRegistry(host),
      workspaceCallbacks,
    );
    const agent = ws.addAgent("Allen", "gpt-5.4", "a.jpg", "#8ab", { backend: "codex" });
    const session = ws.agents.get(agent.id)!.session;

    let sentPrompt = "";
    session.send = (input: string | PromptEnvelope): Promise<SendReceipt> => {
      sentPrompt = typeof input === "string" ? input : input.text;
      return Promise.resolve({ disposition: "started" });
    };

    await ws.sendMessage("Apply both suggestions", agent.id, undefined, {
      workspaceId: "ws-aside-1",
      asideId: "ws-aside-1",
      anchorMessageId: "m-anchor",
      anchorPreview: "Cache tokens in localStorage",
      messageId: "r-1",
      agentId: "adv-1",
      content: "Use HttpOnly cookies.",
      sources: [
        {
          workspaceId: "ws-aside-1",
          messageId: "r-1",
          agentId: "adv-1",
          agentName: "Perseus",
          agentAvatar: "p.jpg",
          content: "Use HttpOnly cookies.",
        },
        {
          workspaceId: "ws-aside-1",
          messageId: "r-2",
          agentId: "adv-2",
          agentName: "Shorekeeper",
          agentAvatar: "s.jpg",
          content: "Also add CSRF token.",
        },
      ],
    });

    expect(sentPrompt).toContain('[Aside review of "Cache tokens in localStorage"]');
    expect(sentPrompt).toContain("— Perseus:\nUse HttpOnly cookies.");
    expect(sentPrompt).toContain("— Shorekeeper:\nAlso add CSRF token.");
    expect(sentPrompt).toContain("Apply both suggestions");

    const userRow = ws.messages.find((m) => m.kind === "user");
    expect(userRow?.forwardRef?.asideId).toBe("ws-aside-1");
    expect(userRow?.forwardRef?.anchorMessageId).toBe("m-anchor");
    expect(userRow?.forwardRef?.fromAgent).toBe("Aside");
    expect(userRow?.forwardRef?.sources).toHaveLength(2);
  });
});

describe("Server aside lifecycle & protocol isolation", () => {
  const createdDirs: string[] = [];
  let savedHome: string | undefined;

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      closeHistory(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  function sendRpc(
    client: Awaited<ReturnType<typeof connectClient>>,
    payload: Record<string, unknown>,
  ) {
    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const prevCount = client.all("aside_result").length;
    client.send({ ...payload, requestId });
    return vi.waitFor(
      () => {
        const matches = client.all("aside_result").slice(prevCount);
        const hit = matches.find((f) => (f as { requestId?: string }).requestId === requestId);
        if (!hit) throw new Error(`Waiting for aside_result ${requestId}`);
        return hit as {
          type: "aside_result";
          requestId: string;
          ok: boolean;
          asideId?: string;
          newAgentId?: string;
          newAgentName?: string;
          error?: string;
        };
      },
      { timeout: 4000 },
    );
  }

  it("supports parallel fanout, mid-aside invite, carry-forward, atomic open_workspace, ws-router guards, promote, and cascade archive/delete", async () => {
    savedHome = process.env.HOME;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: true,
      authenticated: true,
      status: "authenticated",
      accountType: "apiKey",
      checkedAt: Date.now(),
    });

    const { base, root, web } = serverDirectories("yaat-aside-srv-", (d) => createdDirs.push(d));
    const wsId = "ws-main";
    const anchorMsgId = "m-anchor-1";
    const promptMsgId = "m-user-0";

    saveWorkspace(base, {
      id: wsId,
      name: "Main",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Perseus", root)],
      messages: [
        {
          id: promptMsgId,
          kind: "user",
          agentId: null,
          content: "How should we design auth?",
          timestamp: 1001,
          status: "done",
        },
        {
          id: anchorMsgId,
          kind: "agent",
          agentId: "a-main",
          replyTo: promptMsgId,
          content: "Store JWT in localStorage.",
          timestamp: 1002,
          status: "done",
        },
        {
          id: "m-anchor-2",
          kind: "agent",
          agentId: "a-main",
          replyTo: promptMsgId,
          content: "Second main reply.",
          timestamp: 1003,
          status: "done",
        },
      ],
    });
    saveIndex(base, [wsId]);

    const sentBySession: Array<{ text: string; config: SessionConfig }> = [];
    const sessionsByAgentId = new Map<string, FakeSession>();
    const register = (id: string, config: SessionConfig): HostSessionHandle => {
      const session = new FakeSession(config);
      session.abort = () => {
        session.isRunning = false;
      };
      session.on("event", (e: { kind: string }) => {
        if (e.kind === "result") session.isRunning = false;
      });
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const text = typeof input === "string" ? input : input.text;
        const inputId = typeof input === "string" ? "i" : input.inputId;
        sentBySession.push({ text, config: session.getState().config });
        session.sent.push(text);
        session.isRunning = true;
        hooks?.onBeforeWrite?.({
          inputId,
          generation: 1,
          beforeLeafId: null,
          beforeEntryCount: 0,
          startedAt: Date.now(),
        });
        session.emit("user_message_accepted", { inputId });
        return Promise.resolve({ disposition: "started" });
      };
      sessionsByAgentId.set(id, session);
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );

    const server = new Server(0, base, web);
    onTestFinished(async () => {
      await server.close();
    });
    const port = await server.listening;
    const client = await connectClient(port);

    // 1. Create an aside with 2 parallel advisors.
    const res1 = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: anchorMsgId,
      content: "Review this decision",
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "antigravity-acp/gemini-3-flash", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(res1.ok).toBe(true);
    const asideId = res1.asideId!;
    expect(asideId).toMatch(/^ws-aside-/);

    const asideCreatedFrame = await client.next("aside_created");
    const createdAside = (
      asideCreatedFrame as {
        aside: {
          id: string;
          aside: { advisoryReadOnly: boolean };
          agents: Array<{ id: string; name: string }>;
        };
      }
    ).aside;
    expect(createdAside.id).toBe(asideId);
    expect(createdAside.aside.advisoryReadOnly).toBe(true);
    expect(createdAside.agents.map((a) => a.name)).toEqual(["Perseus", "Laffey"]);

    const [perseusAgent, laffeyAgent] = createdAside.agents;
    const perseusSession = sessionsByAgentId.get(perseusAgent.id)!;
    const laffeySession = sessionsByAgentId.get(laffeyAgent.id)!;
    expect(perseusSession.getState().config.readOnly).toBe(true);
    expect(laffeySession.getState().config.readOnly).toBe(true);

    perseusSession.emit("event", { kind: "text_delta", content: "Avoid localStorage for JWT." });
    perseusSession.emit("event", { kind: "result", content: "" });
    laffeySession.emit("event", { kind: "text_delta", content: "Use HttpOnly cookies instead." });
    laffeySession.emit("event", { kind: "result", content: "" });

    await vi.waitFor(() => {
      const done = client
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === asideId);
      expect(done.length).toBeGreaterThanOrEqual(4);
    });

    // 2. Reject nesting aside inside an aside.
    const nestedErr = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: asideId,
      anchorMessageId: anchorMsgId,
      content: "Nested?",
    });
    expect(nestedErr.ok).toBe(false);
    expect(nestedErr.error).toContain("nested");

    // 3. Reject mutating workspace WS commands directed at an aside.
    const errBefore = client.all("error").length;
    client.send({ type: "send_message", workspaceId: asideId, content: "direct send" });
    await vi.waitFor(() => {
      expect(client.all("error").length).toBeGreaterThan(errBefore);
    });

    // 4. Mid-aside @Shorekeeper mention adds Shorekeeper with a "joined" divider & prior turns.
    const resJoin = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: anchorMsgId,
      content: "@Shorekeeper please weigh in",
    });
    expect(resJoin.ok).toBe(true);
    const shorekeeperPrompt = sentBySession.at(-1)!.text;
    expect(shorekeeperPrompt).toContain("[Aside discussion so far]:");
    expect(shorekeeperPrompt).toContain("Perseus:\nAvoid localStorage for JWT.");
    expect(shorekeeperPrompt).toContain("Laffey:\nUse HttpOnly cookies instead.");

    const shorekeeperEntry = [...sessionsByAgentId.entries()].find(
      ([id]) => id !== perseusAgent.id && id !== laffeyAgent.id && id !== "a-main",
    )!;
    shorekeeperEntry[1].emit("event", { kind: "text_delta", content: "Agreed with both." });
    shorekeeperEntry[1].emit("event", { kind: "result", content: "" });
    await vi.waitFor(() => {
      const done = client
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === asideId);
      expect(done.length).toBeGreaterThanOrEqual(6);
    });

    // 5. Carry-forward on a second aside for Perseus (carryForward default true) vs Laffey (carryForward: false).
    const res2 = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: "m-anchor-2",
      content: "Check second reply",
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "gpt-5.4", avatar: "l.jpg", color: "#d8a", carryForward: false },
      ],
    });
    expect(res2.ok).toBe(true);
    const lastTwo = sentBySession.slice(-2);
    expect(lastTwo[0].text).toContain(
      "[Prior aside conclusion (your own previous reply)]:\nAvoid localStorage for JWT.",
    );
    expect(lastTwo[1].text).not.toContain("[Prior aside conclusion");

    // 6. open_workspace returns atomic parent + asides frames; init separates workspaces vs asides.
    client.send({ type: "open_workspace", workspaceId: wsId });
    const wsMsgs = await client.next("workspace_messages");
    const openFrame = wsMsgs as {
      workspaceId: string;
      asides?: Array<{ workspaceId: string; messages: Message[] }>;
    };
    expect(openFrame.workspaceId).toBe(wsId);
    expect(openFrame.asides?.some((a) => a.workspaceId === asideId)).toBe(true);
    const asideOpen = openFrame.asides!.find((a) => a.workspaceId === asideId)!;
    expect(asideOpen.messages.some((m) => m.asideDivider?.kind === "parallel")).toBe(true);
    expect(asideOpen.messages.some((m) => m.asideDivider?.kind === "joined")).toBe(true);
    expect(asideOpen.messages.find((m) => m.asideDivider?.kind === "parallel")?.content).toContain(
      "blind parallel",
    );
    expect(asideOpen.messages.find((m) => m.asideDivider?.kind === "joined")?.content).toContain(
      "joined · read 3 above",
    );

    // 7. Reconnect client gets separate workspaces and asides in init (asides never enter workspaces).
    const client2 = await connectClient(port);
    const init2 = client2.init as {
      workspaces: Array<{ id: string }>;
      asides: Array<{ id: string }>;
    };
    expect(init2.workspaces.map((w) => w.id)).toContain(wsId);
    expect(init2.workspaces.map((w) => w.id)).not.toContain(asideId);
    expect(init2.workspaces.map((w) => w.id)).not.toContain(res2.asideId!);
    expect(init2.asides.map((a) => a.id)).toContain(asideId);
    expect(init2.asides.map((a) => a.id)).toContain(res2.asideId!);

    // 7b. Collapse toggle & load_messages on asideId work cleanly.
    const collapseRes = await sendRpc(client, {
      type: "aside_set_collapsed",
      asideId,
      collapsed: true,
    });
    expect(collapseRes.ok).toBe(true);
    client.send({ type: "load_messages", workspaceId: asideId });
    const asideMsgsFrame = await vi.waitFor(
      () => {
        const hit = client
          .all("workspace_messages")
          .find((f) => (f as { workspaceId?: string }).workspaceId === asideId);
        if (!hit) throw new Error("Waiting for aside workspace_messages");
        return hit as { workspaceId: string; messages: Message[] };
      },
      { timeout: 3000 },
    );
    expect(asideMsgsFrame.messages.length).toBeGreaterThan(0);

    // 8. Promote Perseus from aside1 into parent: deduplicates name -> "Perseus 2", freezes aside1, collapses aside1.
    const promoteRes = await sendRpc(client, {
      type: "aside_promote",
      asideId,
      agentId: perseusAgent.id,
    });
    expect(promoteRes.ok).toBe(true);
    expect(promoteRes.newAgentName).toBe("Perseus 2");
    expect(promoteRes.newAgentId).toBeDefined();

    // Send a message to the promoted co-worker and verify handoff is consumed once write-claimed.
    client.send({
      type: "send_message",
      workspaceId: wsId,
      target: promoteRes.newAgentId,
      content: "Implement the fix now",
    });
    const promotedSession = sessionsByAgentId.get(promoteRes.newAgentId!)!;
    await vi.waitFor(() => {
      expect(promotedSession.sent.some((t) => t.includes("[Handoff from Aside ("))).toBe(true);
    });
    promotedSession.emit("event", { kind: "text_delta", content: "Done." });
    promotedSession.emit("event", { kind: "result", content: "" });
    await vi.waitFor(() => expect(promotedSession.isRunning).toBe(false));
    expect(
      openFrame.asides &&
        client
          .all("new_message")
          .some((f) =>
            String((f as { message?: { content?: string } }).message?.content ?? "").includes(
              "joined the team · from aside",
            ),
          ),
    ).toBe(true);

    const frozenSend = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: anchorMsgId,
      content: "Can we keep chatting?",
    });
    expect(frozenSend.ok).toBe(false);
    expect(frozenSend.error).toContain("frozen");

    // 8b. Archiving parent cascades to child asides.
    client.send({ type: "archive_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const archivedIds = client
        .all("workspace_archived")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(archivedIds).toContain(wsId);
      expect(archivedIds).toContain(asideId);
      expect(archivedIds).toContain(res2.asideId!);
    });

    // 9. Deleting parent workspace cascades and deletes child asides.
    client.send({ type: "delete_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const deletedIds = client
        .all("workspace_deleted")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(deletedIds).toContain(wsId);
      expect(deletedIds).toContain(asideId);
      expect(deletedIds).toContain(res2.asideId!);
    });
  });

  it("paginates aside history past 200 messages and hydrates full untruncated bundle quote content from disk", async () => {
    savedHome = process.env.HOME;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: true,
      authenticated: true,
      status: "authenticated",
      accountType: "apiKey",
      checkedAt: Date.now(),
    });

    const { base, root, web } = serverDirectories("yaat-aside-pag-", (d) => createdDirs.push(d));
    const wsId = "ws-main";
    const asideId = "ws-aside-long";
    const anchorMsgId = "m-anchor";
    const fullEarlyReply =
      "Perseus full detailed security finding: " +
      "never persist bearer tokens in localStorage because any XSS payload can exfiltrate them across origins; prefer HttpOnly SameSite=Strict cookies.";
    expect(fullEarlyReply.length).toBeGreaterThan(140);

    saveWorkspace(base, {
      id: wsId,
      name: "Main",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Allen", root)],
      messages: [
        {
          id: anchorMsgId,
          kind: "agent",
          agentId: "a-main",
          content: "Store tokens in localStorage",
          timestamp: 1000,
          status: "done",
        },
      ],
    });

    const asideMessages: Message[] = [
      {
        id: "u-0",
        kind: "user",
        agentId: null,
        queuedFor: "adv-a",
        content: "Initial review",
        timestamp: 1001,
        status: "done",
        aside: { fanout: "f0", index: 0, included: [] },
      },
      {
        id: "r-early",
        kind: "agent",
        agentId: "adv-a",
        replyTo: "u-0",
        content: fullEarlyReply,
        timestamp: 1002,
        status: "done",
      },
    ];
    for (let i = 1; i <= 105; i++) {
      const ts = 1000 + i * 10;
      asideMessages.push(
        {
          id: `u-${i}`,
          kind: "user",
          agentId: null,
          queuedFor: "adv-b",
          content: `Follow-up ${i}`,
          timestamp: ts,
          status: "done",
        },
        {
          id: `r-${i}`,
          kind: "agent",
          agentId: "adv-b",
          replyTo: `u-${i}`,
          content: `Laffey reply ${i}`,
          timestamp: ts + 1,
          status: "done",
        },
      );
    }

    saveWorkspace(base, {
      id: asideId,
      name: "Main · Aside",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1001,
      agents: [savedAgent("adv-a", "Perseus", root), savedAgent("adv-b", "Laffey", root)],
      messages: asideMessages,
      aside: {
        parentWorkspaceId: wsId,
        anchorMessageId: anchorMsgId,
        anchor: {
          messageId: anchorMsgId,
          author: "Allen",
          content: "Store tokens in localStorage",
        },
        advisors: {
          "adv-a": { agentId: "adv-a", presetName: "Perseus", readOnlyEnforcement: "hard" },
          "adv-b": { agentId: "adv-b", presetName: "Laffey", readOnlyEnforcement: "hard" },
        },
      },
    });
    saveIndex(base, [wsId, asideId]);

    const sentToParent: string[] = [];
    const register = (_id: string, config: SessionConfig): HostSessionHandle => {
      const session = new FakeSession(config);
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const text = typeof input === "string" ? input : input.text;
        const inputId = typeof input === "string" ? "i" : input.inputId;
        sentToParent.push(text);
        hooks?.onBeforeWrite?.({
          inputId,
          generation: 1,
          beforeLeafId: null,
          beforeEntryCount: 0,
          startedAt: Date.now(),
        });
        session.emit("user_message_accepted", { inputId });
        return Promise.resolve({ disposition: "started" });
      };
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );

    const server = new Server(0, base, web);
    onTestFinished(async () => {
      await server.close();
    });
    const port = await server.listening;
    const client = await connectClient(port);

    // Latest 200-message page omits r-early and signals hasMore: true.
    client.send({ type: "load_messages", workspaceId: asideId, limit: 200 });
    const page1 = (await client.next("workspace_messages")) as {
      workspaceId: string;
      messages: Message[];
      hasMore: boolean;
      before: number | null;
    };
    expect(page1.workspaceId).toBe(asideId);
    expect(page1.messages).toHaveLength(200);
    expect(page1.hasMore).toBe(true);
    expect(page1.messages.some((m) => m.id === "r-early")).toBe(false);

    // Paginating with before returns older messages including r-early.
    client.send({
      type: "load_messages",
      workspaceId: asideId,
      before: page1.messages[0].timestamp,
      limit: 200,
    });
    const page2 = (await client.next("workspace_messages")) as {
      workspaceId: string;
      messages: Message[];
      hasMore: boolean;
      before: number | null;
    };
    expect(page2.workspaceId).toBe(asideId);
    expect(page2.hasMore).toBe(false);
    expect(page2.messages.some((m) => m.id === "r-early")).toBe(true);

    // Sending a bundle quote with truncated preview for Perseus hydrates the full untruncated reply.
    const initAside = (
      client.init as {
        asides: Array<{ id: string; aside: AsideInfo }>;
      }
    ).asides.find((a) => a.id === asideId)!;
    const perseusPreview = initAside.aside.lastReplyByAdvisor.Perseus.preview;
    expect(perseusPreview.length).toBeLessThan(fullEarlyReply.length);

    client.send({
      type: "send_message",
      workspaceId: wsId,
      content: "Implement both recommendations",
      quote: {
        workspaceId: asideId,
        asideId,
        anchorMessageId: anchorMsgId,
        anchorPreview: "Store tokens in localStorage",
        messageId: "r-early",
        agentId: "adv-a",
        content: perseusPreview,
        sources: [
          {
            workspaceId: asideId,
            messageId: "r-early",
            agentId: "adv-a",
            agentName: "Perseus",
            content: perseusPreview,
          },
          {
            workspaceId: asideId,
            messageId: "r-105",
            agentId: "adv-b",
            agentName: "Laffey",
            content: "Laffey reply 105",
          },
        ],
      },
    });

    await vi.waitFor(() => {
      expect(sentToParent.length).toBeGreaterThan(0);
    });
    expect(sentToParent[0]).toContain(`— Perseus:\n${fullEarlyReply}`);
    expect(sentToParent[0]).toContain("— Laffey:\nLaffey reply 105");
  });

  it("preserves archived aside turnCount, latestPreview, and lastReplyByAdvisor across server restart", async () => {
    savedHome = process.env.HOME;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: true,
      authenticated: true,
      status: "authenticated",
      accountType: "apiKey",
      checkedAt: Date.now(),
    });

    const { base, root, web } = serverDirectories("yaat-aside-arch-", (d) => createdDirs.push(d));
    const wsId = "ws-main";
    const anchorMsgId = "m-anchor";
    saveWorkspace(base, {
      id: wsId,
      name: "Main",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Allen", root)],
      messages: [
        {
          id: anchorMsgId,
          kind: "agent",
          agentId: "a-main",
          content: "Anchor text",
          timestamp: 1001,
          status: "done",
        },
      ],
    });
    saveIndex(base, [wsId]);

    const sessionsByAgentId = new Map<string, FakeSession>();
    const register = (id: string, config: SessionConfig): HostSessionHandle => {
      const session = new FakeSession(config);
      session.abort = () => {
        session.isRunning = false;
      };
      session.on("event", (e: { kind: string }) => {
        if (e.kind === "result") session.isRunning = false;
      });
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const inputId = typeof input === "string" ? "i" : input.inputId;
        session.isRunning = true;
        hooks?.onBeforeWrite?.({
          inputId,
          generation: 1,
          beforeLeafId: null,
          beforeEntryCount: 0,
          startedAt: Date.now(),
        });
        session.emit("user_message_accepted", { inputId });
        return Promise.resolve({ disposition: "started" });
      };
      sessionsByAgentId.set(id, session);
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );

    const server1 = new Server(0, base, web);
    const port1 = await server1.listening;
    const client1 = await connectClient(port1);

    const created = await sendRpc(client1, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: anchorMsgId,
      content: "Review auth plan",
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "gpt-5.4", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(created.ok).toBe(true);
    const asideId = created.asideId!;
    const createdAside = (await client1.next("aside_created")) as {
      aside: { agents: Array<{ id: string; name: string }> };
    };
    for (const a of createdAside.aside.agents) {
      const s = sessionsByAgentId.get(a.id)!;
      s.emit("event", {
        kind: "text_delta",
        content: `${a.name} final conclusion`,
      });
      s.emit("event", { kind: "result", content: "" });
    }
    await vi.waitFor(() => {
      const done = client1
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === asideId);
      expect(done.length).toBeGreaterThanOrEqual(4);
    });

    await sendRpc(client1, { type: "aside_set_collapsed", asideId, collapsed: true });
    client1.send({ type: "archive_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const archived = client1
        .all("workspace_archived")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(archived).toContain(asideId);
    });

    const beforeRestartClient = await connectClient(port1);
    const beforeInfo = (
      beforeRestartClient.init as { asides: Array<{ id: string; aside: AsideInfo }> }
    ).asides.find((a) => a.id === asideId)!.aside;
    expect(beforeInfo.turnCount).toBe(3);
    expect(beforeInfo.latestPreview).toContain("final conclusion");
    expect(Object.keys(beforeInfo.lastReplyByAdvisor).sort()).toEqual(["Laffey", "Perseus"]);
    expect(Object.keys(beforeInfo.lastReplyByModel)).toEqual(["gpt-5.4"]);
    expect(beforeInfo.lastReplyByModel["gpt-5.4"].model).toBe("gpt-5.4");
    expect(beforeInfo.lastReplyByModel["gpt-5.4"].agentAvatar).toBe("l.jpg");
    expect(beforeInfo.lastReplyByModel["gpt-5.4"].agentColor).toBe("#d8a");

    client1.socket.terminate();
    beforeRestartClient.socket.terminate();
    await server1.close();

    // Restart server on the same data dir; archived messages are NOT loaded on startup.
    const server2 = new Server(0, base, web);
    onTestFinished(async () => {
      await server2.close();
    });
    const port2 = await server2.listening;
    const client2 = await connectClient(port2);
    const afterInfo = (
      client2.init as { asides: Array<{ id: string; aside: AsideInfo }> }
    ).asides.find((a) => a.id === asideId)!.aside;

    expect(afterInfo.collapsed).toBe(true);
    expect(afterInfo.turnCount).toBe(beforeInfo.turnCount);
    expect(afterInfo.latestPreview).toBe(beforeInfo.latestPreview);
    expect(afterInfo.lastReplyByAdvisor).toEqual(beforeInfo.lastReplyByAdvisor);
    expect(afterInfo.lastReplyByModel).toEqual(beforeInfo.lastReplyByModel);
  });

  it("includes anchored image context and prepared attachments on first aside prompt only", async () => {
    savedHome = process.env.HOME;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: true,
      authenticated: true,
      status: "authenticated",
      accountType: "apiKey",
      checkedAt: Date.now(),
    });

    const { base, root, web } = serverDirectories("yaat-aside-img-", (d) => createdDirs.push(d));
    const uploadsDir = yaatLayout(base).uploadsDir;
    fs.mkdirSync(uploadsDir, { recursive: true });
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(uploadsDir, "shot.png"), pngHeader);

    const wsId = "ws-main";
    const userImgMsgId = "m-user-img";
    const anchorMsgId = "m-agent-img";
    saveWorkspace(base, {
      id: wsId,
      name: "Main",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Allen", root)],
      messages: [
        {
          id: userImgMsgId,
          kind: "user",
          agentId: null,
          content: "Check this layout bug",
          images: [{ name: "shot.png", url: "/uploads/shot.png" }],
          timestamp: 1001,
          status: "done",
        },
        {
          id: anchorMsgId,
          kind: "agent",
          agentId: "a-main",
          replyTo: userImgMsgId,
          content: "Looks like flex wrapping",
          timestamp: 1002,
          status: "done",
        },
      ],
    });
    saveIndex(base, [wsId]);

    const sentEnvelopes: Array<{
      agentId: string;
      text: string;
      attachmentIds?: string[];
    }> = [];
    const sessionsByAgentId = new Map<string, FakeSession>();
    const register = (id: string, config: SessionConfig): HostSessionHandle => {
      const session = new FakeSession(config);
      session.abort = () => {
        session.isRunning = false;
      };
      session.on("event", (e: { kind: string }) => {
        if (e.kind === "result") session.isRunning = false;
      });
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const text = typeof input === "string" ? input : input.text;
        const inputId = typeof input === "string" ? "i" : input.inputId;
        const attachmentIds = typeof input === "string" ? undefined : input.attachmentIds;
        sentEnvelopes.push({ agentId: id, text, attachmentIds });
        session.isRunning = true;
        hooks?.onBeforeWrite?.({
          inputId,
          generation: 1,
          beforeLeafId: null,
          beforeEntryCount: 0,
          startedAt: Date.now(),
        });
        session.emit("user_message_accepted", { inputId });
        return Promise.resolve({ disposition: "started" });
      };
      sessionsByAgentId.set(id, session);
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );

    const server = new Server(0, base, web);
    onTestFinished(async () => {
      await server.close();
    });
    const port = await server.listening;
    const client = await connectClient(port);

    const res = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: anchorMsgId,
      content: "Is flex wrapping the real issue?",
      advisors: [
        { name: "Perseus", model: "anthropic/claude-sonnet-4-5", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "gpt-5.4", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(res.ok).toBe(true);
    const asideId = res.asideId!;
    const createdAside = (await client.next("aside_created")) as {
      aside: { agents: Array<{ id: string; name: string }> };
    };
    const perseus = createdAside.aside.agents.find((a) => a.name === "Perseus")!;
    const laffey = createdAside.aside.agents.find((a) => a.name === "Laffey")!;

    const perseusSend1 = sentEnvelopes.find((e) => e.agentId === perseus.id)!;
    expect(perseusSend1.text).toContain("[Attached images: shot.png]");
    expect(perseusSend1.attachmentIds).toEqual(["shot.png"]);

    const laffeySend1 = sentEnvelopes.find((e) => e.agentId === laffey.id)!;
    expect(laffeySend1.text).toContain("[Attached images: shot.png]");
    expect(laffeySend1.text).toContain("[User attached image(s). Use the Read tool to view:");
    expect(laffeySend1.text).toContain("shot.png");

    // Finish first turn and send follow-up -> second turn does not re-attach anchor images.
    sessionsByAgentId.get(perseus.id)!.emit("event", { kind: "text_delta", content: "Confirmed." });
    sessionsByAgentId.get(perseus.id)!.emit("event", { kind: "result", content: "" });
    await vi.waitFor(() => {
      const done = client
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === asideId);
      expect(done.length).toBeGreaterThanOrEqual(2);
    });

    const followup = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: anchorMsgId,
      targetAgentIds: [perseus.id],
      content: "And padding?",
    });
    expect(followup.ok).toBe(true);
    const perseusSend2 = sentEnvelopes.filter((e) => e.agentId === perseus.id).at(-1)!;
    expect(perseusSend2.attachmentIds).toBeUndefined();
    expect(perseusSend2.text).not.toContain("[Attached images:");
  });

  it("keys Continue carry-forward strictly by modelId across different personas and does not cross-carry different models with the same persona name", async () => {
    savedHome = process.env.HOME;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: true,
      authenticated: true,
      status: "authenticated",
      accountType: "apiKey",
      checkedAt: Date.now(),
    });

    const { base, root, web } = serverDirectories("yaat-aside-model-carry-", (d) =>
      createdDirs.push(d),
    );
    const wsId = "ws-main";
    saveWorkspace(base, {
      id: wsId,
      name: "Main",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Allen", root)],
      messages: [
        {
          id: "m-1",
          kind: "agent",
          agentId: "a-main",
          content: "First anchor",
          timestamp: 1001,
          status: "done",
        },
        {
          id: "m-2",
          kind: "agent",
          agentId: "a-main",
          content: "Second anchor",
          timestamp: 1002,
          status: "done",
        },
      ],
    });
    saveIndex(base, [wsId]);

    const sentByAgent: Array<{ agentId: string; model?: string; text: string }> = [];
    const sessionsByAgentId = new Map<string, FakeSession>();
    const register = (id: string, config: SessionConfig): HostSessionHandle => {
      const session = new FakeSession(config);
      session.abort = () => {
        session.isRunning = false;
      };
      session.on("event", (e: { kind: string }) => {
        if (e.kind === "result") session.isRunning = false;
      });
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const text = typeof input === "string" ? input : input.text;
        const inputId = typeof input === "string" ? "i" : input.inputId;
        sentByAgent.push({ agentId: id, model: config.model, text });
        session.isRunning = true;
        hooks?.onBeforeWrite?.({
          inputId,
          generation: 1,
          beforeLeafId: null,
          beforeEntryCount: 0,
          startedAt: Date.now(),
        });
        session.emit("user_message_accepted", { inputId });
        return Promise.resolve({ disposition: "started" });
      };
      sessionsByAgentId.set(id, session);
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );

    const server = new Server(0, base, web);
    onTestFinished(async () => {
      await server.close();
    });
    const port = await server.listening;
    const client = await connectClient(port);

    // Aside 1: Ayanami runs antigravity-acp/gemini-4-carbon; Perseus runs gpt-5.4.
    const res1 = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: "m-1",
      content: "Check auth",
      advisors: [
        {
          name: "Ayanami",
          model: "antigravity-acp/gemini-4-carbon",
          avatar: "avatars/Ayanami.jpg",
          color: "#A5B4FC",
        },
        {
          name: "Perseus",
          model: "gpt-5.4",
          avatar: "avatars/Perseus.jpg",
          color: "#C0C0C0",
        },
      ],
    });
    expect(res1.ok).toBe(true);
    const created1 = (await client.next("aside_created")) as {
      aside: { id: string; agents: Array<{ id: string; name: string; model: string }> };
    };
    const ayanami = created1.aside.agents.find((a) => a.name === "Ayanami")!;
    const perseus1 = created1.aside.agents.find((a) => a.name === "Perseus")!;

    sessionsByAgentId
      .get(ayanami.id)!
      .emit("event", { kind: "text_delta", content: "Carbon says use CSRF double-submit." });
    sessionsByAgentId.get(ayanami.id)!.emit("event", { kind: "result", content: "" });
    sessionsByAgentId
      .get(perseus1.id)!
      .emit("event", { kind: "text_delta", content: "GPT-5.4 says use SameSite=Lax." });
    sessionsByAgentId.get(perseus1.id)!.emit("event", { kind: "result", content: "" });

    await vi.waitFor(() => {
      const done = client
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === created1.aside.id);
      expect(done.length).toBeGreaterThanOrEqual(4);
    });

    // Aside 2: Shorekeeper runs antigravity-acp/gemini-4-carbon (different persona name!),
    // while Perseus runs gpt-6-astra (same persona name as Aside 1's Perseus, different model!).
    const res2 = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: "m-2",
      content: "Follow up on anchor 2",
      advisors: [
        {
          name: "Shorekeeper",
          model: "antigravity-acp/gemini-4-carbon",
          avatar: "avatars/Shorekeeper.jpg",
          color: "#7DD3FC",
        },
        {
          name: "Perseus",
          model: "gpt-6-astra",
          avatar: "avatars/Perseus.jpg",
          color: "#C0C0C0",
        },
      ],
    });
    expect(res2.ok).toBe(true);
    const created2 = (await client.next("aside_created")) as {
      aside: { id: string; agents: Array<{ id: string; name: string; model: string }> };
    };
    const shorekeeper2 = created2.aside.agents.find((a) => a.name === "Shorekeeper")!;
    const perseus2 = created2.aside.agents.find((a) => a.name === "Perseus")!;

    const shorekeeperPrompt = sentByAgent.find((s) => s.agentId === shorekeeper2.id)!.text;
    const perseus2Prompt = sentByAgent.find((s) => s.agentId === perseus2.id)!.text;

    expect(shorekeeperPrompt).toContain(
      "[Prior aside conclusion (your own previous reply)]:\nCarbon says use CSRF double-submit.",
    );
    expect(perseus2Prompt).not.toContain("[Prior aside conclusion");
    expect(perseus2Prompt).not.toContain("GPT-5.4 says use SameSite=Lax.");
  });

  it("resolves @carbon and @gemini-4-carbon mentions to available models with unused preset personas", async () => {
    savedHome = process.env.HOME;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: true,
      authenticated: true,
      status: "authenticated",
      accountType: "apiKey",
      checkedAt: Date.now(),
    });

    const { base, root, web } = serverDirectories("yaat-aside-mention-model-", (d) =>
      createdDirs.push(d),
    );
    fs.writeFileSync(
      path.join(base, "config.toml"),
      [
        "[pi]",
        "",
        "[[agent_presets]]",
        'name = "ProReviewer"',
        'avatar = "avatars/Perseus.jpg"',
        'color = "#AABBCC"',
        'model = "antigravity-acp/gemini-3-pro"',
        'effort = "high"',
        "",
        "[[agent_presets]]",
        'name = "Code Reviewer"',
        'avatar = "avatars/Laffey.jpg"',
        'color = "#D8A0D8"',
        'model = "antigravity-acp/gemini-4-hydrogen"',
        "",
      ].join("\n"),
    );

    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      {
        id: "antigravity-acp/gemini-4-carbon",
        provider: "antigravity-acp",
        modelId: "gemini-4-carbon",
      },
      {
        id: "antigravity-acp/gemini-4-hydrogen",
        provider: "antigravity-acp",
        modelId: "gemini-4-hydrogen",
      },
      { id: "antigravity-acp/gemini-3-pro", provider: "antigravity-acp", modelId: "gemini-3-pro" },
    ]);

    const wsId = "ws-main";
    saveWorkspace(base, {
      id: wsId,
      name: "Main",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Allen", root)],
      messages: [
        {
          id: "m-1",
          kind: "agent",
          agentId: "a-main",
          content: "Anchor 1",
          timestamp: 1001,
          status: "done",
        },
        {
          id: "m-2",
          kind: "agent",
          agentId: "a-main",
          content: "Anchor 2",
          timestamp: 1002,
          status: "done",
        },
      ],
    });
    saveIndex(base, [wsId]);

    const sessionsByAgentId = new Map<string, FakeSession>();
    const sentPrompts: Array<{ agentId: string; text: string }> = [];
    const register = (id: string, config: SessionConfig): HostSessionHandle => {
      const session = new FakeSession(config);
      session.abort = () => {
        session.isRunning = false;
      };
      session.on("event", (e: { kind: string }) => {
        if (e.kind === "result") session.isRunning = false;
      });
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const text = typeof input === "string" ? input : input.text;
        const inputId = typeof input === "string" ? "i" : input.inputId;
        sentPrompts.push({ agentId: id, text });
        session.isRunning = true;
        hooks?.onBeforeWrite?.({
          inputId,
          generation: 1,
          beforeLeafId: null,
          beforeEntryCount: 0,
          startedAt: Date.now(),
        });
        session.emit("user_message_accepted", { inputId });
        return Promise.resolve({ disposition: "started" });
      };
      sessionsByAgentId.set(id, session);
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );

    const server = new Server(0, base, web);
    onTestFinished(async () => {
      await server.close();
    });
    const port = await server.listening;
    const client = await connectClient(port);

    // 1. @carbon resolves to antigravity-acp/gemini-4-carbon with a real preset avatar (never a monogram).
    const res1 = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: "m-1",
      content: "@carbon please inspect this",
    });
    expect(res1.ok).toBe(true);
    const created1 = (await client.next("aside_created")) as {
      aside: {
        id: string;
        agents: Array<{ id: string; name: string; model: string; avatar: string }>;
      };
    };
    expect(created1.aside.agents).toHaveLength(1);
    const carbonAdvisor = created1.aside.agents[0];
    expect(carbonAdvisor.model).toBe("antigravity-acp/gemini-4-carbon");
    expect(carbonAdvisor.avatar).toMatch(/^avatars\//);

    sessionsByAgentId
      .get(carbonAdvisor.id)!
      .emit("event", { kind: "text_delta", content: "Carbon inspection result." });
    sessionsByAgentId.get(carbonAdvisor.id)!.emit("event", { kind: "result", content: "" });
    await vi.waitFor(() => {
      const done = client
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === created1.aside.id);
      expect(done.length).toBeGreaterThanOrEqual(2);
    });

    // 2. @gemini-4-hydrogen in the same aside picks a DIFFERENT unused preset persona.
    const resJoin = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: "m-1",
      content: "@gemini-4-hydrogen compare with @pro",
    });
    expect(resJoin.ok).toBe(true);
    const updated1 = (await client.next("workspace_updated")) as {
      workspace: {
        agents: Array<{ id: string; name: string; model: string; avatar: string }>;
      };
    };
    const hydrogenAdvisor = updated1.workspace.agents.find(
      (a) => a.model === "antigravity-acp/gemini-4-hydrogen",
    )!;
    const proAdvisor = updated1.workspace.agents.find(
      (a) => a.model === "antigravity-acp/gemini-3-pro",
    )!;
    expect(hydrogenAdvisor).toBeDefined();
    expect(hydrogenAdvisor.name).not.toBe(carbonAdvisor.name);
    expect(hydrogenAdvisor.avatar).toMatch(/^avatars\//);
    // @pro matched the preset explicitly bound to antigravity-acp/gemini-3-pro.
    expect(proAdvisor).toBeDefined();
    expect(proAdvisor.name).toBe("ProReviewer");

    // 3. New aside mentioning @gemini-4-carbon reuses the prior persona for that modelId and carries forward!
    const res2 = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: "m-2",
      content: "@gemini-4-carbon check anchor 2",
    });
    expect(res2.ok).toBe(true);
    const created2 = (await client.next("aside_created")) as {
      aside: { agents: Array<{ id: string; name: string; model: string; avatar: string }> };
    };
    const carbonAdvisor2 = created2.aside.agents[0];
    expect(carbonAdvisor2.model).toBe("antigravity-acp/gemini-4-carbon");
    expect(carbonAdvisor2.name).toBe(carbonAdvisor.name);
    const prompt2 = sentPrompts.find((p) => p.agentId === carbonAdvisor2.id)!.text;
    expect(prompt2).toContain(
      "[Prior aside conclusion (your own previous reply)]:\nCarbon inspection result.",
    );

    // 4. Multi-word preset name (@Code Reviewer) resolves cleanly without truncating at the space.
    const resMulti = await sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId: wsId,
      anchorMessageId: "m-2",
      content: "@Code Reviewer please double check this",
    });
    expect(resMulti.ok).toBe(true);
    const updated2 = (await client.next("workspace_updated")) as {
      workspace: { agents: Array<{ id: string; name: string; model: string }> };
    };
    const multiWordAdvisor = updated2.workspace.agents.find((a) => a.name === "Code Reviewer");
    expect(multiWordAdvisor).toBeDefined();
    expect(multiWordAdvisor!.model).toBe("antigravity-acp/gemini-4-hydrogen");
  });
});
