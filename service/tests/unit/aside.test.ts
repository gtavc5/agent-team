import { stubAgy } from "../agy-stub";
import asideEffort from "../corpus/aside-effort.json";
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import * as path from "node:path";
import { createToolSearchExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  READ_ONLY_ADVISOR_INSTRUCTIONS,
  READ_ONLY_PI_TOOLS,
  formatAsideDivider,
  isAsideGuestName,
  resolveAsidePersona,
  type AsideInfo,
  type AsideState,
} from "../../../shared/aside";
import { Server } from "../../src/server/server";
import { AsideHub } from "../../src/server/aside-hub";
import { HistoryService } from "../../src/workspace/history-service";
import { ProjectManager } from "../../src/project/manager";
import { ASIDE_BLOCKED_WS_TYPES } from "../../src/server/ws-router";
import * as codex from "../../src/session/codex";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import type { HostSessionHandle } from "../../src/session/handle";
import { LocalHost } from "../../src/session/host";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
import { PiSession } from "../../src/session/pi";
import piExtension from "../../src/session/pi-extension";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { readJson } from "../../src/storage/atomic-write";
import { yaatLayout } from "../../src/storage/layout";
import type {
  PromptEnvelope,
  SendHooks,
  SendReceipt,
  SessionConfig,
} from "../../src/session/types";
import {
  closeHistory,
  historyFile,
  historyIndexFile,
  loadAll,
  loadWorkspaceMessages,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { Message } from "../../src/workspace/types";
import { Workspace } from "../../src/workspace/workspace";
import { FakeHost, FakeSession } from "./fakes";
import {
  connectClient,
  savedAgent,
  serverDirectories,
  startSeededServer,
} from "./helpers/seeded-server";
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

function asideState(parentId: string): AsideState {
  return {
    parentWorkspaceId: parentId,
    anchorMessageId: "m-anchor",
    anchor: { messageId: "m-anchor", author: "Agent", content: "anchor" },
    advisors: {},
  };
}

function envelopeOf(input: string | PromptEnvelope): PromptEnvelope {
  return typeof input === "string" ? { inputId: "i", text: input } : input;
}

function acceptSend(
  session: { emit: (event: string, payload: unknown) => unknown },
  inputId: string,
  hooks?: SendHooks,
): void {
  hooks?.onBeforeWrite?.({
    inputId,
    generation: 1,
    beforeLeafId: null,
    beforeEntryCount: 0,
    startedAt: Date.now(),
  });
  session.emit("user_message_accepted", { inputId });
}

function finishTurn(
  session: { emit: (event: string, payload: unknown) => unknown },
  text?: string,
): void {
  if (text !== undefined) session.emit("event", { kind: "text_delta", content: text });
  session.emit("event", { kind: "result", content: "" });
}

function seedWorkspace(
  base: string,
  root: string,
  id: string,
  messages: Message[],
  opts: {
    name?: string;
    agents?: ReturnType<typeof savedAgent>[];
    aside?: AsideState;
    createdAt?: number;
  } = {},
): void {
  saveWorkspace(base, {
    id,
    name: opts.name ?? "Main",
    project: "repo",
    hostId: "local",
    cwd: root,
    createdAt: opts.createdAt ?? 1000,
    agents: opts.agents ?? [savedAgent("a-main", "Allen", root)],
    messages,
    ...(opts.aside ? { aside: opts.aside } : {}),
  });
}

function seedMsg(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return { id, kind: "agent", agentId: "a-main", content, timestamp, status: "done", ...extra };
}

function testMsg(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return { id, kind: "agent", agentId: null, content, timestamp, status: "done", ...extra };
}

function mockCodexAuth(): void {
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
    cliAvailable: true,
    authenticated: true,
    status: "authenticated",
    accountType: "apiKey",
    checkedAt: Date.now(),
  });
}

type SendAsideParams = Parameters<AsideHub["sendAside"]>[0];
type AdvisorSpec = NonNullable<SendAsideParams["advisors"]>[number];

function advisorSpec(model: string, extra: Partial<AdvisorSpec> = {}): AdvisorSpec {
  return { name: "Claimed", model, avatar: "c", color: "#000", ...extra };
}

const tempDir = testDirectory;

describe("read-only session enforcement", () => {
  const panelTool = (name: string) => ({
    tier: "core" as const,
    access: "write" as const,
    name,
    description: name,
    shape: {},
    handler: () => Promise.resolve("ok"),
  });
  it("configures Codex threads with read-only sandbox and no dynamicTools", async () => {
    const dir = testDirectory("yaat-aside-codex-");
    const transport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => transport };

    const session = new CodexSession({
      cwd: dir,
      backend: "codex",
      model: "openai-codex/gpt-5.4",
      readOnly: true,
    });
    session.setPanelTools({ instructions: "Panel notes", tools: [panelTool("ask_questions")] });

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

    await session.dispose();
  });

  it("launches Pi read-only sessions with --tools allowlist, YAAT_READ_ONLY=1, and filtered read-only panel tools", async () => {
    const dir = testDirectory("yaat-aside-pi-");
    let capturedOptions: { args: string[]; env: NodeJS.ProcessEnv } | undefined;
    let capturedToolset: { tools: Array<{ name: string }>; instructions: string } | undefined;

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
              capturedToolset = frame as unknown as {
                tools: Array<{ name: string }>;
                instructions: string;
              };
              client.send({
                kind: "ready",
                report: {
                  ownerToolNames: capturedToolset.tools.map((t) => t.name),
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
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\nProject notes available.`,
      tools: [
        {
          tier: "core",
          access: "read",
          name: "read_note",
          description: "read_note",
          shape: {},
          handler: () => Promise.resolve("ok"),
        },
        {
          tier: "core",
          access: "read",
          name: "ask_questions",
          description: "ask_questions",
          shape: {},
          handler: () => Promise.resolve("ok"),
        },
        panelTool("finish_task"),
      ],
    });

    await session.ensureStarted();
    expect(capturedToolset).toBeDefined();
    expect(capturedToolset!.tools.map((t) => t.name)).toEqual(["read_note"]);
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

  it("exposes read-only panel tools in Codex read-only threads when read-only", async () => {
    const dir = testDirectory("yaat-aside-codex-ro-tools-");
    const transport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => transport };

    const session = new CodexSession({
      cwd: dir,
      backend: "codex",
      model: "openai-codex/gpt-5.4",
      readOnly: true,
    });
    const readTool = (name: string, tier: "core" | "deferred" = "core") => ({
      tier,
      access: "read" as const,
      name,
      description: name,
      shape: {},
      handler: () => Promise.resolve("ok"),
    });
    session.setPanelTools({
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\nExtra project read note.`,
      tools: [
        readTool("read_note"),
        readTool("read_session", "deferred"),
        readTool("ask_questions"),
        panelTool("write_note"),
      ],
    });

    await session.send("Check project notes");

    const startCall = transport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/start",
    );
    expect(startCall).toBeDefined();
    const params = startCall!.params as Record<string, unknown>;
    expect(params.sandbox).toBe("read-only");
    const devInstructions = String(params.developerInstructions);
    expect(devInstructions).not.toContain("panel.ask_questions");

    const dynamicTools = params.dynamicTools as Array<{
      name: string;
      tools: Array<{ name: string; deferLoading?: boolean }>;
    }>;
    expect(dynamicTools).toHaveLength(1);
    expect(dynamicTools[0].tools.map((t) => t.name)).toEqual(["read_note", "read_session"]);
    expect(dynamicTools[0].tools[0].deferLoading).toBeUndefined();
    expect(dynamicTools[0].tools[1].deferLoading).toBe(true);
    expect(session.getState().panelToolsDeclared).toBe(true);

    await session.dispose();
  });

  it("does not advertise project tools when resuming a pre-upgrade Codex aside thread without declared dynamicTools", async () => {
    const dir = testDirectory("yaat-aside-codex-resume-");
    const preTransport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => preTransport };
    onTestFinished(() => {
      CodexSession.hooks = null;
    });

    const projectInstructions =
      'You may read project "Alpha" notes (read_note under /notes), issues (list_issues, read_issue).';
    const tools = {
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\n${projectInstructions}`,
      tools: [
        {
          name: "read_note",
          description: "Read a note",
          access: "read" as const,
          tier: "core" as const,
          shape: {},
          handler: () => Promise.resolve("note-body"),
        },
      ],
    };

    // 1. Pre-upgrade persisted Codex aside (has sessionId, no panelToolsDeclared):
    // thread/resume cannot add dynamicTools, so developerInstructions must not advertise read_note.
    const preUpgrade = CodexSession.fromState({
      sessionId: "thr_pre_upgrade",
      config: { backend: "codex", cwd: dir, readOnly: true },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    });
    preUpgrade.setPanelTools(tools);
    await preUpgrade.send("Check notes");
    const resumePre = preTransport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/resume",
    );
    expect(resumePre).toBeDefined();
    const preDev = String((resumePre!.params as Record<string, unknown>).developerInstructions);
    expect(preDev).not.toContain("read_note");
    await preUpgrade.dispose();

    // 2. Post-upgrade persisted Codex aside (panelToolsDeclared: true):
    // thread/resume keeps advertising the already-declared project tools.
    const postTransport = new MockCodexTransport();
    CodexSession.hooks = { transport: () => postTransport };
    const postUpgrade = CodexSession.fromState({
      sessionId: "thr_post_upgrade",
      panelToolsDeclared: true,
      config: { backend: "codex", cwd: dir, readOnly: true },
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        turns: 0,
        duration_ms: 0,
      },
    });
    postUpgrade.setPanelTools(tools);
    await postUpgrade.send("Check notes");
    const resumePost = postTransport.sent.find(
      (r): r is { id: number | string; method: string; params?: unknown } =>
        "method" in r && r.method === "thread/resume",
    );
    expect(resumePost).toBeDefined();
    const postDev = String((resumePost!.params as Record<string, unknown>).developerInstructions);
    expect(postDev).toContain("read_note");
    await postUpgrade.dispose();
  });

  it("revokes Aside project tools and refuses stale calls after project deletion", () => {
    const dir = tempDir("yaat-aside-toolsfor-");
    const host = new FakeHost();
    const hosts = workspaceRegistry(host);
    const byId = new Map<string, Workspace>();
    const manager = new ProjectManager(dir, {
      workspaces: () => [...byId.values()].filter((w) => !w.aside),
      workspace: (id: string) => byId.get(id),
      asidesOf: (id: string) => [...byId.values()].filter((w) => w.aside?.parentWorkspaceId === id),
      createWorkspace: (name: string, cwd: string, projectLink?: Workspace["projectLink"]) => {
        const ws = new Workspace("ws-lead", name, "proj", host.id, cwd, hosts, workspaceCallbacks);
        ws.projectLink = projectLink;
        byId.set(ws.id, ws);
        return ws;
      },
      removeWorkspace: (id: string) => byId.delete(id),
      addAgent: () => {},
      saveWorkspaceNow: () => {},
      workspaceChanged: () => {},
      broadcast: () => {},
      modelCatalog: () => ({ models: ["gpt-5.4"], defaultModel: "gpt-5.4", options: [] }),
      agentPresets: () => [{ name: "Lead", model: "gpt-5.4", avatar: "l", color: "#111" }],
      agentScheduleEnabled: () => true,
      scheduleAction: () => "ok",
    } as never);

    const project = manager.create("Alpha", null);
    const parent = new Workspace(
      "ws-parent",
      "Parent",
      "proj",
      host.id,
      dir,
      hosts,
      workspaceCallbacks,
    );
    parent.projectLink = { projectId: project.id, role: "worker" };
    byId.set(parent.id, parent);
    const projectAside = new Workspace(
      "ws-aside",
      "Aside",
      "proj",
      host.id,
      dir,
      hosts,
      workspaceCallbacks,
      undefined,
      undefined,
      asideState(parent.id),
    );
    byId.set(projectAside.id, projectAside);
    const projSet = manager.toolsFor(projectAside);
    projectAside.addAgent("Sigrika", "gpt-5.4", "s", "#111", {
      backend: "pi",
      readOnly: true,
    });
    const session = host.lastSession!;
    session.setPanelTools(projSet);
    const staleReadSession = projSet.tools.find((t) => t.name === "read_session")!;
    manager.delete(project.id);
    expect(session.panelTools?.tools).toEqual([]);
    expect(() => staleReadSession.handler({ session_id: "ws-lead" })).toThrow(
      "Project read access is no longer available for this aside",
    );
  });

  it("restricts project aside history tools to the aside's own project sessions", async () => {
    const dir = tempDir("yaat-aside-history-scope-");
    const host = new FakeHost();
    const hosts = workspaceRegistry(host);
    const byId = new Map<string, Workspace>();
    const history = new HistoryService(historyIndexFile(dir), historyFile(dir));
    onTestFinished(async () => {
      await history.close();
      closeHistory(dir);
    });
    let leadSeq = 0;
    const manager = new ProjectManager(dir, {
      workspaces: () => [...byId.values()].filter((w) => !w.aside),
      workspace: (id: string) => byId.get(id),
      asidesOf: (id: string) => [...byId.values()].filter((w) => w.aside?.parentWorkspaceId === id),
      createWorkspace: (name: string, cwd: string, projectLink?: Workspace["projectLink"]) => {
        const ws = new Workspace(
          `ws-lead-${++leadSeq}`,
          name,
          "proj",
          host.id,
          cwd,
          hosts,
          workspaceCallbacks,
        );
        ws.projectLink = projectLink;
        byId.set(ws.id, ws);
        return ws;
      },
      removeWorkspace: (id: string) => byId.delete(id),
      addAgent: () => {},
      loadWorkspace: () => true,
      history,
      saveWorkspaceNow: () => {},
      workspaceChanged: () => {},
      broadcast: () => {},
      modelCatalog: () => ({ models: ["gpt-5.4"], defaultModel: "gpt-5.4", options: [] }),
      agentPresets: () => [{ name: "Lead", model: "gpt-5.4", avatar: "l", color: "#111" }],
      agentScheduleEnabled: () => true,
      scheduleAction: () => "ok",
    } as never);

    const projectA = manager.create("Alpha", null);
    const projectB = manager.create("Beta", null);
    const wsA = [...byId.values()].find((w) => w.projectLink?.projectId === projectA.id)!;
    const wsB = [...byId.values()].find((w) => w.projectLink?.projectId === projectB.id)!;
    const wsStandalone = new Workspace(
      "ws-standalone",
      "Standalone",
      "other",
      host.id,
      dir,
      hosts,
      workspaceCallbacks,
    );
    byId.set(wsStandalone.id, wsStandalone);

    wsA.messages.push(testMsg("m-a", "MARKER_INSIDE_ALPHA", 10, { kind: "user" }));
    wsB.messages.push(testMsg("m-b", "MARKER_OUTSIDE_BETA", 20, { kind: "user" }));
    wsStandalone.messages.push(testMsg("m-s", "MARKER_STANDALONE", 30, { kind: "user" }));
    saveWorkspace(dir, wsA.getState());
    saveWorkspace(dir, wsB.getState());
    saveWorkspace(dir, wsStandalone.getState());
    closeHistory(dir);

    const asideA = new Workspace(
      "ws-aside-a",
      "Aside A",
      "proj",
      host.id,
      dir,
      hosts,
      workspaceCallbacks,
    );
    asideA.aside = {
      parentWorkspaceId: wsA.id,
      anchorMessageId: "m-a",
      anchor: { messageId: "m-a", author: "You", content: "hi" },
      advisors: {},
    };
    byId.set(asideA.id, asideA);

    const asideTools = manager.toolsFor(asideA).tools;
    const tool = (name: string) => asideTools.find((t) => t.name === name)!;

    // Cross-project parameter is not even exposed on aside history tool schemas.
    expect("project" in tool("search_history").shape).toBe(false);
    expect("project" in tool("query_history").shape).toBe(false);

    // search_history only returns project A hits and rejects project="*" / outside session_id.
    const hitA = await tool("search_history").handler({ query: "MARKER_INSIDE_ALPHA" });
    expect(hitA).toContain("MARKER_INSIDE_ALPHA");
    const hitB = await tool("search_history").handler({ query: "MARKER_OUTSIDE_BETA" });
    expect(hitB).not.toContain("MARKER_OUTSIDE_BETA");
    await expect(
      tool("search_history").handler({ query: "MARKER_OUTSIDE_BETA", project: "*" }),
    ).rejects.toThrow(/restricted to the current project/i);
    await expect(tool("search_history").handler({ session_id: wsB.id })).rejects.toThrow(
      /outside project/i,
    );
    await expect(tool("search_history").handler({ session_id: wsStandalone.id })).rejects.toThrow(
      /outside project/i,
    );

    // query_history only sees project A sessions and rejects project="*".
    const qA = await tool("query_history").handler({ sql: "SELECT session, text FROM entries" });
    expect(qA).toContain("MARKER_INSIDE_ALPHA");
    expect(qA).not.toContain("MARKER_OUTSIDE_BETA");
    expect(qA).not.toContain("MARKER_STANDALONE");
    await expect(
      tool("query_history").handler({ sql: "SELECT id FROM sessions", project: "*" }),
    ).rejects.toThrow(/restricted to the current project/i);

    // read_session permits project A, rejects project B and standalone.
    expect(await tool("read_session").handler({ session_id: wsA.id })).toContain(
      "MARKER_INSIDE_ALPHA",
    );
    await expect(tool("read_session").handler({ session_id: wsB.id })).rejects.toThrow(
      /outside project/i,
    );
    await expect(tool("read_session").handler({ session_id: wsStandalone.id })).rejects.toThrow(
      /outside project/i,
    );

    // read_entry permits project A's entry and rejects entries from project B / standalone.
    const bEntries = await history.entries(wsB.id, ["m-b"]);
    const sEntries = await history.entries(wsStandalone.id, ["m-s"]);
    const aEntries = await history.entries(wsA.id, ["m-a"]);
    expect(await tool("read_entry").handler({ entry: aEntries[0].entry })).toContain(
      "MARKER_INSIDE_ALPHA",
    );
    await expect(tool("read_entry").handler({ entry: bEntries[0].entry })).rejects.toThrow(
      /outside project/i,
    );
    await expect(tool("read_entry").handler({ entry: sEntries[0].entry })).rejects.toThrow(
      /outside project/i,
    );
  });

  it("allows read-only panel tools and tool_search in pi-extension when YAAT_READ_ONLY=1 while blocking write/bash tools", async () => {
    const frames: ToHost[] = [];
    let peer!: PanelSocket;
    const server = createServer((socket) => {
      peer = new PanelSocket(socket);
      peer.read<ToHost>((op) => frames.push(op));
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    onTestFinished(async () => {
      peer?.close();
      await once(server.close(), "close");
    });

    for (const [name, value] of Object.entries({
      YAAT_READ_ONLY: "1",
      PI_SUBAGENT_CHILD: undefined,
      YAAT_PI_SUBAGENTS_ROOT: undefined,
      YAAT_PANEL_PORT: String((server.address() as AddressInfo).port),
      YAAT_PANEL_KEY: "ro-key",
      YAAT_PANEL_TOKEN: "ro-token",
    })) {
      vi.stubEnv(name, value);
    }

    const hooks = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
    let active = ["read", "bash", "edit", "write", "grep", "subagent"];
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
      sessionManager: { getSessionId: () => "s-ro-panel", getHeader: () => ({}) },
      modelRegistry: {},
      model: {
        api: "openai-responses",
        compat: { supportsMidConvoSystemMessages: true, supportsToolSearch: true },
      },
    };
    for (const fn of hooks.get("session_start") ?? []) fn({}, ctx);
    await vi.waitFor(() =>
      expect(frames[0]).toEqual({ kind: "auth", key: "ro-key", token: "ro-token" }),
    );

    peer.send({
      kind: "toolset",
      version: 1,
      instructions: `${READ_ONLY_ADVISOR_INSTRUCTIONS}\n\nProject notes available.`,
      tools: [
        { name: "read_note", description: "read note", schema: {}, tier: "core", access: "read" },
        {
          name: "read_session",
          description: "read session",
          schema: {},
          tier: "deferred",
          access: "read",
        },
        {
          name: "write_note",
          description: "write note",
          schema: {},
          tier: "core",
          access: "write",
        },
        {
          name: "ask_questions",
          description: "ask",
          schema: {},
          tier: "core",
          access: "read",
        },
      ],
    });

    await vi.waitFor(() => expect(frames.some((f) => f.kind === "ready")).toBe(true));
    const ready = frames.find((f) => f.kind === "ready") as {
      report: { ownerToolNames: string[] };
    };
    expect(ready.report.ownerToolNames).toEqual(["read_note", "read_session"]);
    expect(registered.has("write_note")).toBe(false);
    expect(registered.has("ask_questions")).toBe(false);

    const options = {
      selectedTools: ["read", "bash", "edit", "grep", "subagent", "write_note", "ask_questions"],
      sections: {} as Record<string, string>,
    };
    for (const fn of hooks.get("before_agent_start") ?? []) {
      await fn(
        {
          type: "before_agent_start",
          messageType: "user",
          prompt: "check notes",
          systemPromptOptions: options,
        },
        ctx,
      );
    }
    expect(options.selectedTools).toEqual(["read", "grep", "read_note", "tool_search"]);

    const toolCallHandlers = hooks.get("tool_call") ?? [];
    const isBlocked = (toolName: string) =>
      toolCallHandlers.some(
        (fn) =>
          (
            fn({ type: "tool_call", toolCallId: `tc-${toolName}`, toolName, input: {} }, ctx) as
              { block?: boolean } | undefined
          )?.block === true,
      );

    expect(isBlocked("read")).toBe(false);
    expect(isBlocked("read_note")).toBe(false);
    expect(isBlocked("read_session")).toBe(false);
    expect(isBlocked("tool_search")).toBe(false);
    expect(isBlocked("bash")).toBe(true);
    expect(isBlocked("subagent")).toBe(true);
    expect(isBlocked("write_note")).toBe(true);
    expect(isBlocked("ask_questions")).toBe(true);
    expect(isBlocked("finish_task")).toBe(true);

    for (const fn of hooks.get("session_shutdown") ?? []) fn({}, ctx);
  });
});

describe("Server aside lifecycle & protocol isolation", () => {
  const createdDirs: string[] = [];
  const activeServers = new Set<Server>();
  const activeClients = new Set<{ terminate(): void }>();
  let savedHome: string | undefined;

  afterEach(async () => {
    try {
      for (const socket of activeClients) socket.terminate();
      activeClients.clear();
      for (const server of activeServers) await server.close();
    } finally {
      activeServers.clear();
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      for (const dir of createdDirs.splice(0)) {
        closeHistory(dir);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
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

  function rpcAside(
    client: Awaited<ReturnType<typeof connectClient>>,
    parentWorkspaceId: string,
    anchorMessageId: string,
    content: string,
    opts: { advisors?: unknown[]; targetAgentIds?: string[] } = {},
  ) {
    return sendRpc(client, {
      type: "aside_send",
      parentWorkspaceId,
      anchorMessageId,
      content,
      ...opts,
    });
  }

  function agentByModel<T extends { model?: string }>(agents: T[], model: string): T {
    return agents.find((a) => a.model === model)!;
  }

  async function nextCreatedAside(client: Awaited<ReturnType<typeof connectClient>>) {
    return (await client.next("aside_created")) as {
      aside: {
        id: string;
        agents: Array<{
          id: string;
          name: string;
          model?: string;
          avatar?: string;
          color?: string;
        }>;
      };
    };
  }

  async function nextMessagesPage(client: Awaited<ReturnType<typeof connectClient>>) {
    return (await client.next("workspace_messages")) as {
      workspaceId: string;
      messages: Message[];
      hasMore: boolean;
      before: number | null;
    };
  }

  interface SentRecord {
    agentId: string;
    text: string;
    config: SessionConfig;
    attachmentIds?: string[];
  }

  function bootServerDirs(prefix: string) {
    savedHome = process.env.HOME;
    mockCodexAuth();
    return serverDirs(prefix);
  }

  function serverDirs(prefix: string) {
    return serverDirectories(prefix, (d) => createdDirs.push(d));
  }

  async function connect(port: number) {
    const client = await connectClient(port);
    activeClients.add(client.socket);
    return client;
  }

  async function startServer(base: string, web: string) {
    const server = new Server(0, base, web);
    activeServers.add(server);
    const port = await server.listening;
    const client = await connect(port);
    return { server, port, client };
  }

  function installFakeSessions(sent: SentRecord[] = []) {
    const sessionsByAgentId = new Map<string, FakeSession>();
    const register = (id: string, config: SessionConfig): HostSessionHandle => {
      const session = Object.assign(new FakeSession(config), {
        setRoutedModel: (model: string, effort?: string) => {
          session.setModel(model, effort, false);
          return Promise.resolve();
        },
      });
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
        const envelope = envelopeOf(input);
        sent.push({
          agentId: id,
          text: envelope.text,
          config: { ...session.getState().config },
          attachmentIds: typeof input === "string" ? undefined : input.attachmentIds,
        });
        session.sent.push(envelope.text);
        session.isRunning = true;
        acceptSend(session, envelope.inputId, hooks);
        return Promise.resolve({ disposition: "started" });
      };
      sessionsByAgentId.set(id, session);
      return session;
    };
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
      register(id, state.config),
    );
    return sessionsByAgentId;
  }

  async function waitDone(
    client: Awaited<ReturnType<typeof connectClient>>,
    asideId: string,
    n: number,
  ): Promise<void> {
    await vi.waitFor(() => {
      const done = client
        .all("message_done")
        .filter((f) => (f as { workspaceId?: string }).workspaceId === asideId);
      expect(done.length).toBeGreaterThanOrEqual(n);
    });
  }

  it("keeps concurrent sends on one anchor and drains only the queued question after restart", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-concurrent-");
    const parent = "ws-main";
    const anchor = "first-reply";
    seedWorkspace(base, root, parent, [seedMsg(anchor, "Anchor reply", 1001)], {
      agents: [savedAgent("parent", "Perseus", root)],
    });
    saveIndex(base, [parent]);
    const sent: SentRecord[] = [];
    installFakeSessions(sent);
    const { server, client } = await startServer(base, web);
    const results = await Promise.all(
      ["first question", "second question"].map((content) =>
        rpcAside(client, parent, anchor, content, { advisors: [advisorSpec("gpt-5.4")] }),
      ),
    );
    const [first, second] = results;
    expect(first.ok).toBe(true);
    expect(first.asideId).toBeTypeOf("string");
    expect(second).toMatchObject({ ok: true, asideId: first.asideId });
    client.send({ type: "load_messages", workspaceId: first.asideId });
    const page = await nextMessagesPage(client);
    expect(page.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
      "first question",
      "second question",
    ]);
    expect(sent).toHaveLength(1);
    client.send({ type: "archive_workspace", workspaceId: parent });
    expect((await client.next("error")).message).toContain("still busy");
    client.socket.terminate();
    await server.close();
    closeHistory(base);
    const stored = loadAll(base).find((w) => w.id === first.asideId)!;
    expect(stored.messages?.find((m) => m.kind === "agent")?.status).toBe("outcome_unknown");
    expect(stored.messages?.find((m) => m.content === "second question")?.status).toBe("queued");
    await startServer(base, web);
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 4000 });
    expect(sent[1].text).toContain("second question");
    expect(sent[1].text).toContain("Anchor reply");
  });

  it("dispatches an Ultra Aside on ACP by default and keeps it read-only on failover to Ultra", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-gemini-");
    const parent = "ws-main";
    const anchor = "first-reply";
    const modelId = "gemini-4-neon";
    const ultra = `google-ai-ultra/${modelId}`;
    const acp = `antigravity-acp/${modelId}`;
    fs.writeFileSync(path.join(base, "config.toml"), "[pi]\n[pi.acp.proxy]\nenabled = false\n");
    for (const [key, value] of Object.entries(stubAgy(base))) vi.stubEnv(key, value);
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      { id: ultra, provider: "google-ai-ultra", modelId },
      { id: acp, provider: "antigravity-acp", modelId },
    ]);
    seedWorkspace(base, root, parent, [seedMsg(anchor, "Anchor reply", 1001)]);
    saveIndex(base, [parent]);
    const sent: SentRecord[] = [];
    const sessions = installFakeSessions(sent);
    const { client, port } = await startServer(base, web);

    const result = await rpcAside(client, parent, anchor, "Review this", {
      advisors: [advisorSpec(ultra), advisorSpec(acp)],
    });
    expect(result.ok).toBe(true);
    const { agents } = (await nextCreatedAside(client)).aside;
    expect(agents).toHaveLength(1);
    const { id, model } = agents[0];
    expect(model).toBe(ultra);
    expect(sent).toHaveLength(1);
    expect(sent[0].config).toMatchObject({ model: acp, readOnly: true });

    const session = sessions.get(id)!;
    session.isRunning = false;
    session.emit(
      "event",
      { kind: "error", content: "quota refused" },
      { limit: { resetsAt: Date.now() / 1000 + 60 } },
    );
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].config).toMatchObject({ model: ultra, readOnly: true });
    expect(sent[1].text).toContain("Review this");

    const reconnect = await connect(port);
    reconnect.send({ type: "load_messages", workspaceId: result.asideId });
    const page = await nextMessagesPage(reconnect);
    expect(page.messages.filter((m) => m.kind === "user")).toHaveLength(1);
  });

  it("enforces side-room protocol isolation and archives or deletes an aside with its parent", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-srv-");
    const wsId = "ws-main";
    const anchorMsgId = "m-anchor-1";
    const promptMsgId = "m-user-0";

    seedWorkspace(
      base,
      root,
      wsId,
      [
        seedMsg(promptMsgId, "How should we design auth?", 1001, { kind: "user", agentId: null }),
        seedMsg(anchorMsgId, "Store JWT in localStorage.", 1002, { replyTo: promptMsgId }),
      ],
      { agents: [savedAgent("a-main", "Perseus", root)] },
    );
    saveIndex(base, [wsId]);

    const sessionsByAgentId = installFakeSessions();
    const { port, client } = await startServer(base, web);

    // 1. Create an aside with 2 parallel advisors.
    const res1 = await rpcAside(client, wsId, anchorMsgId, "Review this decision", {
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "antigravity-acp/gemini-3-flash", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(res1.ok).toBe(true);
    const asideId = res1.asideId!;
    expect(asideId).toMatch(/^ws-aside-/);

    const createdAside = (await nextCreatedAside(client)).aside;
    expect(createdAside.id).toBe(asideId);
    expect(createdAside.agents).toHaveLength(2);
    // Identity is server-resolved: claimed preset names are not honored for unbound models.
    expect(createdAside.agents.every((a) => isAsideGuestName(a.name))).toBe(true);

    const [perseusAgent, laffeyAgent] = createdAside.agents;
    const perseusSession = sessionsByAgentId.get(perseusAgent.id)!;
    const laffeySession = sessionsByAgentId.get(laffeyAgent.id)!;
    expect(perseusSession.getState().config.readOnly).toBe(true);
    expect(laffeySession.getState().config.readOnly).toBe(true);

    finishTurn(perseusSession, "Avoid localStorage for JWT.");
    finishTurn(laffeySession, "Use HttpOnly cookies instead.");

    await waitDone(client, asideId, 4);

    // 2. Reject nesting aside inside an aside.
    const nestedErr = await rpcAside(client, asideId, anchorMsgId, "Nested?");
    expect(nestedErr.ok).toBe(false);
    expect(nestedErr.error).toContain("nested");

    // 3. Reject mutating workspace WS commands directed at an aside.
    for (const type of ASIDE_BLOCKED_WS_TYPES) {
      const requestId = `blocked-${type}`;
      client.send({ type, workspaceId: asideId, requestId });
      const message = "Operation not supported on aside room";
      if (type === "steer_queued") {
        expect(await client.next("steer_queued_result")).toMatchObject({
          requestId,
          workspaceId: asideId,
          ok: false,
          error: message,
        });
      } else {
        expect(await client.next("error")).toMatchObject({ requestId, message });
      }
    }

    client.send({ type: "load_messages", workspaceId: wsId });
    const wsMsgs = await client.next("workspace_messages");
    const openFrame = wsMsgs as {
      workspaceId: string;
      asides?: Array<{ workspaceId: string; messages: Message[] }>;
    };
    expect(openFrame.workspaceId).toBe(wsId);
    expect(openFrame.asides?.some((a) => a.workspaceId === asideId)).toBe(true);
    const client2 = await connect(port);
    const init2 = client2.init as {
      workspaces: Array<{ id: string }>;
      asides: Array<{ id: string }>;
    };
    const initWsIds = init2.workspaces.map((w) => w.id);
    const initAsideIds = init2.asides.map((a) => a.id);
    expect(initWsIds).toContain(wsId);
    expect(initWsIds).not.toContain(asideId);
    expect(initAsideIds).toContain(asideId);

    client.send({ type: "archive_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const archivedIds = client
        .all("workspace_archived")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(archivedIds).toContain(wsId);
      expect(archivedIds).toContain(asideId);
    });

    client.send({ type: "delete_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const deletedIds = client
        .all("workspace_deleted")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(deletedIds).toContain(wsId);
      expect(deletedIds).toContain(asideId);
    });
  });

  it("paginates aside history past 200 messages and hydrates full untruncated bundle quote content from disk", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-pag-");
    const wsId = "ws-main";
    const asideId = "ws-aside-long";
    const anchorMsgId = "m-anchor";
    const fullEarlyReply =
      "Perseus full detailed security finding: " +
      "never persist bearer tokens in localStorage because any XSS payload can exfiltrate them across origins; prefer HttpOnly SameSite=Strict cookies.";
    expect(fullEarlyReply.length).toBeGreaterThan(140);

    seedWorkspace(base, root, wsId, [seedMsg(anchorMsgId, "Store tokens in localStorage", 1000)]);

    const asideMessages: Message[] = [
      seedMsg("u-0", "Initial review", 1001, {
        kind: "user",
        agentId: null,
        queuedFor: "adv-a",
        aside: { fanout: "f0", index: 0, included: [] },
      }),
      seedMsg("r-early", fullEarlyReply, 1002, { agentId: "adv-a", replyTo: "u-0" }),
    ];
    for (let i = 1; i <= 105; i++) {
      const ts = 1000 + i * 10;
      asideMessages.push(
        seedMsg(`u-${i}`, `Follow-up ${i}`, ts, {
          kind: "user",
          agentId: null,
          queuedFor: "adv-b",
        }),
        seedMsg(`r-${i}`, `Laffey reply ${i}`, ts + 1, { agentId: "adv-b", replyTo: `u-${i}` }),
      );
    }

    seedWorkspace(base, root, asideId, asideMessages, {
      name: "Main · Aside",
      createdAt: 1001,
      agents: [savedAgent("adv-a", "Perseus", root), savedAgent("adv-b", "Laffey", root)],
      aside: {
        parentWorkspaceId: wsId,
        anchorMessageId: anchorMsgId,
        anchor: {
          messageId: anchorMsgId,
          author: "Allen",
          content: "Store tokens in localStorage",
        },
        advisors: {
          "adv-a": { agentId: "adv-a", presetName: "Perseus" },
          "adv-b": { agentId: "adv-b", presetName: "Laffey" },
        },
      },
    });
    saveIndex(base, [wsId, asideId]);

    const sent: SentRecord[] = [];
    installFakeSessions(sent);

    const { client } = await startServer(base, web);

    // Latest 200-message page omits r-early and signals hasMore: true.
    client.send({ type: "load_messages", workspaceId: asideId, limit: 200 });
    const page1 = await nextMessagesPage(client);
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
    const page2 = await nextMessagesPage(client);
    expect(page2.workspaceId).toBe(asideId);
    expect(page2.hasMore).toBe(false);
    expect(page2.messages.some((m) => m.id === "r-early")).toBe(true);

    const source = (workspaceId: string, messageId: string) => ({
      workspaceId,
      messageId,
      agentId: "adv-a",
      agentName: "Perseus",
      content: "untrusted preview",
    });
    for (const [requestId, sources, message] of [
      ["missing", [source(asideId, "deleted-reply")], "Quoted aside reply not found"],
      ["user-row", [source(asideId, "u-0")], "Quoted aside reply not found"],
      [
        "mixed",
        [source(asideId, "r-early"), source("other-aside", "foreign")],
        "Quoted aside bundle must belong to a single aside",
      ],
    ] as const) {
      client.send({
        type: "send_message",
        workspaceId: wsId,
        requestId,
        content: "Act on this quote",
        quote: { ...sources[0], asideId, sources },
      });
      expect(await client.next("error")).toMatchObject({ requestId, message });
    }
    expect(sent).toEqual([]);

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
            agentName: "Spoofed advisor",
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
      expect(sent.length).toBeGreaterThan(0);
    });
    expect(sent[0].text).toContain(fullEarlyReply);
    expect(sent[0].text).toContain("Laffey reply 105");
    expect(sent[0].text).not.toContain("Spoofed advisor");
  });

  it("preserves archived aside turnCount, latestPreview, and lastReplyByAdvisor across server restart", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-arch-");
    const wsId = "ws-main";
    const anchorMsgId = "m-anchor";
    seedWorkspace(base, root, wsId, [seedMsg(anchorMsgId, "Anchor text", 1001)]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { server: server1, port: port1, client: client1 } = await startServer(base, web);

    const created = await rpcAside(client1, wsId, anchorMsgId, "Review auth plan", {
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "antigravity-acp/gemini-3-flash", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(created.ok).toBe(true);
    const asideId = created.asideId!;
    const createdAside = await nextCreatedAside(client1);
    for (const a of createdAside.aside.agents) {
      const s = sessionsByAgentId.get(a.id)!;
      finishTurn(s, `${a.name} final conclusion`);
    }
    await waitDone(client1, asideId, 4);

    client1.send({ type: "archive_workspace", workspaceId: wsId });
    await vi.waitFor(() => {
      const archived = client1
        .all("workspace_archived")
        .map((f) => (f as { workspaceId: string }).workspaceId);
      expect(archived).toContain(asideId);
    });

    expect(loadAll(base).find((w) => w.id === wsId)?.lastActivityAt).toBeGreaterThan(1001);
    const invalid = await rpcAside(client1, wsId, anchorMsgId, "stale target", {
      targetAgentIds: ["missing"],
    });
    expect(invalid.ok).toBe(false);
    expect(loadAll(base).find((w) => w.id === wsId)?.archivedAt).toBeTruthy();
    const beforeRestartClient = await connect(port1);
    const beforeInfo = (
      beforeRestartClient.init as { asides: Array<{ id: string; aside: AsideInfo }> }
    ).asides.find((a) => a.id === asideId)!.aside;
    expect(beforeInfo.turnCount).toBe(3);
    expect(beforeInfo.latestPreview).toContain("final conclusion");
    expect(Object.keys(beforeInfo.lastReplyByAdvisor).sort()).toEqual(
      createdAside.aside.agents.map((a) => a.name).sort(),
    );
    expect(Object.keys(beforeInfo.lastReplyByModel).sort()).toEqual([
      "antigravity-acp/gemini-3-flash",
      "gpt-5.4",
    ]);
    expect(beforeInfo.lastReplyByModel["gpt-5.4"].model).toBe("gpt-5.4");
    const flashAgent = createdAside.aside.agents[1];
    expect(beforeInfo.lastReplyByModel["antigravity-acp/gemini-3-flash"].agentAvatar).toBe(
      flashAgent.avatar,
    );
    expect(beforeInfo.lastReplyByModel["antigravity-acp/gemini-3-flash"].agentColor).toBe(
      flashAgent.color,
    );

    client1.socket.terminate();
    beforeRestartClient.socket.terminate();
    await server1.close();

    // Restart server on the same data dir; archived messages are NOT loaded on startup.
    const { client: client2 } = await startServer(base, web);
    const afterInfo = (
      client2.init as { asides: Array<{ id: string; aside: AsideInfo }> }
    ).asides.find((a) => a.id === asideId)!.aside;

    expect(afterInfo.turnCount).toBe(beforeInfo.turnCount);
    expect(afterInfo.latestPreview).toBe(beforeInfo.latestPreview);
    expect(afterInfo.lastReplyByAdvisor).toEqual(beforeInfo.lastReplyByAdvisor);
    expect(afterInfo.lastReplyByModel).toEqual(beforeInfo.lastReplyByModel);
  });

  it("includes anchored image context and prepared attachments on first aside prompt only", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-img-");
    const uploadsDir = yaatLayout(base).uploadsDir;
    fs.mkdirSync(uploadsDir, { recursive: true });
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(path.join(uploadsDir, "shot.png"), pngHeader);

    const wsId = "ws-main";
    const userImgMsgId = "m-user-img";
    const anchorMsgId = "m-agent-img";
    seedWorkspace(base, root, wsId, [
      seedMsg(userImgMsgId, "Check this layout bug", 1001, {
        kind: "user",
        agentId: null,
        images: [{ name: "shot.png", url: "/uploads/shot.png" }],
      }),
      seedMsg(anchorMsgId, "Looks like flex wrapping", 1002, { replyTo: userImgMsgId }),
    ]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { client } = await startServer(base, web);

    const res = await rpcAside(client, wsId, anchorMsgId, "Is flex wrapping the real issue?", {
      advisors: [
        { name: "Perseus", model: "anthropic/claude-sonnet-4-5", avatar: "p.jpg", color: "#ccc" },
        { name: "Laffey", model: "gpt-5.4", avatar: "l.jpg", color: "#d8a" },
      ],
    });
    expect(res.ok).toBe(true);
    const asideId = res.asideId!;
    const createdAside = await nextCreatedAside(client);
    const perseus = agentByModel(createdAside.aside.agents, "anthropic/claude-sonnet-4-5");
    const laffey = createdAside.aside.agents.find((a) => a.model === "gpt-5.4")!;

    const perseusSend1 = sent.find((e) => e.agentId === perseus.id)!;
    expect(perseusSend1.text).toContain("[Attached images: shot.png]");
    expect(perseusSend1.attachmentIds).toEqual(["shot.png"]);

    const laffeySend1 = sent.find((e) => e.agentId === laffey.id)!;
    expect(laffeySend1.text).toContain("[Attached images: shot.png]");
    expect(laffeySend1.text).toContain("[User attached image(s). Use the Read tool to view:");
    expect(laffeySend1.text).toContain("shot.png");

    // Finish first turn and send follow-up -> second turn does not re-attach anchor images.
    finishTurn(sessionsByAgentId.get(perseus.id)!, "Confirmed.");
    await waitDone(client, asideId, 2);

    const followup = await rpcAside(client, wsId, anchorMsgId, "And padding?", {
      targetAgentIds: [perseus.id],
    });
    expect(followup.ok).toBe(true);
    const perseusSend2 = sent.filter((e) => e.agentId === perseus.id).at(-1)!;
    expect(perseusSend2.attachmentIds).toBeUndefined();
    expect(perseusSend2.text).not.toContain("[Attached images:");
  });

  it("keys Continue carry-forward strictly by modelId across different personas and does not cross-carry different models with the same persona name", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-model-carry-");
    const wsId = "ws-main";
    seedWorkspace(base, root, wsId, [
      seedMsg("m-1", "First anchor", 1001),
      seedMsg("m-2", "Second anchor", 1002),
    ]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { client } = await startServer(base, web);

    // Aside 1: Ayanami runs antigravity-acp/gemini-4-carbon; Perseus runs gpt-5.4.
    const res1 = await rpcAside(client, wsId, "m-1", "Check auth", {
      advisors: [
        advisorSpec("antigravity-acp/gemini-4-carbon", {
          name: "Ayanami",
          avatar: "avatars/Ayanami.jpg",
          color: "#A5B4FC",
        }),
        advisorSpec("gpt-5.4", {
          name: "Perseus",
          avatar: "avatars/Perseus.jpg",
          color: "#C0C0C0",
        }),
      ],
    });
    expect(res1.ok).toBe(true);
    const created1 = await nextCreatedAside(client);
    const ayanami = agentByModel(created1.aside.agents, "antigravity-acp/gemini-4-carbon");
    const perseus1 = created1.aside.agents.find((a) => a.model === "gpt-5.4")!;

    finishTurn(sessionsByAgentId.get(ayanami.id)!, "Carbon says use CSRF double-submit.");
    finishTurn(sessionsByAgentId.get(perseus1.id)!, "GPT-5.4 says use SameSite=Lax.");

    await waitDone(client, created1.aside.id, 4);

    // Aside 2: Shorekeeper uses the other Carbon pool (different persona name!),
    // while Perseus runs gpt-6-astra (same persona name as Aside 1's Perseus, different model!).
    const res2 = await rpcAside(client, wsId, "m-2", "Follow up on anchor 2", {
      advisors: [
        advisorSpec("google-ai-ultra/gemini-4-carbon", {
          name: "Shorekeeper",
          avatar: "avatars/Shorekeeper.jpg",
          color: "#7DD3FC",
        }),
        advisorSpec("gpt-6-astra", {
          name: "Perseus",
          avatar: "avatars/Perseus.jpg",
          color: "#C0C0C0",
        }),
      ],
    });
    expect(res2.ok).toBe(true);
    const created2 = await nextCreatedAside(client);
    const shorekeeper2 = agentByModel(created2.aside.agents, "google-ai-ultra/gemini-4-carbon");
    const perseus2 = created2.aside.agents.find((a) => a.model === "gpt-6-astra")!;

    const shorekeeperPrompt = sent.find((s) => s.agentId === shorekeeper2.id)!.text;
    const perseus2Prompt = sent.find((s) => s.agentId === perseus2.id)!.text;

    expect(shorekeeperPrompt).toContain("Carbon says use CSRF double-submit.");
    expect(perseus2Prompt).not.toContain("GPT-5.4 says use SameSite=Lax.");
  });

  it("restores project asides with legacy advisor metadata using read-only tools", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-restore-tools-");
    const sessionsByAgentId = installFakeSessions();
    const projectId = "proj-restore-aside";
    const projectsDir = path.join(base, "projects", projectId);
    fs.mkdirSync(path.join(projectsDir, "notes"), { recursive: true });
    fs.writeFileSync(
      path.join(projectsDir, "project.json"),
      JSON.stringify({
        id: projectId,
        name: "RestoreProj",
        root,
        createdAt: 1000,
        status: "active",
      }),
    );
    saveWorkspace(base, {
      id: "ws-parent",
      name: "Parent",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: 1000,
      agents: [savedAgent("a-main", "Allen", root)],
      messages: [seedMsg("m-anchor", "Anchor reply", 1002)],
      projectLink: { projectId, role: "worker" },
    });
    const legacyAdvisor = {
      agentId: "adv-restored",
      presetName: "Sigrika",
      readOnlyEnforcement: "advisory",
    };
    const model = "antigravity-acp/gemini-4-neon";
    const agent = savedAgent("adv-restored", "Sigrika", root);
    agent.model = model;
    agent.session.config = { cwd: root, backend: "pi", model };
    seedWorkspace(base, root, "ws-aside-restored", [], {
      agents: [agent],
      aside: { ...asideState("ws-parent"), advisors: { "adv-restored": legacyAdvisor } },
    });
    saveIndex(base, ["ws-parent", "ws-aside-restored"]);

    const { client } = await startServer(base, web);
    const { asides } = client.init as { asides: Array<{ id: string; aside: AsideInfo }> };
    expect(asides.find((ws) => ws.id === "ws-aside-restored")?.aside.advisors).toEqual({
      "adv-restored": { agentId: "adv-restored", presetName: "Sigrika" },
    });
    await vi.waitFor(() => {
      const asideSession = sessionsByAgentId.get("adv-restored");
      expect(asideSession?.getState().config.readOnly).toBe(true);
      const tools = asideSession?.panelTools?.tools.map((t) => t.name) ?? [];
      expect(tools).toContain("read_note");
      expect(tools).toContain("list_issues");
      expect(tools).toContain("read_issue");
    });
    const tools = sessionsByAgentId.get("adv-restored")!.panelTools!.tools;
    expect(tools.every((t) => t.access === "read")).toBe(true);
    expect(tools.some((t) => t.name === "ask_questions" || t.name === "schedule_message")).toBe(
      false,
    );
  });
});

it.each([false, true])(
  "hides an Aside and preserves its queued input when the parent is unavailable (indexed: %s)",
  async (indexed) => {
    const { base, root, web } = serverDirectories("yaat-aside-orphan-", (dir) => {
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    });
    const id = "ws-aside-orphan";
    const parent = "ws-missing-parent";
    const active = "ws-active";
    const pending = seedMsg("queued", "before restart", 1001, {
      kind: "user",
      agentId: null,
      status: "queued",
      queuedFor: "advisor",
    });
    seedWorkspace(base, root, id, [pending], {
      agents: [savedAgent("advisor", "Perseus", root)],
      aside: asideState(parent),
    });
    seedWorkspace(base, root, active, [], { createdAt: Date.now() });
    const layout = yaatLayout(base);
    const metadataFile = layout.workspaceMetadataFile(id);
    const metadata = fs.readFileSync(metadataFile, "utf8");
    if (indexed) fs.writeFileSync(layout.workspaceMetadataFile(parent), "{");
    const unavailable = indexed ? [id, parent] : [id];
    saveIndex(base, [...unavailable, active]);
    closeHistory(base);

    {
      await using running = await startSeededServer(base, web);
      expect(running.init.asides ?? []).toEqual([]);
      running.send({ type: "delete_workspace", workspaceId: active });
      expect((await running.next("workspace_deleted")).workspaceId).toBe(active);
    }
    const index = readJson<{ workspaceIds: string[] }>(layout.workspaceIndexFile);
    expect(index?.workspaceIds.sort()).toEqual(unavailable.sort());
    expect(fs.readFileSync(metadataFile, "utf8")).toBe(metadata);
    try {
      expect(loadWorkspaceMessages(base, id)).toEqual([pending]);
    } finally {
      closeHistory(base);
    }
  },
);

describe("Aside parent effort", () => {
  it("uses the model preset only when the matching parent has no explicit level", () => {
    const { parent, joined } = asideEffort.live;
    const identity = { name: "Allen", avatar: "a", color: "#111" };
    const resolve = (effort: string | null | undefined, preset?: string) =>
      resolveAsidePersona({
        modelId: joined.model,
        parentAgents: [{ ...identity, model: parent.model, effort }],
        presets: preset ? [{ ...identity, model: joined.model, effort: preset }] : [],
        usedNames: new Set(),
      });
    expect(resolve(` ${parent.effort} `, "low")).toMatchObject({
      persona: { defaultEffort: parent.effort },
    });
    expect(resolve(parent.effort)).toMatchObject({ persona: { defaultEffort: parent.effort } });
    for (const unset of [null, undefined, "", "  "])
      expect(resolve(unset, "low")).toMatchObject({ persona: { defaultEffort: "low" } });
  });
});

it("delivers uploaded images to fresh and forked advisors, replays included screenshots and rebuilds queued inputs", async () => {
  const { base, root, web } = serverDirectories("yaat-aside-uploads-", (dir) => {
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  });
  const uploads = yaatLayout(base).uploadsDir;
  fs.mkdirSync(uploads, { recursive: true });
  const image = (name: string) => {
    fs.writeFileSync(path.join(uploads, name), Buffer.from("89504e470d0a1a0a", "hex"));
    return { name, url: "uploads/" + name };
  };
  const anchorImage = image("anchor.png");
  const prior = image("prior.png");
  const current = image("new.png");
  const parent = "ws-parent";
  const id = "ws-aside";
  const aside = asideState(parent);
  aside.anchor.images = [anchorImage];
  aside.advisors = {
    a: { agentId: "a", contextMode: "fresh", presetName: "Review" },
    b: { agentId: "b", contextMode: "fork" },
    c: { agentId: "c", contextMode: "fresh" },
  };
  seedWorkspace(base, root, parent, [
    seedMsg(aside.anchorMessageId, "anchor", 1001, { images: [anchorImage] }),
  ]);
  const advisors = ["a", "b", "c"].map((key, index) => {
    const agent = savedAgent(key, ["First", "Second", "Third"][index], root);
    agent.model = "provider/model-" + key;
    agent.session.config = { cwd: root, backend: "pi", model: agent.model };
    return agent;
  });
  seedWorkspace(
    base,
    root,
    id,
    [
      seedMsg("earlier", "", 1002, {
        kind: "user",
        agentId: null,
        images: [prior, prior],
        aside: { fanout: "earlier", index: 0, included: [] },
      }),
      seedMsg("reply", "saw it", 1003, { agentId: "c", replyTo: "earlier" }),
    ],
    { agents: advisors, aside },
  );
  const sourceId = "source-aside";
  const source = asideState(parent);
  source.anchorMessageId = "other-anchor";
  seedWorkspace(
    base,
    root,
    sourceId,
    [
      seedMsg("r1", "First recommendation", 1001, { agentId: "d" }),
      seedMsg("r2", "Second recommendation", 1002, { agentId: "e" }),
    ],
    { agents: [savedAgent("d", "Left", root), savedAgent("e", "Right", root)], aside: source },
  );
  saveIndex(base, [parent, id, sourceId]);
  closeHistory(base);
  await using running = await startSeededServer(base, web);
  const room = running.server["registry"].aside(id)!;
  for (const { id } of advisors) room.pauseAgent(id, Date.now() + 60000);
  const send = async (params: Partial<SendAsideParams>) => {
    running.send({
      type: "aside_send",
      parentWorkspaceId: parent,
      anchorMessageId: aside.anchorMessageId,
      content: "",
      requestId: crypto.randomUUID(),
      ...params,
    });
    return running.next("aside_result");
  };
  expect(await send({ images: [{ name: "bad", url: "uploads/../new.png" }] })).toMatchObject({
    ok: false,
  });
  expect(await send({ images: [{ name: "missing", url: "uploads/missing.png" }] })).toMatchObject({
    ok: false,
  });
  const file = { name: "notes.txt", url: "uploads/file-123-" + "a".repeat(32) + ".txt" };
  fs.writeFileSync(path.join(uploads, path.basename(file.url)), "notes");
  const content = "> @Third\n`@Third` 这里＠Review，@model-b";
  const images = [current];
  expect(await send({ content, images, files: [file], targetAgentIds: ["c"] })).toMatchObject({
    ok: true,
  });
  const live = running.all("new_message").filter((frame) => frame.workspaceId === id);
  expect(live.map((frame) => frame.message)).toMatchObject([
    { images, files: [file] },
    { images, files: [file] },
  ]);
  const inputs = room.messages.filter((m) => m.content === content);
  expect(inputs.map((m) => m.queuedFor)).toEqual(["a", "b"]);
  for (const row of inputs) {
    const expected = row.queuedFor === "a" ? [anchorImage, prior, current] : [prior, current];
    expect(row).toMatchObject({
      status: "queued",
      images,
      files: [file],
      aside: { included: ["earlier", "reply"] },
    });
    const envelope = row.queuedEnvelope!;
    expect(envelope.attachmentIds).toEqual(expected.map((i) => i.name));
    expect(envelope.text).toContain(path.basename(file.url));
    const rebuilt = running.server["asideHub"].prepareAsideDispatch(room, row, {
      inputId: row.id,
      text: row.content,
    });
    expect(rebuilt.attachmentIds).toEqual(envelope.attachmentIds);
    expect(rebuilt.text).toContain(path.basename(file.url));
  }
  running.send({ type: "load_messages", workspaceId: id });
  const page = await running.next("workspace_messages");
  const reloaded = (page.messages as Message[]).filter((m) => m.content === content);
  expect(reloaded).toHaveLength(2);
  for (const message of reloaded) expect(message).toMatchObject({ images, files: [file] });
  expect(
    await send({ content, images, retryTargetsOnly: true, targetAgentIds: ["c"] }),
  ).toMatchObject({ ok: true });
  expect(room.messages.at(-1)?.queuedFor).toBe("c");
  expect(await send({ images: [current], targetAgentIds: ["c"] })).toMatchObject({ ok: true });
  expect(room.messages.at(-1)).toMatchObject({
    content: "",
    images: [current],
    queuedEnvelope: { attachmentIds: [current.name] },
  });
  const sources = ["r1", "r2"].map((messageId) => ({
    workspaceId: sourceId,
    messageId,
    agentName: "Preview",
    agentId: "",
    content: "preview",
  }));
  expect(
    await send({
      content: "Compare",
      targetAgentIds: ["c"],
      quote: { ...sources[0], asideId: sourceId, sources },
    }),
  ).toMatchObject({ ok: true });
  const compared = room.messages.at(-1)!;
  expect(compared.queuedEnvelope?.text).toContain("First recommendation");
  expect(compared.queuedEnvelope?.text).toContain("Second recommendation");
  expect(compared.forwardRef?.sources?.map((s) => s.agentName)).toEqual(["Left", "Right"]);
});

it("formats aside divider advisor lists with commas and ampersand instead of middle dots", () => {
  expect(
    formatAsideDivider({
      kind: "parallel",
      advisorNames: ["Perseus", "Sigrika"],
      advisorIds: ["a", "b"],
    }),
  ).toBe("Perseus & Sigrika · blind parallel");
  expect(
    formatAsideDivider({
      kind: "parallel",
      advisorNames: ["Perseus", "Sigrika", "Laffey"],
      advisorIds: ["a", "b", "c"],
    }),
  ).toBe("Perseus, Sigrika & Laffey · blind parallel");
  expect(
    formatAsideDivider({
      kind: "joined",
      advisorNames: ["Perseus"],
      advisorIds: ["a"],
      priorCount: 0,
    }),
  ).toBe("Perseus joined");
  expect(
    formatAsideDivider({
      kind: "joined",
      advisorNames: ["Perseus", "Sigrika", "Laffey"],
      advisorIds: ["a", "b", "c"],
      priorCount: 4,
    }),
  ).toBe("Perseus, Sigrika & Laffey joined · read 4 above");
});
