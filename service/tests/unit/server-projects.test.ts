// @module-tag mixed-tier
// The real Server in-process over a seeded data dir, with in-memory sessions.
import { deferred } from "./helpers/async";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import { savedAgent as agent, serverDirectories, watchClient } from "./helpers/seeded-server";
import * as net from "node:net";
import { ChildProcess } from "node:child_process";
import { DeployControl } from "../../src/server/deploy-control";
import * as path from "path";
import WebSocket from "ws";
import type { Message, WorkspaceState, AgentState } from "../../src/workspace/workspace";
import type { Project } from "../../src/project/store";
import type { Objective } from "../../src/project/objectives";
import { workerBoardToolNames } from "./helpers/project-scenarios";

import { PushStore } from "../../src/push/store";
import { Server } from "../../src/server/server";
import { ProjectManager, SETTLE_MS } from "../../src/project/manager";
import { standaloneToolset } from "../../src/project/tools";
import {
  closeHistory,
  historyOf,
  readWorkspaceMetadata,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import type { PiAvailableModel, PromptEnvelope, SessionConfig } from "../../src/session/types";
import * as codex from "../../src/session/codex";
import * as acpReadiness from "../../src/session/acp/auth";
import { ACP } from "../../src/session/acp/auth";
import { LocalHost } from "../../src/session/host";
import { PanelBridge } from "../../src/session/panel-bridge";
import { PiSession } from "../../src/session/pi";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { piSessionWire, piSpawnArg } from "./helpers/pi-test-scenarios";
import { piIdleState, piReadyReport } from "./helpers/pi-wire-harness";
import { NATIVE_CODEX, QUOTA_AUTO_REFRESH_INTERVAL, type QuotaState } from "../../src/quota/schema";
import { FakeSession } from "./fakes";
import { historyMessage, userMessage } from "./helpers/history";
import {
  frameOfType,
  initialFrame,
  initialWorkspace,
  newMessageFrames,
  workspaceFrame,
  type Frame,
} from "./helpers/workspace-test-frames";

interface FakeTool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
}
interface Launch {
  cwd: string | undefined;
  model?: string;
  effort?: string;
  panel?: { instructions: string; tools: FakeTool[] };
  prompts: string[];
  emit: (frame: unknown) => void;
}

let launches: Launch[] = [];
let sessionsByAgent = new Map<string, TestSession>();
const ENV_KEYS = ["HOME", "AGY_ACP_BIN", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"];
let savedEnv: Record<string, string | undefined>;
const seededDirs = new Set<string>();
const stopClients = new Set<() => Promise<void>>();

class TestSession extends FakeSession {
  private launch: Launch | null = null;
  availableModels: PiAvailableModel[] = [];
  constructor(private readonly sessionConfig: SessionConfig) {
    super(sessionConfig);
  }

  getAvailableModels(): PiAvailableModel[] {
    return this.availableModels;
  }

  send(input: string | PromptEnvelope): Promise<void> {
    const text = typeof input === "string" ? input : input.text;
    if (!this.launch) {
      this.launch = {
        cwd: this.sessionConfig.cwd,
        model: this.sessionConfig.model,
        effort: this.sessionConfig.effort,
        prompts: [],
        emit: (frame) => this.emitFrame(frame),
      };
      const tools = this.panelTools;
      if (tools) {
        this.launch.panel = {
          instructions: tools.instructions,
          tools: tools.tools.map((tool) => ({
            name: tool.name,
            handler: async (args) => ({ content: [{ text: await tool.handler(args) }] }),
          })),
        };
      }
      launches.push(this.launch);
    }
    this.launch.prompts.push(text);
    return super.send(input);
  }

  setPiConfig(
    config: Pick<SessionConfig, "piPackages" | "piExcludePackages" | "piOffline" | "piAcp">,
  ): void {
    if (this.sessionConfig.backend !== "pi") return;
    this.sessionConfig.piPackages = config.piPackages ? [...config.piPackages] : undefined;
    this.sessionConfig.piExcludePackages = config.piExcludePackages
      ? [...config.piExcludePackages]
      : undefined;
    this.sessionConfig.piOffline = config.piOffline;
    this.sessionConfig.piAcp = config.piAcp ? { ...config.piAcp } : undefined;
  }

  override abort(): void {
    this.isRunning = false;
  }

  private emitFrame(frame: unknown): void {
    if (!frame || typeof frame !== "object") return;
    const f = frame as {
      type?: string;
      kind?: string;
      result?: string;
      is_error?: boolean;
      rate_limit_info?: { rateLimitType?: string; resetsAt?: number };
    };
    if (f.type === "rate_limit_event") {
      this.emit("rateLimit", f.rate_limit_info ?? {});
      return;
    }
    if (f.type === "result") {
      this.isRunning = false;
      this.emit("event", {
        kind: f.is_error ? "error" : "result",
        content: f.result ?? "",
      });
      return;
    }
    if (f.kind) {
      if (f.kind === "result" || f.kind === "error") this.isRunning = false;
      this.emit("event", frame);
    }
  }
}

function authenticatedCodex(accountType: "apiKey" | "chatgpt") {
  return {
    cliAvailable: true,
    authenticated: true,
    status: "authenticated" as const,
    accountType,
    checkedAt: Date.now(),
  };
}

const nativeQuotaSample = {
  limitId: "codex",
  planType: null,
  primary: { usedPercent: 27, windowDurationMins: 300, resetsAt: null },
  secondary: null,
};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"]) delete process.env[k];
  launches = [];
  sessionsByAgent = new Map();
  vi.spyOn(codex, "probeCodexAuth").mockResolvedValue(authenticatedCodex("apiKey"));
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation((id, config) => {
    const s = new TestSession(config);
    sessionsByAgent.set(id, s);
    return s;
  });
  vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((id, state) => {
    const s = new TestSession(state.config);
    sessionsByAgent.set(id, s);
    return s;
  });
});

afterEach(async () => {
  // Close servers while their test clock, backend doubles, and HOME are still in use.
  try {
    for (const stop of stopClients) await stop();
  } finally {
    stopClients.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const base of seededDirs) {
      closeHistory(base);
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    }
    seededDirs.clear();
  }
});

function capturePushes() {
  return vi
    .spyOn(PushStore.prototype, "broadcast")
    .mockResolvedValue({ accepted: 0, expired: 0, failed: 0, errors: {} });
}

function trackStartSessionDescription() {
  const setPanelTools = vi.spyOn(TestSession.prototype, "setPanelTools");
  return () =>
    setPanelTools.mock.calls
      .map(([set]) => set?.tools.find((tool) => tool.name === "start_session")?.description)
      .filter((description) => description !== undefined)
      .at(-1);
}

function holdFirstSend(leadSession: TestSession): () => void {
  const origSend = leadSession.send.bind(leadSession);
  const gate = deferred();
  vi.spyOn(leadSession, "send").mockImplementationOnce(async (input) => {
    await gate.promise;
    await origSend(input);
  });
  return gate.resolve;
}

const useRecoveryClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

const realSetTimeout = globalThis.setTimeout;
const realNow = Date.now;

const until = async (cond: () => boolean, what: string) => {
  const deadline = realNow() + 5000;
  while (!cond() && realNow() < deadline) {
    await new Promise<void>((r) => realSetTimeout(r, 2));
  }
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

const framesOfType = (frames: Frame[], type: string) => frames.filter(frameOfType(type));
const hasFrame = (frames: Frame[], type: string, matches: (frame: Frame) => boolean = () => true) =>
  frames.some((frame) => frame.type === type && matches(frame));
const matchesRequest = (requestId: string) => (frame: Frame) => frame.requestId === requestId;
const quotaSnapshot = (frames: Frame[]) =>
  framesOfType(frames, "quota_snapshot").at(-1)?.quota as QuotaState | undefined;
const newMessage = (frames: Frame[], content: string, status?: Message["status"]) =>
  newMessageFrames(frames).some(
    (message) =>
      message?.content === content && (status === undefined || message.status === status),
  );

function waitForLaunch(count: number, what: string) {
  return until(() => launches.length === count, what);
}

function workspaceUpdates(frames: Frame[], workspaceId: string) {
  return frames
    .filter((f) => f.type === "workspace_updated")
    .map((f) => f.workspace as { id: string; awaitsUser?: boolean })
    .filter((w) => w.id === workspaceId);
}

const HISTORY = [
  userMessage("h1", "old prompt", 1000),
  historyMessage("h2", "old reply", 1001, { agentId: "a-w" }),
];

// A project "demo" with its lead, one archived worker with history, one live
// worker, and a workspace still linked to a project that no longer exists.
// livePaused, orphanPaused: ms from now (past or future) to the reset the
// live worker's and the orphan's pending rate-limit retries wait for (the
// orphan's is the live one's unless given); liveQueued: a message still queued
// for the live worker.
function seed(
  opts: {
    leadArchived?: boolean;
    livePaused?: number;
    orphanPaused?: number;
    liveQueued?: boolean;
    piWorkers?: boolean;
  } = {},
) {
  const { base, root, web } = serverDirectories("agent-team-server-projects-", (dir) =>
    seededDirs.add(dir),
  );

  const pdir = path.join(base, "projects", "proj-1");
  fs.mkdirSync(path.join(pdir, "notes"), { recursive: true });
  const project: Omit<Project, "schemaVersion" | "status" | "lead"> = {
    id: "proj-1",
    name: "demo",
    root,
    leadWorkspaceId: "ws-lead",
    createdAt: 1,
  };
  fs.writeFileSync(path.join(pdir, "project.json"), JSON.stringify(project));
  fs.mkdirSync(path.join(pdir, "objectives", "core"), { recursive: true });
  fs.writeFileSync(
    path.join(pdir, "objectives", "core", "o.toml"),
    'title = "o"\ngoal = "g"\nsessions = ["ws-w", "ws-live"]\n',
  );

  const now = Date.now();
  const paused = (ms?: number) =>
    ms !== undefined && { pausedUntil: now + ms, lastPrompt: "carry on" };
  const cache = path.join(base, "cache");
  fs.mkdirSync(path.join(cache, "workspaces"), { recursive: true });
  const savedWorkspace = (
    id: string,
    name: string,
    savedAgent: AgentState,
    overrides: Partial<
      Pick<WorkspaceState, "createdAt" | "archivedAt" | "messages" | "projectLink">
    > = {},
  ): WorkspaceState => ({
    id,
    name,
    agents: [savedAgent],
    project: "repo",
    hostId: "local",
    cwd: root,
    createdAt: now,
    messages: [],
    projectLink: { projectId: project.id, role: "worker" },
    ...overrides,
  });
  const states = [
    savedWorkspace("ws-lead", "demo · lead", agent("a-lead", "Lead", root), {
      createdAt: 1,
      archivedAt: opts.leadArchived ? 5 : null,
      projectLink: { projectId: project.id, role: "lead" },
    }),
    savedWorkspace("ws-w", "worker", agent("a-w", "Worker", root), {
      createdAt: 1,
      archivedAt: 5,
      messages: HISTORY,
    }),
    savedWorkspace(
      "ws-live",
      "live",
      { ...agent("a-live", "Live", root), ...paused(opts.livePaused) },
      {
        messages: opts.liveQueued
          ? [
              historyMessage("q1", "go on", now, {
                kind: "user",
                agentId: null,
                status: "queued",
                queuedFor: "a-live",
                queuedEnvelope: { inputId: "q1", text: "go on" },
              }),
            ]
          : [],
      },
    ),
    savedWorkspace(
      "ws-orphan",
      "orphan",
      { ...agent("a-o", "O", root), ...paused(opts.orphanPaused ?? opts.livePaused) },
      {
        projectLink: { projectId: "proj-gone", role: "worker" },
      },
    ),
  ];
  for (const s of states) {
    if (opts.piWorkers && (s.id === "ws-w" || s.id === "ws-live")) {
      s.archivedAt = null;
      s.lastActivityAt = now;
      for (const a of s.agents) {
        a.model = "mock/test";
        Object.assign(a.session.config, {
          backend: "pi",
          model: a.model,
          piBridgeExtensionPath: "fixture",
        });
      }
    }
    saveWorkspace(base, s);
  }
  saveIndex(
    base,
    states.map((s) => s.id),
  );
  closeHistory(base);
  const config = path.join(base, "config.toml");
  return {
    base,
    root,
    web,
    writeConfig: (source: string) => fs.writeFileSync(config, source),
    start: (deploy = false, bootFence?: string) => start(base, web, deploy, bootFence),
    startQuietly: () => startQuietly(base, web),
  };
}

async function start(base: string, web: string, deploy = false, bootFence?: string) {
  // Socket ownership is covered by deploy-control.test on POSIX. Here exercise the real seal state machine.
  if (deploy) vi.spyOn(DeployControl.prototype, "listen").mockResolvedValue();
  const server = new Server(
    0,
    base,
    web,
    deploy
      ? { baseDir: base, port: 0, label: "test", releaseId: "gen-test", installedRepoDir: base }
      : undefined,
    bootFence,
  );
  let ws: WebSocket | undefined;
  const stop = () => {
    stopClients.delete(stop);
    ws?.close();
    return server.close();
  };
  stopClients.add(stop);
  const port = await server.listening;
  await server.controlReady;
  const client = (ws = new WebSocket(`ws://127.0.0.1:${port}/`));
  const { frames, send } = await watchClient(client, until);
  const init = initialFrame(frames);
  const prompt = (
    workspaceId: string,
    content: string,
    extra: { requestId?: string; images?: unknown[] } = {},
  ) => send({ type: "send_message", workspaceId, content, ...extra });
  const waitForFrame = (
    type: string,
    what: string,
    matches: (frame: Frame) => boolean = () => true,
  ) => until(() => hasFrame(frames, type, matches), what);
  const rpc = (message: Record<string, unknown>) => server["deploy"]!.request(message);
  return { server, port, frames, init, send, stop, prompt, waitForFrame, rpc };
}

async function startQuietly(base: string, web: string) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const running = await start(base, web);
  const stopQuietly = async () => {
    await running.stop();
    log.mockRestore();
  };
  return { ...running, stopQuietly };
}

async function startSeeded(options?: Parameters<typeof seed>[0], deploy = false) {
  const dirs = seed(options);
  return { ...dirs, ...(await dirs.start(deploy)) };
}

// A workspace as saved: what it is, and its history.
const readState = (base: string, id: string): WorkspaceState => {
  const dir = path.join(base, "cache", "workspaces");
  const meta = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf-8")) as WorkspaceState;
  const messages = historyOf(base).load(id);
  closeHistory(base);
  return { ...meta, messages };
};

describe("server ACP proxy lifecycle", () => {
  it.each([true, false])("reports proxy health when enabled is %s", async (enabled) => {
    const { base, web } = seed();
    if (!enabled)
      fs.appendFileSync(path.join(base, "config.toml"), "\n[pi.acp.proxy]\nenabled = false\n");
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
    const server = new Server(0, base, web);
    try {
      await server.controlReady;
      const port = await server.listening;
      const response = await fetch(`http://127.0.0.1:${port}/api/diagnostics`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ccpaProxy: enabled ? { totalRequests: 0, activeH2Sessions: 0 } : null,
      });
    } finally {
      await server.close();
    }
  });

  it("refuses to start on a busy proxy port without rewriting the workspace index", async () => {
    const { base, web } = seed();
    const occupied = net.createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    try {
      const before = [...readWorkspaceMetadata(base)].map((workspace) => workspace.id);
      expect(before.length).toBeGreaterThan(0);
      const { port } = occupied.address() as net.AddressInfo;
      fs.appendFileSync(path.join(base, "config.toml"), `\n[pi.acp.proxy]\nport = ${port}\n`);
      const catalog = vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
      const server = new Server(0, base, web);
      try {
        await expect(server.controlReady).rejects.toThrow();
        expect(catalog).not.toHaveBeenCalled();
      } finally {
        await server.close();
      }
      expect([...readWorkspaceMetadata(base)].map((workspace) => workspace.id)).toEqual(before);
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  });
});

describe("server restart with projects", () => {
  it("persists a local model change before sending its receipt and correlates malformed-image errors", async () => {
    const { base, frames, prompt, waitForFrame } = await startSeeded();
    prompt("ws-lead", "/model gpt-5.6-sol", { requestId: "model" });
    await waitForFrame("send_receipt", "model receipt", matchesRequest("model"));
    expect(readState(base, "ws-lead").agents[0].model).toBe("gpt-5.6-sol");
    prompt("ws-lead", "look", {
      images: [{ url: null }],
      requestId: "bad-image",
    });
    await waitForFrame("error", "correlated image error", matchesRequest("bad-image"));
    expect(hasFrame(frames, "send_receipt", matchesRequest("bad-image"))).toBe(false);
  });
  it("treats the lead's own turn as busy, then gates sends and resumes after unseal", async () => {
    const { prompt, rpc, waitForFrame } = await startSeeded(undefined, true);
    prompt("ws-lead", "schedule deploy", { requestId: "one" });
    await waitForFrame("send_receipt", "admitted lead send", matchesRequest("one"));
    expect(launches).toHaveLength(1);
    const status = await rpc({ cmd: "status" });
    expect(status.blockers).toMatchObject({ workspaces: 1 });
    const seal = { ...status, cmd: "seal", deployId: "job" };
    expect(await rpc(seal)).toMatchObject({ sealed: false });
    launches[0].emit({ kind: "result", content: "" });
    await vi.waitFor(async () =>
      expect((await rpc({ cmd: "status" })).blockers).toMatchObject({ workspaces: 0 }),
    );
    expect(await rpc(seal)).toMatchObject({ sealed: true, commitReady: true });
    prompt("ws-lead", "keep this draft", { requestId: "two" });
    await waitForFrame(
      "error",
      "retryable seal rejection",
      (f) => f.requestId === "two" && f.retryable === true,
    );
    expect(launches[0].prompts).toEqual(["schedule deploy"]);
    await rpc({ ...seal, cmd: "unseal" });
    prompt("ws-lead", "keep this draft", { requestId: "three" });
    await waitForFrame("send_receipt", "admitted retry", matchesRequest("three"));
    expect(launches[0].prompts).toEqual(["schedule deploy", "keep this draft"]);
  });

  it(
    "seals without scheduling project timers when retiring started and unstarted Pi workers",
    { tags: ["fast"] },
    async () => {
      vi.spyOn(LocalHost.prototype, "restoreSession").mockRestore();
      vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
      useRecoveryClock();
      const dirs = seed({ piWorkers: true });
      const exited = vi.fn();
      const spawn = vi.spyOn(PiRpcClient, "spawn").mockImplementation((options = {}) => {
        const id = piSpawnArg(options, "--session-id", "");
        const { stdin, stdout } = piSessionWire({
          state: piIdleState(id, path.join(dirs.base, "worker.jsonl")),
          models: [{ provider: "mock", id: "test" }],
          commands: [],
          stats: {},
        });
        const child = new ChildProcess();
        stdin.once("finish", () => {
          Object.assign(child, { exitCode: 0 });
          child.emit("exit", 0, null);
          stdout.once("end", () => {
            exited();
            child.emit("close", 0, null);
          });
          stdout.end();
        });
        return new PiRpcClient({ stdin, stdout, child });
      });
      vi.spyOn(PanelBridge.prototype, "waitForReady").mockResolvedValue(piReadyReport("worker"));

      const { server, rpc } = await dirs.start(true);
      expect(server["projects"].get("proj-1")?.status).toBe("active");
      const started = server["workspaces"].get("ws-live")?.resolveAgent()?.session;
      const unstarted = server["workspaces"].get("ws-w")?.resolveAgent()?.session;
      expect(started).toBeInstanceOf(PiSession);
      expect(unstarted).toBeInstanceOf(PiSession);
      await (started as PiSession).ensureStarted();
      // Give setup its full settle window before measuring timers caused by the seal.
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(unstarted?.getState().sessionId).toBeNull();
      expect(spawn).toHaveBeenCalledOnce();

      const status = await rpc({ cmd: "status" });
      expect(
        Object.fromEntries(Object.entries(status.blockers).filter(([, count]) => count)),
      ).toEqual({});
      expect(await rpc({ ...status, cmd: "seal", deployId: "job" })).toMatchObject({
        sealed: true,
        commitReady: true,
        blockers: { projectTimers: 0 },
      });
      expect(exited).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledOnce();
    },
  );

  it("sends send_receipt on acceptance without waiting for cold-start session.send()", async () => {
    const { frames, rpc, prompt } = await startSeeded(undefined, true);
    const releaseColdStart = holdFirstSend(sessionsByAgent.get("a-lead")!);

    prompt("ws-lead", "cold start msg", { requestId: "cold-1" });
    await until(
      () =>
        hasFrame(frames, "send_receipt", matchesRequest("cold-1")) &&
        newMessage(frames, "cold start msg"),
      "immediate receipt and user message during cold start",
    );
    expect(launches).toHaveLength(0);
    const status = await rpc({ cmd: "status" });
    expect(status.blockers).toMatchObject({ workspaces: 1 });
    expect((status.blockers as { requests: number }).requests).toBeGreaterThanOrEqual(1);

    prompt("ws-lead", "queued while cold", { requestId: "cold-2" });
    await until(
      () =>
        hasFrame(frames, "send_receipt", matchesRequest("cold-2")) &&
        newMessage(frames, "queued while cold", "queued"),
      "immediate receipt for follow-up queued during cold start",
    );

    releaseColdStart();
    await waitForLaunch(1, "cold start completed");
    expect(launches[0].prompts).toEqual(["cold start msg"]);
    launches[0].emit({ kind: "result", content: "" });
    await until(
      () => launches[0].prompts.includes("queued while cold"),
      "queued follow-up dispatched after cold start turn",
    );
    launches[0].emit({ kind: "result", content: "" });
  });

  it("preserves sendOrder admission receipts across a slow image download while dispatch stays pending", async () => {
    const { server, frames, rpc, prompt } = await startSeeded(undefined, true);
    let releaseDownload!: () => void;
    let downloadStarted = false;
    vi.spyOn(
      server as unknown as {
        fetchRemoteImages: (
          images: Array<{ name: string; url: string; path: string }>,
        ) => Promise<void>;
      },
      "fetchRemoteImages",
    ).mockImplementation((images) => {
      downloadStarted = true;
      return new Promise<void>((resolve) => {
        releaseDownload = () => {
          for (const img of images) fs.writeFileSync(img.path, "img");
          resolve();
        };
      });
    });

    const releaseColdStart = holdFirstSend(sessionsByAgent.get("a-lead")!);

    prompt("ws-lead", "with slow image", {
      images: [{ name: "delayed.png", url: "/uploads/delayed.png" }],
      requestId: "img-1",
    });
    prompt("ws-lead", "after slow image", { requestId: "img-2" });
    await until(() => downloadStarted, "slow image download started");
    expect(framesOfType(frames, "send_receipt")).toEqual([]);

    releaseDownload();
    await until(
      () => framesOfType(frames, "send_receipt").length === 2,
      "both receipts emitted in order before cold-start send resolves",
    );
    expect(framesOfType(frames, "send_receipt").map((f) => f.requestId)).toEqual([
      "img-1",
      "img-2",
    ]);
    expect(launches).toHaveLength(0);

    const busyStatus = await rpc({ cmd: "status" });
    expect(busyStatus.blockers).toMatchObject({ workspaces: 1 });
    expect((busyStatus.blockers as { requests: number }).requests).toBeGreaterThanOrEqual(1);

    releaseColdStart();
    await waitForLaunch(1, "first image send dispatched");
    launches[0].emit({ kind: "result", content: "" });
    await until(
      () => launches[0].prompts.includes("after slow image"),
      "second send dispatched after first completes",
    );
    launches[0].emit({ kind: "result", content: "" });
    let idleStatus = await rpc({ cmd: "status" });
    for (
      let i = 0;
      i < 50 &&
      ((idleStatus.blockers as { workspaces: number; requests: number }).workspaces !== 0 ||
        (idleStatus.blockers as { workspaces: number; requests: number }).requests !== 0);
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
      idleStatus = await rpc({ cmd: "status" });
    }
    expect(idleStatus.blockers).toMatchObject({ workspaces: 0, requests: 0 });
  });
  it("keeps the candidate fenced, journals a worker report, and dispatches only after verification", async () => {
    const { base, start } = seed();
    const transaction = path.join(base, "transaction.json");
    fs.writeFileSync(transaction, "{}");
    const { send, waitForFrame } = await start(true, transaction);
    const input = {
      type: "send_message",
      workspaceId: "ws-lead",
      content: "not admitted",
      requestId: "fenced",
    };
    const report = sessionsByAgent
      .get("a-live")!
      .panelTools!.tools.find((tool) => tool.name === "report_progress")!;
    await report.handler({ text: "durable report behind the fence" }, undefined, "test-call");
    const inbox = path.join(base, "projects/proj-1/inbox.json");
    expect(fs.readFileSync(inbox, "utf8")).toContain("durable report behind the fence");
    send(input);
    await waitForFrame(
      "error",
      "fenced send",
      (f) => f.requestId === "fenced" && f.retryable === true,
    );
    expect(launches).toHaveLength(0);
    fs.unlinkSync(transaction);
    await vi.waitFor(
      () => expect(launches[0]?.prompts[0]).toContain("durable report behind the fence"),
      { timeout: 2000 },
    );
    expect(launches[0].prompts).toHaveLength(1);
  });

  it("dispatches on the new backend with worker tools and persists the switch", async () => {
    const { base, root, start, writeConfig } = seed();
    writeConfig("[pi]\n");
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      { id: "demo/model", provider: "demo", modelId: "model", effortLevels: ["low"] },
    ]);
    const state = readState(base, "ws-live");
    state.agents[0].session.config.effort = "low";
    saveWorkspace(base, state);
    closeHistory(base);
    const { server, frames, prompt, waitForFrame } = await start();
    await until(
      () => frames.some((f) => JSON.stringify(f.models ?? f.config ?? null).includes("demo/model")),
      "Pi catalog",
    );
    prompt("ws-live", "/model demo/model");
    await waitForFrame(
      "agent_updated",
      "replacement",
      (f) => f.workspaceId === "ws-live" && (f.agent as AgentState).model === "demo/model",
    );
    prompt("ws-live", "first prompt");
    await waitForLaunch(1, "first dispatch");
    expect(launches[0]).toMatchObject({
      cwd: root,
      model: "demo/model",
      effort: "low",
      prompts: ["first prompt"],
    });
    expect(launches[0].panel?.tools.map((tool) => tool.name)).toContain("finish_task");
    launches[0].emit({ kind: "text_delta", content: "done" });
    launches[0].emit({ kind: "result", content: "" });
    await server.close();
    const saved = readState(base, "ws-live");
    expect(saved.projectLink).toMatchObject({ projectId: "proj-1", role: "worker" });
    expect(saved.agents[0]).toMatchObject({
      id: "a-live",
      model: "demo/model",
      session: { config: { backend: "pi", effort: "low", cwd: root } },
    });
    const restarted = await start();
    try {
      const { init } = restarted;
      const workspace = (init.workspaces as WorkspaceState[]).find((w) => w.id === "ws-live");
      expect(workspace?.agents[0]).toMatchObject({
        id: "a-live",
        model: "demo/model",
        effort: "low",
        canSwitchBackend: false,
      });
    } finally {
      await restarted.stop();
    }
  });

  it("gates ACP quota until live runtime readiness and refreshes only ACP on install", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { base, start } = seed();
    const runtime = path.join(base, "agy_acp_server.par");
    process.env.AGY_ACP_BIN = runtime;
    const configured = [ACP, "kimi-coding"];
    vi.mocked(codex.probeCodexAuth).mockResolvedValue(authenticatedCodex("chatgpt"));
    const read = vi.fn((provider: string) =>
      Promise.resolve({
        provider,
        observedAt: Date.now(),
        availability: "available" as const,
        groups: [{ name: "Plan", windows: [{ label: "weekly", usedPct: 42 }] }],
      }),
    );
    vi.spyOn(LocalHost.prototype, "quotaReader").mockReturnValue({ configured, read });
    const native = vi.spyOn(codex, "readCodexRateLimits").mockResolvedValue(nativeQuotaSample);
    const { server, frames, send } = await start();
    const refresh = vi.spyOn(server["quota"], "refresh");
    const latestQuota = () => quotaSnapshot(frames);
    const acpRow = (quota?: QuotaState) => quota?.rows.find((r) => r.provider === ACP);
    const initQuota = initialFrame(frames).quota as QuotaState;
    expect(initQuota.acpPrepareStep).toBe(acpReadiness.ACP_PREPARE_STEP);
    expect(acpRow(initQuota)?.reason).toBe("waiting for ACP setup");
    send({ type: "refresh_quota", force: true });
    // The connection's automatic refresh can publish an idle snapshot before the manual request arrives.
    await until(
      () => refresh.mock.calls.some(([, options]) => options?.force) && !server["quota"].inFlight,
      "manual quota refresh",
    );
    await until(() => latestQuota()?.refreshing === false, "completed quota snapshot");
    expect(acpRow(latestQuota())?.reason).toBe("waiting for ACP setup");
    await vi.advanceTimersByTimeAsync(3000);
    expect(read.mock.calls.map(([provider]) => [provider])).toEqual([["kimi-coding"]]);

    // The other providers are now past TTL, but a runtime transition must only read ACP.
    vi.setSystemTime(Date.now() + QUOTA_AUTO_REFRESH_INTERVAL);
    fs.writeFileSync(runtime, "", { mode: 0o755 });
    await vi.advanceTimersByTimeAsync(3000);
    await until(() => acpRow(latestQuota())?.availability === "available", "ACP install refresh");
    const sample = acpRow(latestQuota());
    await vi.advanceTimersByTimeAsync(3000);
    expect(read.mock.calls.map(([provider]) => [provider])).toEqual([["kimi-coding"], [ACP]]);
    expect(native).toHaveBeenCalledTimes(1);
    expect(launches).toEqual([]);

    fs.unlinkSync(runtime);
    await vi.advanceTimersByTimeAsync(3000);
    await until(() => acpRow(latestQuota())?.reason === "waiting for ACP setup", "ACP removal");
    expect(acpRow(latestQuota())).toEqual({
      ...sample,
      availability: "unavailable",
      reason: "waiting for ACP setup",
    });
    expect(read).toHaveBeenCalledTimes(2);

    configured.splice(configured.indexOf(ACP), 1);
    send({ type: "refresh_quota", force: true });
    await until(() => acpRow(latestQuota())?.reason === "not configured", "ACP not configured");
    expect(read.mock.calls.filter(([provider]) => provider === ACP)).toHaveLength(1);
  });

  it("distinguishes forced manual and non-forced provider-scoped WS refreshes", async () => {
    const { server, send } = await startSeeded();
    const refresh = vi.spyOn(server["quota"], "refresh").mockResolvedValue();
    send({ type: "refresh_quota", force: true });
    send({ type: "refresh_quota", force: false, providers: ["kimi-coding"] });
    await until(() => refresh.mock.calls.length === 2, "both WS refresh requests");
    expect(refresh.mock.calls.map(([, options]) => options)).toEqual([
      { force: true, providers: undefined },
      { force: false, providers: ["kimi-coding"] },
    ]);
  });

  it("refreshes only the completed turn's provider while a UI client is connected", async () => {
    const { server, prompt } = await startSeeded();
    const refresh = vi.spyOn(server["quota"], "refresh").mockResolvedValue();
    prompt("ws-live", "use quota");
    await until(() => launches[0]?.prompts.length === 1, "turn start");
    launches[0].emit({ kind: "result", content: "" });
    await until(() => refresh.mock.calls.length === 1, "turn-end quota refresh");
    expect(refresh).toHaveBeenCalledWith(expect.any(Function), {
      force: false,
      providers: [NATIVE_CODEX],
    });
  });

  it.each([
    { order: "ready before control", overlap: false },
    { order: "control before ready", overlap: false },
    { order: "control before ready", overlap: true },
    { order: "provider added after ready", overlap: false },
    { order: "control reconnect after a failed read", overlap: false },
    { order: "shutdown with a queued provider expansion", overlap: false },
  ])(
    "recovers quota with $order (cold refresh in flight: $overlap)",
    async ({ order, overlap }) => {
      const { root, start } = seed();
      vi.spyOn(acpReadiness, "inspectAcpRuntime").mockReturnValue({
        ready: true,
        value: "/mock/agy",
        source: "test",
      });
      vi.mocked(codex.probeCodexAuth).mockResolvedValue(authenticatedCodex("chatgpt"));
      vi.spyOn(LocalHost.prototype, "createSession").mockRestore();
      vi.stubEnv("OPENAI_API_KEY", "test-key");
      vi.stubEnv("CODEX_API_KEY", undefined);
      const limits = nativeQuotaSample;
      const native = deferred<typeof limits>();
      const readLimits = vi.spyOn(codex, "readCodexRateLimits").mockReturnValue(native.promise);
      const controlAbort = new AbortController();
      const { server, port, frames, send } = await start();
      const snapshots = () => framesOfType(frames, "quota_snapshot");
      const latestQuota = () => quotaSnapshot(frames);
      const provider = "antigravity-acp";
      const piRow = (state: QuotaState | undefined) =>
        state?.rows.find((r) => r.provider === provider);
      let reconnect: WebSocket | undefined;
      let closing: Promise<void> | undefined;
      try {
        send({ type: "refresh_quota", force: true });
        await until(() => !!readLimits.mock.calls.length && snapshots().length > 1, "cold refresh");
        if (overlap) {
          // Queue a manual refresh during the blocked read, regardless of whether startup or the first WS request began it.
          const refresh = vi.spyOn(server["quota"], "refresh");
          send({ type: "refresh_quota", force: true });
          await until(
            () => refresh.mock.calls.some((args) => args[1]?.force === true),
            "queued manual refresh",
          );
        }
        expect(readLimits.mock.calls[0]?.[0]?.CODEX_API_KEY).toBe("test-key");
        if (!overlap) {
          native.resolve(limits);
          await until(() => latestQuota()?.refreshing === false, "cold refresh completion");
        }
        const cold = latestQuota();
        expect(cold?.refreshing).toBe(overlap);
        expect(piRow(cold)).toMatchObject({ availability: "unavailable", windows: [] });

        const host = server["hostRegistry"].get("local") as LocalHost;
        host.createSession("quota-pi", { cwd: root, backend: "pi" });
        const panel = host["panel"]!;
        const { baseUrl } = await panel.listen();
        const token = panel.registerSession({
          sessionKey: "quota-pi",
          getToolset: () => null,
        });
        const request = (endpoint: string, body?: unknown) =>
          fetch(`${baseUrl}/v1/sessions/quota-pi/${endpoint}`, {
            method: body === undefined ? "GET" : "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controlAbort.signal,
          });
        const ready = async (quotaProviders: string[]) => {
          return request("rpc", {
            kind: "ready",
            report: {
              quotaProviders,
              ownerToolNames: [],
              requiredExtensionsRegistered: true,
              subagentsSessionId: null,
            },
          });
        };
        if (order === "ready before control") expect((await ready([provider])).status).toBe(400);
        expect(panel.quotaReader()).toBeUndefined();
        let control = await request("events");
        expect(control.status).toBe(200);
        {
          expect(panel.quotaReader()).toBeUndefined();
          if (order === "provider added after ready") {
            await ready([]);
            await until(
              () => piRow(latestQuota())?.reason === "not configured",
              "empty provider set",
            );
            await until(
              () => latestQuota()?.refreshing === false,
              "empty reader refresh completion",
            );
          }
          await ready([provider]);
        }
        if (overlap) {
          expect(latestQuota()?.refreshing).toBe(true);
          native.resolve(limits);
        }
        if (order === "control reconnect after a failed read") {
          await until(() => latestQuota()?.refreshing === true, "Pi read in flight");
          await control.body!.cancel();
          await until(() => latestQuota()?.refreshing === false, "failed Pi read completion");
          expect(piRow(latestQuota())?.reason).toBe("usage unavailable");
          control = await request("events");
          await ready([provider]);
          expect(control.status).toBe(200);
        }
        if (order === "shutdown with a queued provider expansion") {
          await until(() => latestQuota()?.refreshing === true, "Pi read in flight");
          await ready([provider, "kimi-coding"]);
          vi.spyOn(Date, "now").mockReturnValue(Date.now() + QUOTA_AUTO_REFRESH_INTERVAL);
          closing = server.close();
          await closing;
          await until(() => !server["quota"].state().refreshing, "quota refresh to drain");
          expect(readLimits).toHaveBeenCalledTimes(1);
          return;
        }

        const decoder = new TextDecoder();
        const reader = (control.body as ReadableStream<Uint8Array>).getReader();
        const messages: Array<{
          kind: string;
          provider: string;
          id: string;
          force: boolean;
        }> = [];
        const reply = (async () => {
          let buffer = "";
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) return;
            buffer += decoder.decode(chunk.value, { stream: true });
            const events = buffer.split("\n\n");
            buffer = events.pop()!;
            for (const event of events) {
              if (!event.startsWith("data: ")) continue;
              const message = JSON.parse(event.slice(6)) as (typeof messages)[number];
              if (message.kind !== "quota") continue;
              messages.push(message);
              const response = await request("rpc", {
                kind: "reply",
                id: message.id,
                result: {
                  provider: message.provider,
                  observedAt: Date.now(),
                  availability: "available",
                  groups: [{ name: "Pi plan", windows: [{ label: "weekly", usedPct: 42 }] }],
                },
              });
              expect(response.status).toBe(200);
            }
          }
        })();
        try {
          await Promise.race([
            until(
              () =>
                latestQuota()?.refreshing === false &&
                piRow(latestQuota())?.availability === "available",
              "automatic Pi quota recovery",
            ),
            reply,
          ]);
        } finally {
          controlAbort.abort();
          await reply.catch((error: unknown) => {
            if (!(error instanceof Error) || error.name !== "AbortError") throw error;
          });
        }
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ kind: "quota", provider, force: overlap });
        expect(piRow(cold)?.reason).toBe("waiting for Pi session");
        const recovered = latestQuota();
        expect(recovered?.rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              provider: "native-codex",
              windows: [{ label: "5h", usedPct: 27 }],
            }),
            expect.objectContaining({
              provider,
              availability: "available",
              windows: [{ label: "weekly", usedPct: 42 }],
            }),
            expect.objectContaining({
              provider: "kimi-coding",
              availability: "unavailable",
              reason: "not configured",
            }),
          ]),
        );
        reconnect = new WebSocket(`ws://127.0.0.1:${port}/`);
        const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
          reconnect!.once("message", (raw: Buffer) =>
            resolve(JSON.parse(raw.toString()) as Record<string, unknown>),
          );
          reconnect!.once("error", reject);
        });
        expect(frame).toMatchObject({ type: "init", quota: recovered });
      } finally {
        controlAbort.abort();
        reconnect?.close();
        native.resolve(limits);
        vi.unstubAllEnvs();
        await (closing ?? server.close());
      }
    },
  );

  const onePreset = '[[agent_presets]]\nname="One"\ncolor="blue"\navatar="1"';
  const firstDispatchHint = `${onePreset}\nwhen_to_use="First dispatch hint"`;

  it("sends identities on init and refreshes preset names and hints in lead tools on config reload", async () => {
    const startSessionDescription = trackStartSessionDescription();
    const { writeConfig, start } = seed();
    const source = `[user]\nname="Ada"\n${firstDispatchHint}`;
    writeConfig(source);
    const { frames } = await start();
    expect(initialFrame(frames).config).toMatchObject({
      user: { name: "Ada" },
      presets: [{ name: "One" }],
    });
    expect(startSessionDescription()).toContain('Presets: "One".');
    expect(startSessionDescription()).toContain('Dispatch hints: "One": First dispatch hint.');
    writeConfig(
      source
        .replace("Ada", "Other")
        .replace("One", "Two")
        .replace("First dispatch hint", "Second dispatch hint"),
    );
    await vi.waitFor(
      () =>
        expect(frames.find((f) => f.type === "identities_update")).toMatchObject({
          user: { name: "Other" },
          presets: [{ name: "Two" }],
        }),
      { timeout: 3500 },
    );
    expect(startSessionDescription()).toContain('Presets: "Two".');
    expect(startSessionDescription()).toContain('Dispatch hints: "Two": Second dispatch hint.');
    expect(startSessionDescription()).not.toContain('"One"');
    expect(startSessionDescription()).not.toContain("First dispatch hint");
  });

  it("installs and refreshes standalone instructions on restore, detach, add and replace", async () => {
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      { id: "demo/model", provider: "demo", modelId: "model" },
    ]);
    const { writeConfig, start } = seed();
    const source = '[user]\nlanguage="Icelandic"\n[pi]\n';
    writeConfig(source);
    const { frames, send, waitForFrame } = await start();
    const restored = sessionsByAgent.get("a-o")!;
    expect(restored.panelTools).toEqual(standaloneToolset("Icelandic"));

    const original = sessionsByAgent.get("a-live")!;
    expect(original.panelTools?.tools.map((t) => t.name)).toContain("finish_task");
    send({ type: "delete_project", projectId: "proj-1" });
    await waitForFrame("project_deleted", "project deletion");
    expect(original.panelTools).toEqual(standaloneToolset("Icelandic"));

    send({
      type: "add_agent",
      workspaceId: "ws-live",
      name: "Standalone",
      model: "gpt-6-astra",
      avatar: "S",
      color: "blue",
    });
    await waitForFrame("agent_added", "standalone agent", (f) => f.workspaceId === "ws-live");
    const addedId = (frames.find(frameOfType("agent_added"))!.agent as { id: string }).id;
    const added = sessionsByAgent.get(addedId)!;
    expect(added.panelTools).toEqual(standaloneToolset("Icelandic"));

    send({
      type: "send_message",
      workspaceId: "ws-live",
      target: "a-live",
      content: "/model demo/model",
    });
    await waitForFrame(
      "agent_updated",
      "standalone replacement",
      (f) => f.workspaceId === "ws-live" && (f.agent as AgentState).model === "demo/model",
    );
    const replaced = sessionsByAgent.get("a-live")!;
    expect(replaced).not.toBe(original);
    expect(replaced.panelTools).toEqual(standaloneToolset("Icelandic"));

    writeConfig(source.replace("Icelandic", "简体中文"));
    await waitForFrame(
      "identities_update",
      "standalone language reload",
      (f) => (f.user as { language?: string }).language === "简体中文",
    );
    for (const session of [restored, added, replaced]) {
      expect(session.panelTools).toEqual(standaloneToolset("简体中文"));
    }
  });

  it("refreshes existing lead tools when only a preset dispatch hint changes or is removed", async () => {
    const startSessionDescription = trackStartSessionDescription();
    const { writeConfig, start } = seed();
    writeConfig(firstDispatchHint);
    await start();
    expect(startSessionDescription()).toContain('Dispatch hints: "One": First dispatch hint.');

    writeConfig(`${onePreset}\nwhen_to_use="Second dispatch hint"`);
    await vi.waitFor(
      () =>
        expect(startSessionDescription()).toContain('Dispatch hints: "One": Second dispatch hint.'),
      { timeout: 3500 },
    );
    expect(startSessionDescription()).not.toContain("First dispatch hint");

    writeConfig(onePreset);
    await vi.waitFor(
      () => {
        expect(startSessionDescription()).toContain('Presets: "One".');
        expect(startSessionDescription()).not.toContain("Dispatch hints");
      },
      { timeout: 3500 },
    );
  });

  it.each([
    ["model", 'model="mock/second"', 'Presets: "One" (mock/second, effort low).'],
    ["effort", 'effort="high"', 'Presets: "One" (mock/first, effort high).'],
  ])(
    "refreshes existing lead tools when only a preset's %s changes",
    async (field, value, expected) => {
      const startSessionDescription = trackStartSessionDescription();
      const { writeConfig, start } = seed();
      const source = `${onePreset}\nmodel="mock/first"\neffort="low"`;
      writeConfig(source);
      await start();
      expect(startSessionDescription()).toContain('Presets: "One" (mock/first, effort low).');
      const previous = field === "model" ? 'model="mock/first"' : 'effort="low"';
      writeConfig(source.replace(previous, value));
      await vi.waitFor(() => expect(startSessionDescription()).toContain(expected), {
        timeout: 3500,
      });
    },
  );

  it("refreshes start_session models on unstarted/idle leads and defers running leads until idle", async () => {
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      {
        id: "antigravity-acp/claude-opus-4-6-thinking",
        provider: "antigravity-acp",
        modelId: "claude-opus-4-6-thinking",
      },
    ]);
    const setPanelTools = vi.spyOn(TestSession.prototype, "setPanelTools");
    const { base, start, writeConfig } = seed();
    writeConfig("[pi]\n");
    const { send, prompt, waitForFrame } = await start();
    const leadSession = sessionsByAgent.get("a-lead")!;
    const liveSession = sessionsByAgent.get("a-live")!;
    const startDescription = (session: TestSession) =>
      session.panelTools?.tools.find((t) => t.name === "start_session")?.description ?? "";

    // Boot-discovered Pi models reach the restored unstarted lead.
    expect(startDescription(leadSession)).toContain("antigravity-acp/claude-opus-4-6-thinking");

    // Create a second project whose lead stays unstarted/idle.
    const beforeIds = new Set(sessionsByAgent.keys());
    send({ type: "create_project", root: null, cwd: base, name: "idle-proj" });
    await waitForFrame(
      "project_updated",
      "second project created",
      (f) => (f.project as { name?: string }).name === "idle-proj",
    );
    const idleLeadId = [...sessionsByAgent.keys()].find((id) => !beforeIds.has(id))!;
    const idleLeadSession = sessionsByAgent.get(idleLeadId)!;
    expect(startDescription(idleLeadSession)).toContain("antigravity-acp/claude-opus-4-6-thinking");

    // Start a turn on ws-lead so it is actively running.
    prompt("ws-lead", "hello");
    await waitForLaunch(1, "lead turn running");
    setPanelTools.mockClear();

    // Discover a new Pi model while ws-lead is running.
    liveSession.availableModels = [
      {
        id: "kimi-coding/k2p5",
        provider: "kimi-coding",
        modelId: "k2p5",
      },
    ];
    liveSession.emit("commands", []);
    await waitForFrame("models_update", "models_update broadcast", (f) =>
      (f.models as Array<{ id: string }>).some((m) => m.id === "kimi-coding/k2p5"),
    );

    // The unstarted/idle lead updates immediately; the running lead is untouched mid-turn.
    expect(startDescription(idleLeadSession)).toContain("kimi-coding/k2p5");
    expect(setPanelTools.mock.instances.filter((inst) => inst === leadSession)).toHaveLength(0);
    expect(startDescription(leadSession)).not.toContain("kimi-coding/k2p5");

    // Once the running lead finishes its turn and becomes idle, its tools refresh.
    launches[0].emit({ type: "result", result: "done" });
    await until(
      () => startDescription(leadSession).includes("kimi-coding/k2p5"),
      "lead tools refreshed on idle",
    );
    expect(startDescription(leadSession)).toContain("kimi-coding/k2p5");
  });

  it("re-attaches the panel tools and delivers to an archived worker without losing its history", async () => {
    const { base, root, startQuietly } = seed();
    const { frames, init, prompt, waitForFrame, stopQuietly } = await startQuietly();
    // Idle far past archive_after_days, but a lead is never auto-archived.
    expect(initialWorkspace(frames, "ws-lead")).toMatchObject({
      projectLink: { projectId: "proj-1", role: "lead" },
      archivedAt: null,
    });
    // Its project is unreadable or gone: the link stays (a repaired
    // project.json brings it back), it just gets no tools.
    expect(initialWorkspace(frames, "ws-orphan").projectLink).toBeDefined();
    expect((init.projects as Project[]).map((p) => p.id)).toEqual(["proj-1"]);

    prompt("ws-lead", "hello");
    await waitForLaunch(1, "lead query");
    const lead = launches[0].panel;
    expect(lead, "lead launched without the panel MCP server after restart").toBeDefined();
    expect(lead!.instructions).toContain('project "demo"');
    // Past the 2048 characters the CLI would cut them at.
    expect(lead!.instructions.length).toBeGreaterThan(2048);
    const tools = Object.fromEntries(lead!.tools.map((t) => [t.name, t]));
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(["message_session"]));

    const reply = await tools.message_session.handler({
      session_id: "ws-w",
      message: "please rebase",
    });
    expect(reply.content[0].text).toBe('Sent to "worker".');
    await waitForLaunch(2, "worker query");
    expect(launches[1].cwd).toBe(root);
    expect(launches[1].panel?.tools.map((t) => t.name)).toEqual(workerBoardToolNames);
    await waitForFrame("new_message", "delivered frame", (f) => f.workspaceId === "ws-w");
    expect(frames).toContainEqual({ type: "workspace_unarchived", workspaceId: "ws-w" });
    const delivered = frames.find(workspaceFrame("new_message", "ws-w"))!.message;
    expect(delivered).toMatchObject({
      content: "please rebase",
      status: "starting",
      from: { workspaceId: "ws-lead", role: "lead" },
    });
    await stopQuietly();
    const saved = readState(base, "ws-w");
    expect(saved.archivedAt).toBeNull();
    expect(saved.messages!.map((m) => m.id).slice(0, 2)).toEqual(["h1", "h2"]);
    expect(saved.messages!.some((m) => m.from?.role === "lead")).toBe(true);
  });

  it("delivers the final Lead reply only when the reporting worker settles after the Lead", async () => {
    const { start } = seed();
    const push = capturePushes();
    const { prompt } = await start();
    prompt("ws-live", "Finish the report");
    await waitForLaunch(1, "worker launch");
    const worker = launches[0];
    await worker
      .panel!.tools.find((tool) => tool.name === "finish_task")!
      .handler({ summary: "Ready." });
    await waitForLaunch(2, "Lead launch");
    const lead = launches[1];
    lead.emit({ kind: "text_delta", content: "**Ready to merge**." });
    lead.emit({ kind: "result", content: "" });
    expect(push).not.toHaveBeenCalled();
    worker.emit({ kind: "result", content: "" });
    await until(() => push.mock.calls.length > 0, "deferred notification");
    expect(push.mock.calls.flat()).toEqual([
      { wsId: "ws-lead", trigger: "reply", body: "Ready to merge." },
    ]);
  });

  it("shows a worker waiting for the user to a client that connects, and once restored", async () => {
    const { base, start } = seed();
    const push = capturePushes();
    const waiting = (agentId: string) => [
      historyMessage(`${agentId}-t`, "do it", 1000, {
        kind: "user",
        agentId: null,
        from: { workspaceId: "ws-lead", name: "lead", role: "lead" },
      }),
      historyMessage(`${agentId}-r`, "Which branch?", 1001, { agentId }),
    ];
    historyOf(base).save("ws-live", waiting("a-live"), "all");
    historyOf(base).save("ws-w", waiting("a-w"), "all");
    closeHistory(base);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, port, prompt } = await start();
    expect(initialWorkspace(frames, "ws-live").awaitsUser).toBe(true);
    expect(initialWorkspace(frames, "ws-w").awaitsUser).toBeUndefined();
    expect(initialWorkspace(frames, "ws-lead").awaitsUser).toBeUndefined();

    // The user writes to it: what a client that connects now gets, the
    // first is told too.
    prompt("ws-live", "main");
    await waitForLaunch(1, "the turn");
    const other = new WebSocket(`ws://127.0.0.1:${port}/`);
    const got: Array<Record<string, unknown>> = [];
    other.on("message", (raw: Buffer) => got.push(JSON.parse(raw.toString()) as never));
    await until(() => got.some((f) => f.type === "init"), "the second client's list");
    other.close();
    expect(initialWorkspace(got, "ws-live").awaitsUser).toBeUndefined();
    const told = () => {
      const updates = workspaceUpdates(frames, "ws-live");
      return updates.length > 0 && updates[updates.length - 1].awaitsUser === undefined;
    };
    await until(told, "the first client told it no longer waits");

    send({ type: "unarchive_workspace", workspaceId: "ws-w" });
    const updated = () => workspaceUpdates(frames, "ws-w");
    await until(() => updated().length > 0, "the restored worker's update");
    expect(updated()[0].awaitsUser).toBe(true);
    expect(push).not.toHaveBeenCalled(); // History load, restore, and both init snapshots.
    launches[0].emit({ kind: "text_delta", content: "Which revision?" });
    expect(push).not.toHaveBeenCalled();
    launches[0].emit({ kind: "result", content: "" });
    await until(() => push.mock.calls.length > 0, "live worker notification");
    expect(push.mock.calls.flat()).toEqual([
      { trigger: "yourTurn", wsId: "ws-live", body: "Waiting for your reply" },
    ]);
  });

  it("reconciles a lead's persisted wait before showing a new dialog to connected clients", async () => {
    const { base, start } = seed();
    saveWorkspace(base, {
      ...readState(base, "ws-lead"),
      attention: { unread: 0, awaitsUser: true },
    });
    closeHistory(base);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames } = await start();
    expect(initialWorkspace(frames, "ws-lead").awaitsUser).toBeUndefined();
    sessionsByAgent.get("a-lead")!.emit("ui_dialog_request", {
      workspaceId: "ws-lead",
      agentId: "a-lead",
      processGeneration: 1,
      requestId: "new-dialog",
    });
    const update = () =>
      workspaceUpdates(frames, "ws-lead").find((workspace) => workspace.awaitsUser);
    await until(() => Boolean(update()), "live lead wait");
    expect(update()).toMatchObject({ unread: 1, awaitsUser: true });
  });

  it("projects the remaining queue when a client cancels or removes an agent", async () => {
    const { startQuietly } = seed();
    const { frames, send } = await startQuietly();
    const workspaceId = "ws-live";
    send({ type: "send_message", workspaceId, content: "First turn" });
    await waitForLaunch(1, "first turn");
    const queued = (content: string) =>
      frames.find(
        (f) =>
          f.type === "new_message" &&
          f.workspaceId === workspaceId &&
          (f.message as Message).content === content &&
          f.queued === true,
      )?.message as Message | undefined;
    for (const content of ["Cancel", "Remove with agent"]) {
      send({ type: "send_message", workspaceId, content });
      await until(() => Boolean(queued(content)), `queued ${content}`);
      const messageId = queued(content)!.id;
      if (content === "Cancel") send({ type: "cancel_queued", workspaceId, messageId });
      else send({ type: "remove_agent", workspaceId, agentId: "a-live" });
      const removed = () =>
        frames.find(
          (f) =>
            f.type === "message_removed" &&
            f.workspaceId === workspaceId &&
            f.messageId === messageId,
        );
      await until(() => Boolean(removed()), `removed ${content}`);
      expect(removed()).toMatchObject({ queued: false });
    }
  });

  it("has the projects check a worker whose turn ended or who went idle", async () => {
    const { start } = seed();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const idle = vi.spyOn(ProjectManager.prototype, "workerIdle");
    const { send, stop } = await start();
    try {
      send({ type: "abort", workspaceId: "ws-live" });
      await until(() => idle.mock.calls.length > 0, "the check");
      expect(idle.mock.calls[0][0].id).toBe("ws-live");
    } finally {
      await stop();
      idle.mockRestore();
      log.mockRestore();
    }
  });

  it("saves a worker's turn a shutdown cut off as cut by the restart, and what drove it", async () => {
    const { base, startQuietly } = seed();
    const { send, stopQuietly } = await startQuietly();
    send({ type: "send_message", workspaceId: "ws-lead", content: "hello" });
    await waitForLaunch(1, "lead query");
    const tools = Object.fromEntries(launches[0].panel!.tools.map((t) => [t.name, t]));
    await tools.message_session.handler({ session_id: "ws-live", message: "build it" });
    await waitForLaunch(2, "worker query");
    await stopQuietly();
    const saved = readState(base, "ws-live");
    const asked = saved.messages!.find((m) => m.content === "build it")!;
    expect(saved.agents[0].delivered).toMatchObject({ id: asked.id, stopped: "restart" });
  });

  for (const { name, seedOptions, firstLaunchAfter, checkSpacing, checkPersistedRetry } of [
    {
      name: "retries the turns a rate limit paused before the restart, one at a time",
      seedOptions: { livePaused: 7000 },
      firstLaunchAfter: 7000,
      checkSpacing: true,
      checkPersistedRetry: true,
    },
    {
      name: "retries a turn whose limit has reset without waiting behind another's retry hours away",
      seedOptions: { livePaused: 3600_000, orphanPaused: -1000 },
      firstLaunchAfter: 1000,
      checkSpacing: false,
      checkPersistedRetry: false,
    },
    {
      name: "starts a queued message and a due retry one slot apart",
      seedOptions: { liveQueued: true, orphanPaused: -1000 },
      firstLaunchAfter: 1000,
      checkSpacing: true,
      checkPersistedRetry: false,
    },
  ]) {
    it(name, async () => {
      useRecoveryClock();
      const { base, root, start } = seed(seedOptions);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const { stop } = await start();
      await vi.advanceTimersByTimeAsync(firstLaunchAfter);
      expect(launches).toHaveLength(1);
      if (checkPersistedRetry) expect(launches[0].cwd).toBe(root);
      if (checkSpacing) {
        // The other turn still waits for its own slot (15s spacing).
        await vi.advanceTimersByTimeAsync(2500);
        expect(launches).toHaveLength(1);
      }
      if (checkPersistedRetry) {
        await stop();
        log.mockRestore();
        expect(readState(base, "ws-live").agents[0].pausedUntil).toBeUndefined();
      }
    });
  }

  it("runs no retry for a worker archived while it waited for it", async () => {
    useRecoveryClock();
    const { base, startQuietly } = seed({ livePaused: -1000 });
    const { frames, send, stopQuietly } = await startQuietly();
    send({ type: "archive_workspace", workspaceId: "ws-live" });
    send({ type: "archive_workspace", workspaceId: "ws-orphan" });
    await until(() => framesOfType(frames, "workspace_archived").length === 2, "workers archived");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(launches).toEqual([]);
    await stopQuietly();
    expect(readState(base, "ws-live").agents[0].pausedUntil).toBeUndefined();
  });

  it("archives a lead only with its project, which a session opened again brings back", async () => {
    const { base, startQuietly } = seed();
    const { frames, send, waitForFrame, stopQuietly } = await startQuietly();
    const archived = () => framesOfType(frames, "workspace_archived").map((f) => f.workspaceId);
    const project = () =>
      framesOfType(frames, "project_updated").at(-1)?.project as { archivedAt?: number };
    send({ type: "archive_workspace", workspaceId: "ws-lead" });
    await waitForFrame("error", "the refusal");
    expect(frames.find((f) => f.type === "error")!.message).toBe(
      "A lead goes with its project: archive the project",
    );
    expect(archived()).toEqual([]);

    const beforeArchive = frames.length;
    send({ type: "archive_project", projectId: "proj-1", archived: true });
    await until(
      () => archived().length === 2 && hasFrame(frames.slice(beforeArchive), "project_updated"),
      "the project's sessions archived",
    );
    expect(archived().sort()).toEqual(["ws-lead", "ws-live"]);
    expect(project().archivedAt).toBeGreaterThan(0);

    const unarchived = () => framesOfType(frames, "workspace_unarchived").map((f) => f.workspaceId);
    send({ type: "unarchive_workspace", workspaceId: "ws-w" });
    await until(
      () => project()?.archivedAt === null && unarchived().length === 2,
      "the project back",
    );
    expect(unarchived().sort()).toEqual(["ws-lead", "ws-w"]);
    await stopQuietly();
    expect(readState(base, "ws-lead").archivedAt).toBeNull();
    expect(readState(base, "ws-live").archivedAt).toBeGreaterThan(0);
  });

  it("archives at startup the sessions an archived project still had live", async () => {
    const { base, startQuietly } = seed();
    const file = path.join(base, "projects", "proj-1", "project.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...saved, archivedAt: 5 }));
    const { stopQuietly } = await startQuietly();
    await stopQuietly();
    for (const id of ["ws-lead", "ws-live"]) {
      expect(readState(base, id).archivedAt).toBeGreaterThan(0);
    }
  });

  it("runs a new lead and its workers on the default Codex model unless asked otherwise", async () => {
    const { base, startQuietly } = seed();
    const { frames, send, prompt } = await startQuietly();
    const root = path.join(base, "other");
    fs.mkdirSync(root);
    send({ type: "create_project", name: "other", path: root });
    const created = () =>
      frames.find(
        (f) => f.type === "workspace_created" && (f.workspace as { cwd: string }).cwd === root,
      );
    await until(() => created() !== undefined, "the new lead");
    const leadId = (created()!.workspace as { id: string }).id;
    prompt(leadId, "hello");
    await waitForLaunch(1, "lead query");
    expect(launches[0]).toMatchObject({ model: "gpt-6-astra", effort: undefined });

    const start_session = launches[0].panel!.tools.find((t) => t.name === "start_session")!;
    await start_session.handler({ title: "w", cwd: ".", task: "t" });
    await waitForLaunch(2, "worker query");
    expect(launches[1]).toMatchObject({ model: "gpt-6-astra", effort: undefined });
  });

  it("purges archived workers but never an archived lead, and the board forgets them", async () => {
    const { base, start } = seed({ leadArchived: true });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop, waitForFrame } = await start();
    try {
      send({ type: "purge_archived" });
      await until(
        () =>
          hasFrame(frames, "workspace_deleted", (f) => f.workspaceId === "ws-w") &&
          hasFrame(frames, "project_updated"),
        "worker purge",
      );
      expect(framesOfType(frames, "workspace_deleted")).toEqual([
        { type: "workspace_deleted", workspaceId: "ws-w" },
      ]);
      expect(hasFrame(frames, "project_deleted")).toBe(false);
      const updated = framesOfType(frames, "project_updated").pop()!;
      expect((updated.project as { objectives: Objective[] }).objectives[0].sessions).toEqual([
        "ws-live",
      ]);

      // Deleting the project unlinks its live worker; that survives a restart.
      send({ type: "delete_project", projectId: "proj-1" });
      await waitForFrame("project_deleted", "project delete");
      expect(frames).toContainEqual({ type: "workspace_deleted", workspaceId: "ws-lead" });
    } finally {
      await stop();
    }
    const again = await start();
    try {
      const { init } = again;
      const infos = init.workspaces as Array<{
        id: string;
        cwd: string;
        projectLink?: { projectId: string; role: string };
      }>;
      expect(fs.existsSync(path.join(base, "projects", "proj-1"))).toBe(false);
      // Every workspace belongs to its folder's project: the deleted project's
      // live worker joins a new one, with a fresh lead and no memory.
      const live = infos.find((w) => w.id === "ws-live")!;
      const projects = init.projects as Array<Project & { objectives: unknown[] }>;
      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({ root: live.cwd, objectives: [] });
      expect(projects[0].archivedAt ?? null).toBeNull();
      expect(live.projectLink).toEqual({
        projectId: projects[0].id,
        role: "worker",
        unreported: true,
      });
      expect(infos.map((w) => w.id)).toContain(projects[0].leadWorkspaceId);
    } finally {
      await again.stop();
      log.mockRestore();
    }
  });
});

describe("rate limits on the server", () => {
  const limit = (rateLimitType: string, resetsAt?: number) => ({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      rateLimitType,
      ...(resetsAt !== undefined && { resetsAt }),
    },
    session_id: "s",
  });
  const result = (text: string) => ({
    type: "result",
    subtype: "success",
    result: text,
    session_id: "s",
  });
  // The API-error message the CLI ends each refused turn with (snap
  // fixture claude/usage-limit).
  const refused = {
    type: "assistant",
    message: { content: [{ type: "text", text: "You've hit your session limit · resets 1:50am" }] },
    parent_tool_use_id: null,
    error: "rate_limit",
    session_id: "s",
  };
  const paused = (frames: Array<Record<string, unknown>>) =>
    newMessageFrames(frames)
      .map((message) => message.content)
      .filter((c) => c.includes("hit the 5-hour limit") || c.includes("hit the weekly limit"));

  const weeklyLimitConfig = '[accounts.other]\noauth_token = "t"\n';
  const startOriginalTurn = async (prompt: Awaited<ReturnType<typeof start>>["prompt"]) => {
    prompt("ws-live", "P");
    await until(() => launches[0]?.prompts.length === 1, "the turn");
    return launches[0];
  };
  const pauseOnRefusal = async (launch: Launch, frames: Array<Record<string, unknown>>) => {
    launch.emit(refused);
    launch.emit({ ...result("limit"), is_error: true });
    await until(() => paused(frames).length > 0, "the pause");
  };

  it.each(["carry on", "queued", "retry original", "stop", "archive"])(
    "restores the turn-final recovery mode at reset: %s",
    async (mode) => {
      useRecoveryClock();
      const { base, start } = seed();
      let s = await start();
      s.send({ type: "send_message", workspaceId: "ws-live", content: "original" });
      await until(() => launches[0]?.prompts.length === 1, "original prompt");
      const session = sessionsByAgent.get("a-live")!;
      const resetsAt = (Date.now() + 120_000) / 1000;
      if (mode !== "retry original") {
        session.emit("event", {
          kind: "tool_use",
          toolName: "write",
          toolUseId: "t",
          content: "write",
        });
        session.emit("event", { kind: "tool_result", toolUseId: "t", content: "saved once" });
      }
      session.emit("event", { kind: "text_delta", content: "refused" });
      session.isRunning = false;
      session.emit("event", { kind: "error", content: "real provider error" }, undefined, {
        resetsAt,
        refusalText: "refused",
      });
      const ws = s.server["workspaces"].get("ws-live")!;
      if (mode === "queued")
        expect(
          ws.deliver(
            "new task",
            { role: "panel", workspaceId: "ws-lead", name: "Panel" },
            "new task",
          ),
        ).toBe("queued");
      if (mode === "stop") ws.abortAll();
      if (mode === "archive") {
        s.send({ type: "archive_workspace", workspaceId: "ws-live" });
        await until(() => ws.isArchived, "archive");
      }
      await s.stop();
      const state = readState(base, "ws-live");
      const reply = state.messages!.find((m) => m.content === "refused")!;
      expect(reply.events).toContainEqual(
        expect.objectContaining({ kind: "error", content: "real provider error" }),
      );
      if (mode !== "retry original")
        expect(reply.events).toContainEqual(expect.objectContaining({ toolResult: "saved once" }));
      expect(state.agents[0].pausedUntil).toBe(
        ["stop", "archive"].includes(mode) ? undefined : resetsAt * 1000,
      );
      expect(state.agents[0].lastEnvelope?.text).toBe(
        mode === "retry original" ? "original" : undefined,
      );
      s = await start();
      await vi.advanceTimersByTimeAsync(119_999);
      expect(launches.flatMap((l) => l.prompts)).toEqual(["original"]);
      await vi.advanceTimersByTimeAsync(200_000);
      expect(launches.flatMap((l) => l.prompts).slice(1)).toEqual(
        mode === "queued"
          ? ["new task"]
          : mode === "retry original"
            ? ["original"]
            : mode === "carry on"
              ? ["[From the panel] A usage limit cut your turn off. Carry on where you left off."]
              : [],
      );
    },
  );

  it("lets the retry the user's message started run after a weekly limit without account failover", async () => {
    useRecoveryClock();
    const { start, writeConfig } = seed();
    writeConfig(weeklyLimitConfig);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, prompt } = await start();
    await startOriginalTurn(prompt);
    launches[0].emit(limit("seven_day"));
    await pauseOnRefusal(launches[0], frames);
    prompt("ws-live", "U");
    await until(() => launches[0].prompts.length === 2, "the retry");
    await vi.advanceTimersByTimeAsync(1500);
    expect(launches.map((l) => l.prompts)).toEqual([["P", "P"]]);
    launches[0].emit(result("done"));
    await vi.advanceTimersByTimeAsync(0);
    await until(() => launches[0].prompts.length === 3, "the user's message");
    expect(launches[0].prompts).toEqual(["P", "P", "U"]);
  });

  it("waits a Codex weekly limit out to its reset without account failover", async () => {
    useRecoveryClock();
    const { base, start, writeConfig } = seed();
    writeConfig(weeklyLimitConfig);
    const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86400;
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, prompt } = await start();
    await startOriginalTurn(prompt);
    launches[0].emit({
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "seven_day", resetsAt },
    });
    launches[0].emit({ ...result("limit"), is_error: true });
    await until(() => paused(frames).length > 0, "the pause");
    await vi.advanceTimersByTimeAsync(500);
    expect(readState(base, "ws-live").agents[0].pausedUntil).toBeGreaterThanOrEqual(
      resetsAt * 1000 + 60_000,
    );
    expect(launches).toHaveLength(1);
  });

  it("tells the agent to carry on after a limit on a turn the CLI started itself", async () => {
    const { base, startQuietly } = seed();
    const { frames, prompt, stopQuietly } = await startQuietly();
    const q = await startOriginalTurn(prompt);
    q.emit(result("done"));
    q.emit(limit("five_hour"));
    await pauseOnRefusal(q, frames);
    expect(paused(frames)[0]).toContain("it will be told to carry on at");
    await stopQuietly();
    const saved = readState(base, "ws-live").agents[0];
    expect(saved.pausedUntil).toBeDefined();
    expect(saved.lastEnvelope).toBeUndefined();
  });

  it("reports a wake-up the limit refuses while the retry waits, and keeps that retry", async () => {
    useRecoveryClock();
    const { base, startQuietly } = seed();
    const { frames, prompt, stopQuietly } = await startQuietly();
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const q = await startOriginalTurn(prompt);
    q.emit(limit("five_hour", resetsAt));
    await pauseOnRefusal(q, frames);
    // A wake-up: the CLI sends no rate_limit_event again, only the refusal.
    // The retry it waits for stands, start slot and all.
    const slots = vi.spyOn(ProjectManager.prototype, "takeStartSlot");
    q.emit(refused);
    q.emit({ ...result("Usage limit reached (five-hour)"), is_error: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(paused(frames)).toHaveLength(1);
    expect(slots).not.toHaveBeenCalled();
    slots.mockRestore();
    await stopQuietly();
    const saved = readState(base, "ws-live");
    const replies = saved.messages!.filter((m) => m.kind === "agent");
    expect(replies.map((m) => m.status)).toEqual(["error", "error"]);
    expect(replies[1].events?.find((e) => e.kind === "error")?.content).toContain(
      "Usage limit reached (five-hour)",
    );
    expect(saved.agents[0]).toMatchObject({
      pausedUntil: resetsAt * 1000 + 60_000,
      lastEnvelope: { text: "P" },
    });
    expect(saved.agents[0].lastEnvelope?.inputId).toBe(
      saved.messages!.find((m) => m.content === "P")?.id,
    );
  });

  it("pauses for no 429 while no usage limit stands", async () => {
    const { base, startQuietly } = seed();
    const { frames, waitForFrame, prompt, stopQuietly } = await startQuietly();
    await startOriginalTurn(prompt);
    const busy = "API Error: Server is temporarily limiting requests (not your usage limit)";
    launches[0].emit({ ...refused, message: { content: [{ type: "text", text: busy }] } });
    launches[0].emit({ ...result(busy), is_error: true });
    await waitForFrame("message_done", "turn done");
    expect(paused(frames)).toEqual([]);
    await stopQuietly();
    const saved = readState(base, "ws-live");
    expect(saved.agents[0].pausedUntil).toBeUndefined();
    const reply = saved.messages!.find((m) => m.kind === "agent");
    expect(reply?.events?.find((e) => e.kind === "error")?.content).toContain(
      "not your usage limit",
    );
  });

  it("waits half an hour, not a minute, when a refusal names a reset already past", async () => {
    useRecoveryClock();
    const { base, startQuietly } = seed();
    const { frames, prompt, stopQuietly } = await startQuietly();
    const before = Date.now();
    await startOriginalTurn(prompt);
    launches[0].emit(limit("five_hour", Math.floor(before / 1000) - 600));
    await pauseOnRefusal(launches[0], frames);
    await stopQuietly();
    const retryAt = readState(base, "ws-live").agents[0].pausedUntil!;
    expect(retryAt - before).toBeGreaterThanOrEqual(30 * 60_000);
  });

  it("saves the workspace once its retry has gone", async () => {
    useRecoveryClock();
    const { base, startQuietly } = seed({ livePaused: -1000 });
    await startQuietly();
    await vi.advanceTimersByTimeAsync(1000);
    expect(launches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(readState(base, "ws-live").agents[0].pausedUntil).toBeUndefined();
  });

  it("keeps API-key Codex models enabled but excludes the account from quota reads and retries", async () => {
    useRecoveryClock();
    const { start } = seed();
    const readLimits = vi.spyOn(codex, "readCodexRateLimits").mockResolvedValue(null);
    const { server, send, init, waitForFrame } = await start();
    const isNeutral = (quota: QuotaState) =>
      quota.rows.some((r) => r.provider === "native-codex" && r.reason === "not configured");
    expect(init.codexAuth).toMatchObject({ authenticated: true, accountType: "apiKey" });
    expect(init.models).toContainEqual(expect.objectContaining({ backend: "codex" }));
    expect(isNeutral(init.quota as QuotaState)).toBe(true);
    send({ type: "refresh_quota", force: true });
    await waitForFrame(
      "quota_snapshot",
      "API-key quota refresh",
      (f) => !(f.quota as QuotaState).refreshing,
    );
    send({ type: "recheck_codex_auth" });
    await waitForFrame("codex_auth_update", "API-key recheck");
    await vi.advanceTimersByTimeAsync(4 * QUOTA_AUTO_REFRESH_INTERVAL);
    expect(readLimits).not.toHaveBeenCalled();
    expect(isNeutral(server["quota"].state())).toBe(true);
  });

  it("gates unauthenticated Codex models and quota on startup, keeps Pi openai-codex/*, and unlocks live via recheck_codex_auth", async () => {
    const { start, writeConfig } = seed();
    writeConfig("[pi]\n");
    const piCatalog = vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      {
        id: "openai-codex/gpt-5.4",
        provider: "openai-codex",
        modelId: "gpt-5.4",
        name: "GPT-5.4 (Pi)",
        effortLevels: ["low", "high"],
      },
    ]);
    let authenticated = false;
    const probeSpy = vi.spyOn(codex, "probeCodexAuth").mockImplementation(() =>
      Promise.resolve({
        cliAvailable: true,
        authenticated,
        status: authenticated ? "authenticated" : "unauthenticated",
        accountType: authenticated ? "chatgpt" : null,
        checkedAt: Date.now(),
      }),
    );
    const readLimitsSpy = vi.spyOn(codex, "readCodexRateLimits").mockResolvedValue({
      limitId: "codex",
      planType: "plus",
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null },
      secondary: null,
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { frames, send, stop, init, waitForFrame } = await start();
    const hasCodexAuth = (events: Frame[], authenticated: boolean) =>
      hasFrame(
        events,
        "codex_auth_update",
        (f) => (f.codexAuth as { authenticated?: boolean }).authenticated === authenticated,
      );
    const hasCodexCatalog = (events: Frame[], enabled: boolean) =>
      hasFrame(
        events,
        "models_update",
        (f) =>
          (f.models as Array<{ backend: string }>).some((m) => m.backend === "codex") === enabled,
      );
    const hasCodexQuota = (
      events: Frame[],
      matches: (row: QuotaState["rows"][number]) => boolean,
    ) =>
      hasFrame(events, "quota_snapshot", (f) =>
        (f.quota as QuotaState).rows.some((row) => row.provider === "native-codex" && matches(row)),
      );
    const latestModels = () =>
      framesOfType(frames, "models_update").at(-1)?.models as Array<{
        id: string;
        backend: string;
      }>;
    try {
      expect(init.codexAuth).toMatchObject({ cliAvailable: true, authenticated: false });
      const initModels = init.models as Array<{ id: string; backend: string }>;
      expect(initModels.some((m) => m.backend === "codex")).toBe(false);
      expect(initModels).toContainEqual(
        expect.objectContaining({ id: "openai-codex/gpt-5.4", backend: "pi" }),
      );
      expect((init.quota as QuotaState).rows).toContainEqual(
        expect.objectContaining({
          provider: "native-codex",
          availability: "unavailable",
          reason: "not configured",
        }),
      );

      // Refreshing quota while unauthenticated does not invoke readCodexRateLimits.
      send({ type: "refresh_quota", force: true });
      await waitForFrame(
        "quota_snapshot",
        "unauthenticated quota refresh",
        (f) => (f.quota as QuotaState).refreshing === false,
      );
      expect(readLimitsSpy).not.toHaveBeenCalled();

      // Sign in and request an on-demand re-check without restarting the server.
      authenticated = true;
      send({ type: "recheck_codex_auth" });
      await until(
        () =>
          hasCodexAuth(frames, true) &&
          hasCodexCatalog(frames, true) &&
          hasCodexQuota(frames, (row) => row.availability === "available"),
        "live codex unlock after re-check",
      );

      expect(probeSpy).toHaveBeenCalledTimes(2);
      expect(readLimitsSpy).toHaveBeenCalledTimes(1);
      expect(latestModels()).toContainEqual(
        expect.objectContaining({ id: "gpt-6-astra", backend: "codex" }),
      );
      expect(latestModels()).toContainEqual(
        expect.objectContaining({ id: "openai-codex/gpt-5.4", backend: "pi" }),
      );

      // Signing back out re-gates native Codex models & quota without touching Pi openai-codex/*.
      authenticated = false;
      const beforeSignoutCount = frames.length;
      send({ type: "recheck_codex_auth" });
      await until(() => {
        const fresh = frames.slice(beforeSignoutCount);
        return (
          hasCodexAuth(fresh, false) &&
          hasCodexCatalog(fresh, false) &&
          hasCodexQuota(
            fresh,
            (row) =>
              row.availability === "unavailable" &&
              row.reason === "not configured" &&
              row.observedAt > 0,
          )
        );
      }, "live codex lock after sign-out re-check");
      expect(latestModels()).toContainEqual(
        expect.objectContaining({ id: "openai-codex/gpt-5.4", backend: "pi" }),
      );
    } finally {
      piCatalog.mockRestore();
      await stop();
      log.mockRestore();
    }
  });

  it("refreshes Pi package exclusions and runtime config on restore and config.toml reload", async () => {
    const { base, root, start } = seed();
    const piAgent: AgentState = {
      ...agent("a-pi", "Lead", root),
      model: "openai-codex/gpt-5.4",
      session: {
        ...agent("a-pi", "Lead", root).session,
        config: {
          cwd: root,
          backend: "pi",
          model: "openai-codex/gpt-5.4",
          piPackages: ["stale-pkg"],
          piExcludePackages: ["nzh10-skills"],
          piOffline: false,
          piAcp: { permissions: "default" },
        },
      },
    };
    const codexAgent = agent("a-codex", "Codex", root);
    const wsState: WorkspaceState = {
      id: "ws-pi-restore",
      name: "pi restore",
      project: "repo",
      hostId: "local",
      cwd: root,
      agents: [piAgent, codexAgent],
      createdAt: 1,
      archivedAt: null,
      messages: [],
    };
    saveWorkspace(base, wsState);
    saveIndex(base, ["ws-lead", "ws-w", "ws-live", "ws-orphan", "ws-pi-restore"]);
    fs.writeFileSync(
      path.join(base, "config.toml"),
      [
        "[pi]",
        'exclude_packages = ["nzh10-skills", "pi-btw", "pi-intercom"]',
        "offline = true",
        "[pi.acp]",
        'permissions = "yolo"',
      ].join("\n") + "\n",
    );

    const piCatalog = vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([
      {
        id: "openai-codex/gpt-5.4",
        provider: "openai-codex",
        modelId: "gpt-5.4",
        name: "GPT-5.4",
        reasoning: true,
      },
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { stop } = await start();
    try {
      const restoredPi = sessionsByAgent.get("a-pi")!;
      expect(restoredPi.getState().config).toMatchObject({
        backend: "pi",
        piPackages: undefined,
        piExcludePackages: ["nzh10-skills", "pi-btw", "pi-intercom"],
        piOffline: true,
        piAcp: { permissions: "yolo" },
      });
      const restoredCodex = sessionsByAgent.get("a-codex")!;
      expect(restoredCodex.getState().config.piExcludePackages).toBeUndefined();
      expect(restoredCodex.getState().config.piAcp).toBeUndefined();

      const configPath = path.join(base, "config.toml");
      fs.writeFileSync(
        configPath,
        [
          "[pi]",
          'packages = ["npm:pi-subagents"]',
          'exclude_packages = ["nzh10-skills", "reply-review"]',
          "offline = false",
          "[pi.acp]",
          'permissions = "default"',
        ].join("\n") + "\n",
      );
      const bumped = new Date(Date.now() + 5000);
      fs.utimesSync(configPath, bumped, bumped);
      await until(
        () => restoredPi.getState().config.piOffline === false,
        "config.toml hot reload of Pi session config",
      );
      expect(restoredPi.getState().config).toMatchObject({
        piPackages: ["npm:pi-subagents"],
        piExcludePackages: ["nzh10-skills", "reply-review"],
        piOffline: false,
        // Service-level ACP policy remains fixed for the lifetime of the server process.
        piAcp: { permissions: "yolo" },
      });
      expect(restoredCodex.getState().config.piPackages).toBeUndefined();

      // Removing [pi] must clear reloadable Pi fields without dropping startup ACP policy.
      fs.writeFileSync(configPath, "[server]\n");
      const bumped2 = new Date(Date.now() + 10_000);
      fs.utimesSync(configPath, bumped2, bumped2);
      await until(
        () => restoredPi.getState().config.piPackages === undefined,
        "config.toml hot reload after removing [pi]",
      );
      expect(restoredPi.getState().config).toMatchObject({
        piPackages: undefined,
        piExcludePackages: undefined,
        piOffline: undefined,
        piAcp: { permissions: "yolo" },
      });
    } finally {
      piCatalog.mockRestore();
      await stop();
      log.mockRestore();
    }
  });
});
