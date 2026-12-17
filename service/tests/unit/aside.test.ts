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
  isAsideGuestName,
  resolveAsidePersona,
  type AsideInfo,
  type AsideState,
} from "../../../shared/aside";
import { Server } from "../../src/server/server";
import { AsideHub } from "../../src/server/aside-hub";
import { WorkspaceHub } from "../../src/server/workspace-hub";
import { HistoryService } from "../../src/workspace/history-service";
import { ProjectManager } from "../../src/project/manager";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { WsMessageRouter } from "../../src/server/ws-router";
import * as codex from "../../src/session/codex";
import { CodexSession } from "../../src/session/codex";
import type { RpcMessage, Transport } from "../../src/session/codex-rpc";
import type { HostSessionHandle } from "../../src/session/handle";
import { LocalHost } from "../../src/session/host";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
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
import { HistoryResidency } from "../../src/workspace/history-residency";
import {
  closeHistory,
  historyFile,
  historyIndexFile,
  loadAll,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { Message } from "../../src/workspace/types";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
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

// Unified aside test harness: one parameterized family/hub/router builder
// set for every aside describe block below.
const asideHubLinks = new WeakMap<
  WorkspaceRegistry,
  { registry?: WorkspaceRegistry; hub?: AsideHub }
>();

function asideState(parentId: string): AsideState {
  return {
    parentWorkspaceId: parentId,
    anchorMessageId: "m-anchor",
    anchor: { messageId: "m-anchor", author: "Agent", content: "anchor" },
    advisors: {},
  };
}

interface FamilyOptions {
  catalog?: () => Array<{ id: string; effortLevels?: string[] }>;
  autoSend?: boolean;
  model?: string;
  anchors?: string[];
  withLaffey?: boolean;
  callbacks?: Partial<WorkspaceCallbacks>;
}

function idleResidency() {
  return {
    load: () => true,
    schedule: vi.fn(),
    flush: vi.fn(),
    saveIndex: vi.fn(),
    cancel: vi.fn(),
    removeState: vi.fn(),
    remove: vi.fn(),
  };
}

function makeFamily(opts: FamilyOptions = {}) {
  const host = new FakeHost();
  const sessions = new Map<string, FakeSession>();
  const register = (id: string, config: SessionConfig): HostSessionHandle => {
    const session = new FakeSession(config);
    const record = session as unknown as { envelopes: PromptEnvelope[] };
    record.envelopes = [];
    if (opts.autoSend) {
      (session as unknown as HostSessionHandle).send = (
        input: string | PromptEnvelope,
        hooks?: SendHooks,
      ): Promise<SendReceipt> => {
        const envelope = envelopeOf(input);
        record.envelopes.push(envelope);
        session.sent.push(envelope.text);
        session.isRunning = true;
        acceptSend(session, envelope.inputId, hooks);
        return Promise.resolve({ disposition: "started" });
      };
    }
    sessions.set(id, session);
    return session;
  };
  host.createSession = register;
  host.restoreSession = (id: string, state: { config: SessionConfig }) =>
    register(id, state.config);
  const hosts = workspaceRegistry(host);
  const model = opts.model ?? "gpt-5.4";
  const baseCallbacks = {
    ...workspaceCallbacks,
    ...(opts.catalog ? { modelOptions: () => opts.catalog!() as never } : {}),
    ...opts.callbacks,
  };
  const doneFrames: unknown[][] = [];
  const link: { registry?: WorkspaceRegistry; hub?: AsideHub } = {};
  const parent = new Workspace("ws-parent", "Main", "proj", host.id, "/tmp", hosts, {
    ...baseCallbacks,
  });
  const aside = new Workspace(
    "ws-aside-1",
    "Aside",
    "proj",
    host.id,
    "/tmp",
    hosts,
    {
      ...baseCallbacks,
      onMessageDone: (...args: unknown[]) => {
        doneFrames.push(args);
        opts.callbacks?.onMessageDone?.(
          ...(args as unknown as Parameters<WorkspaceCallbacks["onMessageDone"]>),
        );
      },
      prepareAsideDispatch: (wsId: string, msg: Message, envelope: PromptEnvelope) => {
        const target = link.registry?.aside(wsId);
        return target && link.hub ? link.hub.prepareAsideDispatch(target, msg, envelope) : envelope;
      },
    },
    undefined,
    undefined,
    asideState(parent.id),
  );
  const addAdvisor = (
    ws: Workspace,
    name: string,
    agentModel: string,
    avatar: string,
    color: string,
    effort?: string,
  ) =>
    ws.addAgent(
      name,
      agentModel,
      avatar,
      color,
      { backend: "codex", ...(effort ? { effort } : {}) } as never,
      { announce: false },
    );
  const parentAgent = addAdvisor(
    parent,
    "Main",
    model,
    "a",
    "#111",
    opts.autoSend ? "low" : undefined,
  );
  const laffeyParent = opts.withLaffey
    ? addAdvisor(parent, "Laffey", "gpt-6.2-astra", "l", "#333", "low")
    : undefined;
  const advisor = addAdvisor(aside, "Perseus", model, "p", "#222", "low");
  (opts.anchors ?? []).forEach((id, i) =>
    parent.messages.push(
      testMsg(id, id === "m-anchor-2" ? "anchor two" : "anchor", i + 1, {
        agentId: parentAgent.id,
      }),
    ),
  );
  const registry = new WorkspaceRegistry();
  registry.add(parent);
  registry.add(aside);
  link.registry = registry;
  asideHubLinks.set(registry, link);
  return {
    host,
    hosts,
    sessions,
    parent,
    aside,
    parentAgent,
    laffeyParent,
    advisor,
    registry,
    doneFrames,
  };
}

const family5Options = {
  autoSend: true,
  withLaffey: true,
  model: "gpt-5.5",
  anchors: ["m-anchor", "m-anchor-2"],
} satisfies FamilyOptions;

function makeWorkspaceHub(
  registry: WorkspaceRegistry,
  asideHub?: AsideHub,
  residencyOverride?: unknown,
) {
  const broadcastUI = vi.fn<(frame: unknown) => void>();
  const broadcastAgentUpdated = vi.fn<(workspaceId: string, agent: unknown) => void>();
  const quotaRefresh = vi.fn();
  const requestPrRefresh = vi.fn();
  const workerIdle = vi.fn();
  const hub = new WorkspaceHub({
    baseDir: "/tmp",
    uploadsDir: "/tmp",
    registry,
    ...(asideHub ? { asideHub: () => asideHub } : {}),
    config: () => ({ workspace: { archive_after_days: 1 } }) as never,
    hostRegistry: workspaceRegistry(new FakeHost()),
    residency: (residencyOverride ?? idleResidency()) as never,
    transcript: {
      callbacks: () => ({ onNewMessage: vi.fn(), onStreamEvent: vi.fn(), onMessageDone: vi.fn() }),
    } as never,
    schedules: { list: () => [], invalidate: vi.fn() } as never,
    git: { requestPrRefresh, cached: () => undefined } as never,
    catalog: { models: [], refresh: vi.fn() } as never,
    cues: {} as never,
    wsHub: { broadcastUI, broadcastAgentUpdated, size: 1 } as never,
    quotaService: {
      providerForModel: () => "openai",
      refresh: quotaRefresh,
      state: () => ({}),
    } as never,
    retries: {} as never,
    projects: () =>
      ({
        get: () => undefined,
        workerIdle,
        showAwaiting: vi.fn(),
        awaitsUser: () => false,
        list: () => [],
        issueSets: () => [],
        toolsFor: () => ({}),
      }) as never,
    dispatchAllowed: () => true,
    isRestored: () => true,
    isRecoveryReady: () => true,
    observeDeployActivity: vi.fn(),
    track: (work: Promise<unknown>) => work,
  } as never);
  return { hub, broadcastUI, broadcastAgentUpdated, quotaRefresh, requestPrRefresh, workerIdle };
}

function makeAsideHub(
  registry: WorkspaceRegistry,
  hosts: ReturnType<typeof workspaceRegistry>,
  overrides: Record<string, unknown> = {},
) {
  const broadcastUI = vi.fn<(frame: unknown) => void>();
  const cancelRetries = vi.fn<(w: Workspace) => void>();
  const clearRuntimeCaches = vi.fn<(w: Workspace) => void>();
  const residency = idleResidency();
  const link = asideHubLinks.get(registry) ?? { registry };
  asideHubLinks.set(registry, link);
  const hub = new AsideHub({
    baseDir: "/tmp",
    uploadsDir: "/tmp",
    registry,
    config: () => ({ presets: [] }),
    piConfig: () => ({}),
    models: () => [
      { id: "gpt-5.4", label: "gpt 5.4", backend: "codex" },
      { id: "gpt-5.5", label: "gpt 5.5", backend: "codex" },
    ],
    hostRegistry: hosts,
    residency: residency as never,
    wsHub: { broadcastUI } as never,
    isProjectSealed: () => false,
    toolsFor: () => ({}) as never,
    makeCallbacks: () => ({
      ...workspaceCallbacks,
      prepareAsideDispatch: (wsId: string, msg: Message, envelope: PromptEnvelope) => {
        const target = registry.aside(wsId);
        return target && link.hub ? link.hub.prepareAsideDispatch(target, msg, envelope) : envelope;
      },
    }),
    listInfo: (w: Workspace) => w.getInfo(false),
    unarchiveWorkspace: () => true,
    onPromotedAgentAdded: vi.fn(),
    cancelRetries,
    clearRuntimeCaches,
    ...overrides,
  } as never);
  link.hub = hub;
  return { hub, broadcastUI, cancelRetries, clearRuntimeCaches, residency };
}

function hubFamily(overrides: Record<string, unknown> = {}) {
  const family = makeFamily(family5Options);
  const { hub } = makeAsideHub(family.registry, family.hosts, overrides);
  return { family, hub };
}

function makeRouter(
  registry: WorkspaceRegistry,
  isSealed: () => boolean = () => false,
  asideHub?: unknown,
) {
  const sendJson = vi.fn<(ws: unknown, frame: unknown) => void>();
  const sendError = vi.fn<(ws: unknown, message: string) => void>();
  const broadcastError = vi.fn();
  const broadcastUI = vi.fn<(frame: unknown) => void>();
  const flush = vi.fn();
  const archive = vi.fn();
  const router = new WsMessageRouter({
    uploadsDir: "/tmp",
    registry,
    ...(asideHub ? { asideHub: asideHub as never } : {}),
    wsHub: {
      sendJson,
      sendError,
      broadcastError,
      broadcastUI,
      broadcastMessageRemoved: vi.fn(),
    } as never,
    workspaceHub: {
      isProjectSealed: isSealed,
      listInfo: (w: Workspace) => w.getInfo(false),
      archive,
      wakeDueSchedules: vi.fn(),
    } as never,
    schedules: { invalidate: vi.fn() } as never,
    residency: { flush, schedule: vi.fn() } as never,
    projects: { leadAgentsChanged: vi.fn() } as never,
    dispatchAllowed: () => true,
    track: (work: Promise<unknown>) => work,
  } as never);
  const results = () =>
    sendJson.mock.calls.map(
      ([, frame]) =>
        frame as {
          type?: string;
          workspaceId?: string;
          agentId?: string;
          effort?: string;
          requestId?: string;
          ok?: boolean;
          error?: string;
        },
    );
  return { router, sendJson, sendError, broadcastError, broadcastUI, flush, archive, results };
}

function makeAsideRouter(registry: WorkspaceRegistry, asideHub: unknown) {
  const { router, sendJson } = makeRouter(registry, () => false, asideHub);
  return { router, sendJson };
}

// Shared compact helpers for the aside suites below: envelope acceptance,
// finished turns, aside sends, advisor specs, gated sessions, anchored
// images, and prior-aside fixtures. Each helper preserves the exact
// behavior previously spelled out inline at every call site.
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

function findUserMessage(aside: Workspace, content: string) {
  return aside.messages.find((m) => m.kind === "user" && m.content === content);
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

function sendAside(hub: AsideHub, content: string, opts: Partial<SendAsideParams> = {}) {
  return hub.sendAside({
    parentWorkspaceId: "ws-parent",
    anchorMessageId: "m-anchor",
    content,
    ...opts,
  });
}

function advisorSpec(model: string, extra: Partial<AdvisorSpec> = {}): AdvisorSpec {
  return { name: "Claimed", model, avatar: "c", color: "#000", ...extra };
}

function piModels(...ids: string[]) {
  return ids.map((id) => ({ id, label: id, backend: "pi" as const }));
}

function armGatedSession(
  session: FakeSession,
  opts: { collect?: boolean; gateEvery?: boolean } = {},
) {
  const envelopes: PromptEnvelope[] = [];
  let release: (() => void) | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let calls = 0;
  (session as unknown as HostSessionHandle).send = async (
    input: string | PromptEnvelope,
    hooks?: SendHooks,
  ) => {
    calls += 1;
    const envelope = envelopeOf(input);
    if (opts.collect !== false) envelopes.push(envelope);
    session.isRunning = true;
    acceptSend(session, envelope.inputId, hooks);
    if (opts.gateEvery || calls === 1) {
      markStarted();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return { disposition: "started" };
  };
  return {
    envelopes,
    started,
    releaseFirst: () => release?.(),
  };
}

const tempDir = testDirectory;

function attachAnchorImage(aside: Workspace, content = "png-ok", name = "anchor.png"): string {
  const uploads = tempDir("yaat-aside-uploads-");
  fs.writeFileSync(path.join(uploads, name), content);
  aside.aside!.anchor.images = [{ name, url: `/files/${name}` }];
  return uploads;
}

function mockPrepareAttachments(
  session: unknown,
  corrupt?: (img: { path: string; name: string }) => boolean,
): void {
  (session as { prepareAttachments: unknown }).prepareAttachments = (
    images: Array<{ path: string; name: string }>,
  ) => {
    for (const img of images) {
      if (corrupt?.(img)) throw new Error(`Invalid attachment image MIME: ${img.name}`);
    }
    return {
      attachmentIds: images.map((i) => path.basename(i.path)),
      promptPrefix: "[attached]\n",
    };
  };
}

function makePriorAside(
  family: ReturnType<typeof makeFamily>,
  opts: {
    id?: string;
    agentName?: string;
    model?: string;
    avatar?: string;
    color?: string;
    conclusion?: string;
    withMessages?: boolean;
    anchorId?: string;
  } = {},
) {
  const priorAside = new Workspace(
    opts.id ?? "ws-aside-prior",
    "Prior aside",
    "proj",
    family.host.id,
    "/tmp",
    family.hosts,
    { ...workspaceCallbacks },
    undefined,
    undefined,
    {
      parentWorkspaceId: family.parent.id,
      anchorMessageId: opts.anchorId ?? "m-anchor-0",
      anchor: {
        messageId: opts.anchorId ?? "m-anchor-0",
        author: "Agent",
        content: "old anchor",
      },
      advisors: {},
    },
  );
  const priorAdvisor = priorAside.addAgent(
    opts.agentName ?? "Perseus",
    opts.model ?? "gpt-5.5",
    opts.avatar ?? "p",
    opts.color ?? "#222",
    { backend: "codex" },
    { announce: false },
  );
  if (opts.withMessages !== false) {
    priorAside.messages.push(
      {
        id: "prior-u",
        kind: "user",
        agentId: null,
        content: "old question",
        timestamp: 1,
        status: "done",
      },
      {
        id: "prior-r",
        kind: "agent",
        agentId: priorAdvisor.id,
        replyTo: "prior-u",
        content: opts.conclusion ?? "Prior aside conclusion text",
        timestamp: 2,
        status: "done",
      },
    );
  }
  family.registry.add(priorAside);
  return { priorAside, priorAdvisor };
}

function carryFromPrior(aside: Workspace, advisorId: string, priorAsideId: string): void {
  aside.aside!.advisors[advisorId] = {
    agentId: advisorId,
    presetName: "Perseus",
    carriedFromAsideId: priorAsideId,
    carriedFromMessageId: "prior-r",
    carriedTimestamp: 2,
  };
}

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

  it("scopes ProjectManager.toolsFor(aside) by project vs isolated vs standalone parent", () => {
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
    const localInstrPath = path.join(dir, "projects", project.id, "INSTRUCTIONS.md");
    fs.writeFileSync(localInstrPath, "SECRET_LOCAL_INSTRUCTIONS");

    const makeParentAndAside = (
      idSuffix: string,
      projectLink?: Workspace["projectLink"],
    ): Workspace => {
      const parent = new Workspace(
        `ws-parent-${idSuffix}`,
        "Parent",
        "proj",
        host.id,
        dir,
        hosts,
        workspaceCallbacks,
      );
      parent.projectLink = projectLink;
      byId.set(parent.id, parent);
      const aside = new Workspace(
        `ws-aside-${idSuffix}`,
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
      byId.set(aside.id, aside);
      return aside;
    };

    const projectAside = makeParentAndAside("proj", { projectId: project.id, role: "worker" });
    const projSet = manager.toolsFor(projectAside);
    const coreNames = projSet.tools.filter((t) => t.tier === "core").map((t) => t.name);
    const deferredNames = projSet.tools.filter((t) => t.tier === "deferred").map((t) => t.name);
    expect(new Set(coreNames)).toEqual(
      new Set(["read_note", "list_issues", "read_issue", "read_board", "project_status"]),
    );
    expect(new Set(deferredNames)).toEqual(
      new Set(["read_session", "search_history", "read_entry", "query_history"]),
    );
    expect(projSet.tools.every((t) => t.access === "read")).toBe(true);
    expect(projSet.tools.some((t) => t.name === "ask_questions")).toBe(false);
    expect(projSet.tools.some((t) => t.name === "schedule_message")).toBe(false);
    expect(projSet.instructions).not.toContain("SECRET_LOCAL_INSTRUCTIONS");

    const isolatedAside = makeParentAndAside("iso", {
      projectId: project.id,
      role: "worker",
      isolated: true,
    });
    const isoSet = manager.toolsFor(isolatedAside);
    expect(isoSet.tools).toEqual([]);
    expect(isoSet.instructions).not.toContain("SECRET_LOCAL_INSTRUCTIONS");

    const standaloneAside = makeParentAndAside("standalone", undefined);
    const standaloneSet = manager.toolsFor(standaloneAside);
    expect(standaloneSet.tools).toEqual([]);

    // Project deletion revokes child aside tools and blocks stale tool calls.
    const asideAgentInfo = projectAside.addAgent("Sigrika", "gpt-5.4", "s", "#111", {
      backend: "pi",
      readOnly: true,
    });
    const setPanelTools = vi.fn();
    projectAside.agents.get(asideAgentInfo.id)!.session.setPanelTools = setPanelTools;
    const staleReadSession = projSet.tools.find((t) => t.name === "read_session")!;
    manager.delete(project.id);
    expect(setPanelTools).toHaveBeenCalledWith(expect.objectContaining({ tools: [] }));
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

describe("Workspace handoff and bundle quote", () => {
  function makeHandoffWs(
    opts: {
      turnCount?: number;
      callbacks?: WorkspaceCallbacks;
      name?: string;
      avatar?: string;
      color?: string;
      handoff?: boolean;
    } = {},
  ) {
    const callbacks = opts.callbacks ?? workspaceCallbacks;
    const dir = testDirectory("yaat-aside-handoff-");
    const host = new FakeHost();
    const ws = new Workspace(
      "ws-1",
      "Main",
      "proj",
      host.id,
      dir,
      workspaceRegistry(host),
      callbacks,
    );
    const agent = ws.addAgent(
      opts.name ?? "Perseus",
      "gpt-5.4",
      opts.avatar ?? "p.jpg",
      opts.color ?? "#ccc",
      { backend: "codex" },
      opts.handoff === false
        ? undefined
        : {
            announceText: "Perseus joined · from aside",
            handoff: {
              asideId: "ws-aside-1",
              text: "Aside summary",
              turnCount: opts.turnCount ?? 2,
            },
          },
    );
    return { ws, agent, entry: ws.agents.get(agent.id)! };
  }

  it("sends handoff seed once when a 2nd message queues before 1st write-claim and never double-prepends on retry", async () => {
    const { ws, agent, entry } = makeHandoffWs({ turnCount: 2 });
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
      acceptSend(session, inputId, hooks);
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

    expect(sentInputs[0].match(/Aside summary/g)).toHaveLength(1);
    expect(sentInputs[0]).toContain("First message");
    expect(sentInputs[1]).toBe("Second message");
    expect(entry.info.handoff).toBeUndefined();
  });

  it("keeps handoff seed for 2nd message when 1st message is rejected before write-claim", async () => {
    const { ws, agent, entry } = makeHandoffWs({ turnCount: 3 });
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
      acceptSend(session, inputId, hooks);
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
    expect(sentInputs[0]).toContain("Aside summary");
    expect(sentInputs[0]).toContain("Second message");
    expect(entry.info.handoff).toBeUndefined();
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
    vi.spyOn(console, "log").mockImplementation(() => {});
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

  it("puts concurrent sends for one anchor in a single conversation", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-concurrent-");
    const parent = "ws-main";
    const anchor = "first-reply";
    seedWorkspace(base, root, parent, [seedMsg(anchor, "Anchor reply", 1001)], {
      agents: [savedAgent("parent", "Perseus", root)],
    });
    saveIndex(base, [parent]);
    installFakeSessions();
    const { client } = await startServer(base, web);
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

  it("supports parallel fanout, mid-aside invite, carry-forward, atomic open_workspace, ws-router guards, promote, and cascade archive/delete", async () => {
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
        seedMsg("m-anchor-2", "Second main reply.", 1003, { replyTo: promptMsgId }),
      ],
      { agents: [savedAgent("a-main", "Perseus", root)] },
    );
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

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
    const errBefore = client.all("error").length;
    client.send({ type: "send_message", workspaceId: asideId, content: "direct send" });
    await vi.waitFor(() => {
      expect(client.all("error").length).toBeGreaterThan(errBefore);
    });

    // 4. Mid-aside invite adds Shorekeeper with a "joined" divider & prior turns.
    const resInvite = await sendRpc(client, {
      type: "aside_invite",
      asideId,
      advisor: {
        name: "Shorekeeper",
        model: "antigravity-acp/gemini-3-pro",
        avatar: "avatars/Shorekeeper.jpg",
        color: "#7DD3FC",
      },
    });
    expect(resInvite.ok).toBe(true);
    const resJoin = await rpcAside(client, wsId, anchorMsgId, "@Shorekeeper please weigh in");
    expect(resJoin.ok).toBe(true);
    const shorekeeperPrompt = sent.at(-1)!.text;
    expect(shorekeeperPrompt).toContain(`Avoid localStorage for JWT.`);
    expect(shorekeeperPrompt).toContain(`Use HttpOnly cookies instead.`);

    const shorekeeperEntry = [...sessionsByAgentId.entries()].find(
      ([id]) => id !== perseusAgent.id && id !== laffeyAgent.id && id !== "a-main",
    )!;
    finishTurn(shorekeeperEntry[1], "Agreed with both.");
    await waitDone(client, asideId, 6);

    // 5. Carry-forward on a second aside for Perseus (carryForward default true) vs Laffey (carryForward: false).
    const res2 = await rpcAside(client, wsId, "m-anchor-2", "Check second reply", {
      advisors: [
        { name: "Perseus", model: "gpt-5.4", avatar: "p.jpg", color: "#ccc" },
        {
          name: "Laffey",
          model: "antigravity-acp/gemini-3-flash",
          avatar: "l.jpg",
          color: "#d8a",
          carryForward: false,
        },
      ],
    });
    expect(res2.ok).toBe(true);
    const lastTwo = sent.slice(-2);
    expect(lastTwo[0].text).toContain("Avoid localStorage for JWT.");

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
    const client2 = await connect(port);
    const init2 = client2.init as {
      workspaces: Array<{ id: string }>;
      asides: Array<{ id: string }>;
    };
    const initWsIds = init2.workspaces.map((w) => w.id);
    const initAsideIds = init2.asides.map((a) => a.id);
    expect(initWsIds).toContain(wsId);
    expect(initWsIds).not.toContain(asideId);
    expect(initWsIds).not.toContain(res2.asideId!);
    expect(initAsideIds).toContain(asideId);
    expect(initAsideIds).toContain(res2.asideId!);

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

    // 8. Promote the first advisor from aside1 into parent and freeze aside1.
    const promoteRes = await sendRpc(client, {
      type: "aside_promote",
      asideId,
      agentId: perseusAgent.id,
    });
    expect(promoteRes.ok).toBe(true);
    expect(promoteRes.newAgentName).toBe(perseusAgent.name);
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
    finishTurn(promotedSession, "Done.");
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

    const frozenSend = await rpcAside(client, wsId, anchorMsgId, "Can we keep chatting?");
    expect(frozenSend.ok).toBe(false);
    expect(frozenSend.error).toContain("frozen");

    // Finish any still-running advisor turns: archiving now refuses a busy family.
    for (const s of sessionsByAgentId.values()) {
      if (!s.isRunning) continue;
      finishTurn(s, "Wrapped up.");
    }
    await waitDone(client, res2.asideId!, 4);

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

  it("allocates disjoint guest personas for picked models, carries forward across asides, and routes participant aliases and multi-word names", async () => {
    const { base, root, web } = bootServerDirs("yaat-aside-mention-model-");
    const presetToml = (
      name: string,
      avatar: string,
      color: string,
      model: string,
      effort?: string,
    ) =>
      `[[agent_presets]]\nname = "${name}"\navatar = "${avatar}"\ncolor = "${color}"\nmodel = "${model}"${effort ? `\neffort = "${effort}"` : ""}`;
    fs.writeFileSync(
      path.join(base, "config.toml"),
      `[pi]\n\n${presetToml("ProReviewer", "avatars/Perseus.jpg", "#AABBCC", "antigravity-acp/gemini-3-pro", "high")}\n\n${presetToml("Code Reviewer", "avatars/Laffey.jpg", "#D8A0D8", "antigravity-acp/gemini-4-hydrogen")}\n`,
    );

    for (const [key, value] of Object.entries(stubAgy(base))) vi.stubEnv(key, value);
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      ...["gemini-4-carbon", "gemini-4-hydrogen", "gemini-3-pro"].map((modelId) => ({
        id: `antigravity-acp/${modelId}`,
        provider: "antigravity-acp",
        modelId,
      })),
      {
        id: "google-ai-ultra/gemini-4-carbon",
        provider: "google-ai-ultra",
        modelId: "gemini-4-carbon",
      },
    ]);

    const wsId = "ws-main";
    seedWorkspace(base, root, wsId, [
      seedMsg("m-1", "Anchor 1", 1001),
      seedMsg("m-2", "Anchor 2", 1002),
    ]);
    saveIndex(base, [wsId]);

    const sent: SentRecord[] = [];
    const sessionsByAgentId = installFakeSessions(sent);

    const { client } = await startServer(base, web);

    // 1. Picked unmapped model gets a disjoint guest persona (never stealing bound presets).
    const res1 = await rpcAside(client, wsId, "m-1", "please inspect this", {
      advisors: [
        { name: "Carbon", model: "antigravity-acp/gemini-4-carbon", avatar: "c", color: "#111" },
      ],
    });
    expect(res1.ok).toBe(true);
    const created1 = await nextCreatedAside(client);
    expect(created1.aside.agents).toHaveLength(1);
    const carbonAdvisor = created1.aside.agents[0];
    expect(carbonAdvisor.model).toBe("antigravity-acp/gemini-4-carbon");
    expect(isAsideGuestName(carbonAdvisor.name)).toBe(true);
    expect(carbonAdvisor.name).not.toBe("ProReviewer");
    expect(carbonAdvisor.name).not.toBe("Code Reviewer");

    finishTurn(sessionsByAgentId.get(carbonAdvisor.id)!, "Carbon inspection result.");
    await waitDone(client, created1.aside.id, 2);

    // 2. Unjoined @gemini-4-hydrogen / @pro do NOT auto-add; they stay plain text and route to the seated advisor.
    const sentBefore = sent.length;
    const resUnjoined = await rpcAside(client, wsId, "m-1", "@gemini-4-hydrogen compare with @pro");
    expect(resUnjoined.ok).toBe(true);
    expect(sent.length).toBe(sentBefore + 1);
    expect(sent.at(-1)!.agentId).toBe(carbonAdvisor.id);
    finishTurn(sessionsByAgentId.get(carbonAdvisor.id)!, "Still just me.");
    await waitDone(client, created1.aside.id, 4);

    // 3. New aside picking gemini-4-carbon and gemini-4-hydrogen reuses prior guest persona + carries forward,
    // and multi-word participant @Code Reviewer routes strictly to Code Reviewer without truncating at the space.
    const res2 = await rpcAside(client, wsId, "m-2", "@Code Reviewer please double check this", {
      advisors: [
        { name: "Carbon", model: "antigravity-acp/gemini-4-carbon", avatar: "c", color: "#111" },
        {
          name: "Code Reviewer",
          model: "antigravity-acp/gemini-4-hydrogen",
          avatar: "avatars/Laffey.jpg",
          color: "#D8A0D8",
        },
      ],
    });
    expect(res2.ok).toBe(true);
    const created2 = await nextCreatedAside(client);
    const carbonAdvisor2 = agentByModel(created2.aside.agents, "antigravity-acp/gemini-4-carbon");
    const multiWordAdvisor = created2.aside.agents.find((a) => a.name === "Code Reviewer")!;
    expect(carbonAdvisor2.name).toBe(carbonAdvisor.name);
    expect(multiWordAdvisor).toBeDefined();
    expect(multiWordAdvisor.model).toBe("antigravity-acp/gemini-4-hydrogen");
    // Only @Code Reviewer received the turn; @carbon alias routes to carbonAdvisor2 on follow-up with carry-forward.
    expect(sent.some((p) => p.agentId === multiWordAdvisor.id)).toBe(true);
    expect(sent.some((p) => p.agentId === carbonAdvisor2.id)).toBe(false);

    const resCarbonAlias = await rpcAside(client, wsId, "m-2", "@carbon check anchor 2");
    expect(resCarbonAlias.ok).toBe(true);
    const prompt2 = sent.find((p) => p.agentId === carbonAdvisor2.id)!.text;
    expect(prompt2).toContain("Still just me.");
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

describe("Aside family lifecycle", () => {
  it("project archive and host archiveWorkspace refuse while a child aside is streaming", () => {
    const { parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    aside.messages.push(
      testMsg("m-stream", "working", 2, { agentId: advisor.id, status: "streaming" }),
    );
    expect(parent.isIdle).toBe(true);
    expect(aside.isIdle).toBe(false);
    const { hub } = makeWorkspaceHub(registry);
    expect(hub.projectHost().archiveWorkspace(parent)).toBe(false);
    expect(parent.archivedAt).toBeNull();
    expect(aside.isIdle).toBe(false);

    const dir = tempDir("yaat-aside-project-archive-");
    const manager = new ProjectManager(dir, {
      workspaces: () => [parent],
      workspace: (id: string) => (id === parent.id ? parent : undefined),
      isFamilyIdle: (w: Workspace) => registry.familyIdle(w),
      archiveWorkspace: () => false,
    } as never);
    onTestFinished(() => manager.close());
    const project = manager["store"].create("P", "/tmp/repo");
    parent.projectLink = { projectId: project.id, role: "worker" };
    expect(() => manager.setArchived(project.id, true)).toThrow(/Still busy/);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
  });

  it("persists parent lastActivityAt refreshed by an aside turn across reopen", async () => {
    const { hosts, parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    const dir = tempDir("yaat-aside-activity-");
    const residency = new HistoryResidency(dir, registry, () => {});
    const { hub } = makeWorkspaceHub(registry, undefined, residency);
    const twoDaysAgo = Date.now() - 2 * 86400_000;
    parent.createdAt = twoDaysAgo;
    parent.lastActivityAt = twoDaysAgo;
    aside.lastActivityAt = Date.now() - 1000;
    residency.flush(parent.id, true);
    residency.saveIndex();
    hub.makeCallbacks(aside.id).onAgentIdle!(aside.id, advisor.id);
    await vi.waitFor(
      () => {
        const saved = loadAll(dir).find((w) => w.id === parent.id);
        expect(saved?.lastActivityAt).toBeGreaterThan(twoDaysAgo + 86400_000);
      },
      { timeout: 4000, interval: 50 },
    );
    await residency.close();
    const reopened = Workspace.fromState(
      loadAll(dir).find((w) => w.id === parent.id)!,
      hosts,
      { ...workspaceCallbacks },
    );
    expect(reopened.lastActivityAt).toBeGreaterThan(twoDaysAgo + 86400_000);
    const freshRegistry = new WorkspaceRegistry();
    freshRegistry.add(reopened);
    const freshResidency = new HistoryResidency(dir, freshRegistry, () => {});
    const swept: Workspace[] = [];
    freshResidency.sweepArchives(1, (ws) => swept.push(ws));
    expect(swept).toEqual([]);
    await freshResidency.close();
  });

  it("strips legacy collapsed from restored aside state on save", () => {
    const { host, hosts, parent } = makeFamily({ anchors: ["m-anchor"] });
    const legacy = { ...asideState(parent.id), collapsed: true };
    const restored = new Workspace(
      "ws-aside-legacy",
      "Aside",
      "proj",
      host.id,
      "/tmp",
      hosts,
      { ...workspaceCallbacks },
      undefined,
      undefined,
      legacy,
    );
    expect(restored.aside).not.toHaveProperty("collapsed");
    expect(restored.getInfo(false).aside).not.toHaveProperty("collapsed");
    expect(restored.getState().aside).not.toHaveProperty("collapsed");
    const reopened = Workspace.fromState({ ...restored.getState(), aside: legacy }, hosts, {
      ...workspaceCallbacks,
    });
    expect(reopened.getInfo(false).aside).not.toHaveProperty("collapsed");
    expect(reopened.getState().aside).not.toHaveProperty("collapsed");
  });

  it("remove_agent unpromotes the matching aside and re-enables aside_send", async () => {
    const { hosts, parent, aside, advisor, registry } = makeFamily({ anchors: ["m-anchor"] });
    const promotedAgent = parent.addAgent(
      "Perseus 2",
      "gpt-5.4",
      "p",
      "#222",
      { backend: "codex" },
      { announce: false },
    );
    aside.aside!.promoted = {
      agentId: promotedAgent.id,
      agentName: promotedAgent.name,
      agentAvatar: promotedAgent.avatar,
      promotedAt: Date.now(),
    };
    const { hub: asideHub } = makeAsideHub(registry, hosts);
    const session = aside.agents.get(advisor.id)!.session as FakeSession;
    session.send = ((input: string | PromptEnvelope, hooks?: SendHooks) => {
      session.sent.push(typeof input === "string" ? input : input.text);
      const inputId = typeof input === "string" ? "i" : input.inputId;
      acceptSend(session, inputId, hooks);
      return Promise.resolve({ disposition: "started" } as SendReceipt);
    }) as never;
    await expect(
      sendAside(asideHub, "while frozen", { targetAgentIds: [advisor.id] }),
    ).rejects.toThrow("frozen");

    const { router, broadcastUI } = makeRouter(registry);
    router.handleMessage({} as never, {
      type: "remove_agent",
      workspaceId: parent.id,
      agentId: promotedAgent.id,
    });
    expect(parent.agents.has(promotedAgent.id)).toBe(false);
    expect(aside.aside?.promoted).toBeUndefined();
    const updated = broadcastUI.mock.calls
      .map(([frame]) => frame as { type?: string; workspace?: { id?: string } })
      .find((f) => f.type === "workspace_updated" && f.workspace?.id === aside.id);
    expect(updated).toBeDefined();

    const sent = await sendAside(asideHub, "continue after unpromote", {
      targetAgentIds: [advisor.id],
    });
    expect(sent.aside.id).toBe(aside.id);
    expect(session.sent.some((text) => text.includes("continue after unpromote"))).toBe(true);
  });

  it("startup restore deletes orphan asides from disk and registry and logs one line", async () => {
    const savedHome = process.env.HOME;
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    mockCodexAuth();
    const createdDirs: string[] = [];
    const { base, root, web } = serverDirectories("yaat-aside-orphan-", (d) => createdDirs.push(d));
    let server: Server | undefined;
    try {
      const orphanId = "ws-aside-orphan";
      seedWorkspace(
        base,
        root,
        orphanId,
        [
          testMsg("m-queued", "queued before restart", 1001, {
            kind: "user",
            status: "queued",
            queuedFor: "a-orphan-advisor",
          }),
        ],
        {
          name: "Orphan aside",
          agents: [savedAgent("a-orphan-advisor", "Perseus", root)],
          aside: {
            parentWorkspaceId: "ws-missing-parent",
            anchorMessageId: "m-anchor",
            anchor: { messageId: "m-anchor", author: "Agent", content: "anchor" },
            advisors: {},
          },
        },
      );
      saveIndex(base, [orphanId]);

      const sessionsByAgentId = new Map<string, FakeSession>();
      const register = (id: string, config: SessionConfig): HostSessionHandle => {
        const session = new FakeSession(config);
        sessionsByAgentId.set(id, session);
        return session;
      };
      vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(register);
      vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) =>
        register(id, state.config),
      );

      server = new Server(0, base, web);
      await server.listening;
      expect(loadAll(base).map((w) => w.id)).not.toContain(orphanId);
      expect(logs.some((line) => line.includes("orphan") && line.includes(orphanId))).toBe(true);
      const orphanSession = sessionsByAgentId.get("a-orphan-advisor");
      expect(orphanSession?.sent ?? []).toEqual([]);
    } finally {
      try {
        await server?.close();
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        for (const dir of createdDirs.splice(0)) {
          closeHistory(dir);
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        }
      }
    }
  });
});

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

  it("falls back when the target Gemini pool cannot inherit the parent's effort", async () => {
    const { hosts, registry, parent, parentAgent, sessions } = makeFamily({
      ...family5Options,
      model: "google-ai-ultra/gemini-4-neon",
    });
    sessions.get(parentAgent.id)!.setModel(parentAgent.model, "xhigh", false);
    const model = "antigravity-acp/gemini-4-neon";
    const { hub } = makeAsideHub(registry, hosts, {
      models: () => [{ id: model, effortLevels: ["low", "medium", "high"] }],
      config: () => ({ presets: [{ ...parentAgent, model, effort: "medium" }] }),
    });
    await sendAside(hub, "review", {
      anchorMessageId: "m-anchor-2",
      advisors: [{ ...parentAgent, model }],
    });
    const created = registry.findAsideByAnchor(parent.id, "m-anchor-2")!;
    expect(created.resolveAgent()!.session.getState().config.effort).toBe("medium");
  });
});

describe("Aside routing and delivery", () => {
  it("validates effort, resolves identity and inherits only for advisors without an override", async () => {
    const { hosts, parent, registry } = makeFamily(family5Options);
    const { parent: hydrogen, advisor } = asideEffort.draft;
    parent.addAgent("Allen", hydrogen.model, "a", "#111", {
      backend: "pi",
      effort: hydrogen.effort,
    });
    const { hub } = makeAsideHub(registry, hosts);
    await expect(
      sendAside(hub, "review please", {
        anchorMessageId: "m-anchor-2",
        advisors: [
          {
            name: "BogusEffort",
            model: "gpt-5.5",
            avatar: "b",
            color: "#999",
            effort: "bogus",
          },
        ],
      }),
    ).rejects.toThrow("gpt-5.5 has no effort bogus");
    expect(registry.findAsideByAnchor(parent.id, "m-anchor-2")).toBeUndefined();

    await sendAside(hub, "review please", {
      anchorMessageId: "m-anchor-2",
      advisors: [
        {
          name: "StripMe",
          model: "gpt-5.5",
          avatar: "s",
          color: "#888",
          effort: "high",
        },
        advisorSpec(advisor.model),
      ],
    });
    const created = registry.findAsideByAnchor(parent.id, "m-anchor-2")!;
    const stripMe = [...created.agents.values()].find((e) => e.info.model === "gpt-5.5")!;
    expect(stripMe).toBeDefined();
    // Identity is server-resolved (parent persona), never client-claimed.
    expect(stripMe.info.name).not.toBe("StripMe");
    expect(stripMe.session.getState().config.effort).toBe("high");
    const inherited = [...created.agents.values()].find((e) => e.info.model === advisor.model)!;
    expect(inherited.session.getState().config.effort).toBe(hydrogen.effort);
  });

  it("rebuilds a queued aside turn at dispatch when the prior turn fails", async () => {
    const family = makeFamily(family5Options);
    const { aside, advisor, registry, sessions } = family;
    const { priorAside } = makePriorAside(family);
    carryFromPrior(aside, advisor.id, priorAside.id);
    const uploads = attachAnchorImage(aside, "png");

    const { hub } = makeAsideHub(registry, family.hosts, { uploadsDir: uploads });
    const session = sessions.get(advisor.id)!;
    mockPrepareAttachments(session);
    const { envelopes, started, releaseFirst } = armGatedSession(session);

    const first = sendAside(hub, "first question", { targetAgentIds: [advisor.id] });
    await started;
    await sendAside(hub, "second question", { targetAgentIds: [advisor.id] });
    releaseFirst();
    await first;
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "boom" });
    await vi.waitFor(() => expect(envelopes).toHaveLength(2), { timeout: 4000 });
    const second = envelopes[1];
    expect(second.text).toContain("second question");
    expect(second.text).toContain("Prior aside conclusion text");
    expect(second.attachmentIds).toContain("anchor.png");
  });

  it("caps non-primary advisors at three per aside while allowing 0/1 primary model (max 4 total)", async () => {
    const { family, hub } = hubFamily({
      models: () =>
        piModels(
          "guest-model-1",
          "guest-model-2",
          "guest-model-3",
          "guest-model-4",
          "openai-codex/gpt-5.4",
        ),
    });
    const primaryModel = [...family.parent.agents.values()][0].info.model;
    await expect(
      sendAside(hub, "review", {
        anchorMessageId: "m-anchor-2",
        advisors: [
          advisorSpec("guest-model-1"),
          advisorSpec("guest-model-2"),
          advisorSpec("guest-model-3"),
          advisorSpec("guest-model-4"),
        ],
      }),
    ).rejects.toThrow(/guest limit \(3\)/);
    expect(family.registry.findAsideByAnchor(family.parent.id, "m-anchor-2")).toBeUndefined();

    const sent = await sendAside(hub, "review", {
      anchorMessageId: "m-anchor-2",
      advisors: [
        advisorSpec("guest-model-1"),
        advisorSpec("guest-model-2"),
        advisorSpec("guest-model-3"),
      ],
    });
    expect(sent.aside.agents.size).toBe(3);
    await expect(hub.inviteAdvisor(sent.aside.id, advisorSpec("guest-model-4"))).rejects.toThrow(
      /guest limit \(3\)/,
    );
    // Parent primary/lead model still fits in its 0/1 seat alongside the 3 guests (total 4).
    await hub.inviteAdvisor(sent.aside.id, advisorSpec(primaryModel));
    expect(sent.aside.agents.size).toBe(4);
  });

  it("validates Pi catalog effort in sendAside and inviteAdvisor before unarchiving", async () => {
    const { family, hub } = hubFamily({
      models: () => [
        {
          id: "pi-dynamic",
          label: "pi dynamic",
          backend: "pi" as const,
          effortLevels: ["low", "high"],
        },
      ],
    });
    const spec = {
      name: "X",
      model: "pi-dynamic",
      avatar: "x",
      color: "#000",
      effort: "bogus",
    };
    await expect(
      sendAside(hub, "review", { anchorMessageId: "m-anchor-2", advisors: [spec] }),
    ).rejects.toThrow("pi-dynamic has no effort bogus");
    await expect(hub.inviteAdvisor(family.aside.id, spec)).rejects.toThrow(
      "pi-dynamic has no effort bogus",
    );

    family.aside.archivedAt = Date.now();
    const { router, sendJson } = makeAsideRouter(family.registry, hub);
    router.handleMessage({} as never, {
      type: "aside_invite",
      asideId: family.aside.id,
      advisor: spec,
      requestId: "inv-bogus",
    });
    await vi.waitFor(() => expect(sendJson).toHaveBeenCalled(), { timeout: 4000 });
    expect(family.aside.archivedAt).not.toBeNull();
    const frames = sendJson.mock.calls.map(([, frame]) => frame as Record<string, unknown>);
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "aside_result", ok: false, requestId: "inv-bogus" }),
    );
  });

  it("fails only the queued input when rebuilding its aside prompt throws on a corrupt anchor image", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { aside, advisor, registry, sessions } = family;
    const uploads = attachAnchorImage(aside);
    const { hub } = makeAsideHub(registry, family.hosts, { uploadsDir: uploads });
    const session = sessions.get(advisor.id)!;
    // Corruption is transient for exactly one dispatch rebuild: the queued
    // successor behind the failing input must still dispatch in the same
    // dequeue drain, without a new send after the file is repaired.
    let corruptFailuresLeft = 0;
    mockPrepareAttachments(session, (img) => {
      if (!fs.readFileSync(img.path, "utf8").includes("corrupt") || corruptFailuresLeft <= 0) {
        return false;
      }
      corruptFailuresLeft--;
      return true;
    });
    const { envelopes, started, releaseFirst } = armGatedSession(session);
    const first = sendAside(hub, "first question", { targetAgentIds: [advisor.id] });
    await started;
    await sendAside(hub, "second question", { targetAgentIds: [advisor.id] });
    // Queue the valid Turn 3 successor before Turn 1 fails, so the dequeue
    // drain loop itself (not a later send) dispatches it after settling
    // the corrupt Turn 2 input.
    await sendAside(hub, "third question", { targetAgentIds: [advisor.id] });
    fs.writeFileSync(path.join(uploads, "anchor.png"), "corrupt");
    corruptFailuresLeft = 1;
    releaseFirst();
    await first;
    session.isRunning = false;
    session.emit("event", { kind: "error", content: "boom" });
    await vi.waitFor(
      () => {
        const second = findUserMessage(aside, "second question");
        expect(second?.status).toBe("error");
      },
      { timeout: 4000 },
    );
    await vi.waitFor(() => expect(envelopes).toHaveLength(2), { timeout: 4000 });
    expect(envelopes[1].text).toContain("third question");
    expect(envelopes[1].attachmentIds).toContain("anchor.png");
  });

  it("restart settles an interrupted aside streaming reply as outcome_unknown so the queued turn keeps anchor context", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { aside, advisor, parent, registry } = family;
    const uploads = attachAnchorImage(aside, "png");
    const { priorAside } = makePriorAside(family);
    carryFromPrior(aside, advisor.id, priorAside.id);
    aside.messages.push(
      testMsg("u1", "first", 10, {
        kind: "user",
        aside: { fanout: "f1", index: 0, included: [] },
      }),
      testMsg("r1", "partial", 11, { agentId: advisor.id, replyTo: "u1", status: "streaming" }),
      testMsg("u2", "second question", 12, {
        kind: "user",
        queuedFor: advisor.id,
        status: "queued",
        aside: { fanout: "f2", index: 0, included: [] },
        queuedEnvelope: { inputId: "u2", text: "second question" },
      }),
    );
    const { hub } = makeAsideHub(registry, family.hosts, { uploadsDir: uploads });
    // Pi abort() synchronously emits its interrupted result, before
    // finalizeAbort runs; stand in for that so the result branch (not only
    // the stale sweep) is what settles the live reply.
    const advisorSession = family.sessions.get(advisor.id)!;
    advisorSession.abort = () => {
      advisorSession.emit("event", { kind: "result", content: "partial", interrupted: true });
    };
    advisorSession.isRunning = true;
    aside.agents.get(advisor.id)!.live.currentMsg = aside.findMessage("r1")!;
    // A graceful restart (abortAll("restart") + flush) settles the live
    // streaming reply outcome_unknown before the state is even saved, so
    // the restored queued turn keeps anchor context and carry-forward.
    aside.abortAll("restart");
    expect(aside.findMessage("r1")?.status).toBe("outcome_unknown");
    expect(aside.findMessage("r1")?.content).toContain("partial");
    const restored = Workspace.fromState(aside.getState(), family.hosts, {
      ...workspaceCallbacks,
      prepareAsideDispatch: (_wsId, msg, envelope) =>
        hub.prepareAsideDispatch(restored, msg, envelope),
    });
    const interrupted = restored.findMessage("r1")!;
    expect(interrupted.status).toBe("outcome_unknown");
    expect(interrupted.content).toContain("partial");
    const session = restored.agents.get(advisor.id)!.session as unknown as {
      envelopes: PromptEnvelope[];
      prepareAttachments: unknown;
    };
    session.prepareAttachments = () => ({
      attachmentIds: ["anchor.png"],
      promptPrefix: "[attached]\n",
    });
    restored.dequeueNext(advisor.id);
    await vi.waitFor(() => expect(session.envelopes).toHaveLength(1), { timeout: 4000 });
    const dispatched = session.envelopes[0];
    expect(dispatched.text).toContain("Prior aside conclusion text");
    expect(dispatched.text).toContain("second question");
    expect(dispatched.attachmentIds).toContain("anchor.png");
    // Ordinary user Stop still settles done, even when abort() emits the
    // interrupted result synchronously.
    restored.messages.push(
      testMsg("r-user-stop", "user partial", 13, {
        agentId: advisor.id,
        replyTo: "u2",
        status: "streaming",
      }),
    );
    const restoredSession = restored.agents.get(advisor.id)!.session as unknown as FakeSession;
    restoredSession.abort = () => {
      restoredSession.emit("event", {
        kind: "result",
        content: "user partial",
        interrupted: true,
      });
    };
    restoredSession.isRunning = true;
    restored.agents.get(advisor.id)!.live.currentMsg = restored.findMessage("r-user-stop")!;
    restored.abortAll("user");
    expect(restored.findMessage("r-user-stop")?.status).toBe("done");
    // Root workspace restore is untouched: streaming still settles done there,
    // including through a graceful-restart abort whose result is emitted
    // synchronously from abort().
    const rootAgent = parent.agents.values().next().value!;
    parent.messages.push(
      testMsg("root-streaming", "root partial", 99, {
        agentId: rootAgent.info.id,
        status: "streaming",
      }),
    );
    const rootSession = family.sessions.get(rootAgent.info.id)!;
    rootSession.abort = () => {
      rootSession.emit("event", {
        kind: "result",
        content: "root partial",
        interrupted: true,
      });
    };
    rootSession.isRunning = true;
    rootAgent.live.currentMsg = parent.findMessage("root-streaming")!;
    parent.abortAll("restart");
    expect(parent.findMessage("root-streaming")?.status).toBe("done");
    const restoredParent = Workspace.fromState(parent.getState(), family.hosts, {
      ...workspaceCallbacks,
    });
    expect(restoredParent.findMessage("root-streaming")?.status).toBe("done");
  });

  it("sendAside validates fallback targets before creating or mutating anything", async () => {
    const family = makeFamily(family5Options);
    const { hub, broadcastUI } = makeAsideHub(family.registry, family.hosts);
    const agentsBefore = family.aside.agents.size;
    const messagesBefore = family.aside.messages.length;
    await expect(
      sendAside(hub, "hello", {
        advisors: [{ name: "New", model: "gpt-6.2-astra", avatar: "n", color: "#000" }],
        targetAgentIds: ["gone"],
      }),
    ).rejects.toThrow("Advisor not found: gone");
    expect(family.aside.agents.size).toBe(agentsBefore);
    expect(family.aside.messages.length).toBe(messagesBefore);
    expect(broadcastUI).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "workspace_updated" }),
    );
    await expect(
      sendAside(hub, "hello", { anchorMessageId: "m-anchor-2", targetAgentIds: ["gone"] }),
    ).rejects.toThrow("Advisor not found: gone");
    expect(family.registry.findAsideByAnchor(family.parent.id, "m-anchor-2")).toBeUndefined();
  });

  it("sendAside with stale targets leaves an archived parent archived and broadcasts nothing", async () => {
    const family = makeFamily(family5Options);
    const broadcastUI = vi.fn<(frame: unknown) => void>();
    const unarchiveWorkspace = vi.fn((w: Workspace) => {
      w.archivedAt = null;
      broadcastUI({ type: "workspace_unarchived", workspaceId: w.id });
      return true;
    });
    const { hub } = makeAsideHub(family.registry, family.hosts, {
      wsHub: { broadcastUI },
      unarchiveWorkspace,
    });
    const archivedAt = Date.now();
    family.parent.archivedAt = archivedAt;
    await expect(sendAside(hub, "hello", { targetAgentIds: ["gone"] })).rejects.toThrow(
      "Advisor not found: gone",
    );
    expect(family.parent.archivedAt).toBe(archivedAt);
    expect(broadcastUI).not.toHaveBeenCalled();
  });

  it("inviteAdvisor rejects invalid effort for an already-joined model without unarchiving", async () => {
    const family = makeFamily({
      autoSend: true,
      withLaffey: true,
      model: "gpt-5.5",
      anchors: ["m-anchor"],
    });
    const { hub, broadcastUI } = makeAsideHub(family.registry, family.hosts, {
      models: () => [
        {
          id: "gpt-5.5",
          label: "gpt 5.5",
          backend: "codex" as const,
          effortLevels: ["low", "high"],
        },
      ],
    });
    family.aside.archivedAt = Date.now();
    await expect(
      hub.inviteAdvisor(family.aside.id, {
        name: "Perseus",
        model: "gpt-5.5",
        avatar: "p",
        color: "#222",
        effort: "bogus",
      }),
    ).rejects.toThrow("gpt-5.5 has no effort bogus");
    expect(family.aside.archivedAt).not.toBeNull();
    expect(broadcastUI).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "workspace_unarchived" }),
    );
  });
});
