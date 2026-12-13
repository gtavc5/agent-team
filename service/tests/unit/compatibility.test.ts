import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { testDirectory } from "./helpers/temp-directory";
import * as path from "node:path";
import { LocalHost } from "../../src/session/host";
import { PiSession } from "../../src/session/pi";
import { completedCompaction } from "../../src/session/pi-compaction";
import type { SessionConfig, SessionState } from "../../src/session/types";
import { mergeLocalCommands } from "../../src/server/commands";
import { Server } from "../../src/server/server";
import { emptyUsage, FakeHost } from "./fakes";
import { createWorkspace } from "./helpers/workspace-fixture";
import {
  closeHistory,
  loadWorkspaceMessages,
  readWorkspaceMetadata,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { summarizeEvent } from "../../src/workspace/summary";
import {
  isContextClearedMessage,
  isInterruptedMessage,
  type Message,
  type MessageOrigin,
  type WorkspaceState,
} from "../../src/workspace/types";
import { originLabel as serverOriginLabel, Workspace } from "../../src/workspace/workspace";
import { INTERRUPTED_REPLY_MARKER, isForkableAnchorReply } from "../../../shared/aside";
import { isCompletedCompactEvent } from "../../../shared/stream-events";
import { originLabel as webviewOriginLabel } from "../../../webview/src/domain/client";
import { yaatLayout } from "../../src/storage/layout";
import type { WorkspaceRegistry } from "../../src/server/workspace-registry";

function state(backend: string | undefined): SessionState {
  return {
    sessionId: `historic-${backend}`,
    config: {
      cwd: "/historic",
      backend: backend as SessionConfig["backend"],
      model: "historic-model",
      goal: "retained history",
    },
    usage: { ...emptyUsage },
  };
}

function serverDirs() {
  const base = testDirectory("compatibility-server-");
  const web = path.join(base, "web");
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  return { base, web };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("../../src/config/codex-binary");
  vi.resetModules();
});

describe("backend validation", () => {
  it.each(["claude", "cursor", "agy", "removed-backend", "unknown", undefined])(
    "rejects %s on both create and restore",
    (backend) => {
      const host = new LocalHost("local", "Local");
      expect(() => host.createSession("agent", state(backend).config)).toThrow(
        /cannot create new sessions/,
      );
      expect(() => host.restoreSession("agent", state(backend))).toThrow(
        /cannot create new sessions/,
      );
    },
  );

  it("creates and restores an active Pi backend", async () => {
    const host = new LocalHost("local", "Local");
    expect(host.createSession("pi-new", { cwd: "/tmp", backend: "pi" })).toBeInstanceOf(PiSession);
    const restored = host.restoreSession("pi-saved", state("pi"));
    expect(restored).toBeInstanceOf(PiSession);
    expect(restored.sessionId).toBe("historic-pi");
    await host.close();
  });
});

describe("server and command compatibility", () => {
  it("isolates an unsupported workspace without discarding its durable state", async () => {
    const { base, web } = serverDirs();
    const history: Message[] = [
      { id: "m-old", kind: "user", agentId: null, content: "keep", timestamp: 1, status: "done" },
    ];
    const retired: WorkspaceState = {
      id: "ws-retired",
      name: "Retired",
      project: "",
      hostId: "local",
      cwd: base,
      agents: [
        {
          id: "old",
          name: "Old",
          model: "historic-model",
          avatar: "",
          color: "",
          isDefault: true,
          session: state("claude"),
        },
      ],
      messages: history,
      createdAt: 1,
      archivedAt: 1,
    };
    const asideHistory: Message[] = [
      {
        id: "m-aside",
        kind: "user",
        agentId: null,
        content: "keep aside",
        timestamp: 2,
        status: "done",
      },
    ];
    const retiredAside: WorkspaceState = {
      id: "ws-retired-aside",
      name: "Retired Aside",
      project: "",
      hostId: "local",
      cwd: base,
      agents: [{ ...retired.agents[0], id: "aside-pi", name: "Indomitable", session: state("pi") }],
      messages: asideHistory,
      createdAt: 2,
      aside: {
        parentWorkspaceId: retired.id,
        anchorMessageId: "m-old",
        anchor: { messageId: "m-old", author: "You", content: "keep" },
        advisors: {},
      },
    };
    const healthy: WorkspaceState = {
      ...retired,
      id: "ws-pi",
      name: "Healthy Pi",
      agents: [{ ...retired.agents[0], id: "pi", name: "Pi", session: state("pi") }],
      messages: [],
      archivedAt: null,
    };
    saveWorkspace(base, retired);
    saveWorkspace(base, retiredAside);
    saveWorkspace(base, healthy);
    saveIndex(base, [retired.id, retiredAside.id, healthy.id]);
    closeHistory(base);
    const metadataFile = yaatLayout(base).workspaceMetadataFile(retired.id);
    const metadata = fs.readFileSync(metadataFile, "utf8");
    const asideMetadataFile = yaatLayout(base).workspaceMetadataFile(retiredAside.id);
    const asideMetadata = fs.readFileSync(asideMetadataFile, "utf8");
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = new Server(0, base, web);
    try {
      await server.listening;
      const { registry } = server as unknown as { registry: WorkspaceRegistry };
      expect(registry.root(healthy.id)).toBeDefined();
      expect(registry.any(retired.id)).toBeUndefined();
      expect(registry.any(retiredAside.id)).toBeUndefined();
      expect(errors).toHaveBeenCalledWith(
        '[state] ws-retired: backend "claude" is unsupported; workspace not restored',
      );
      expect(errors).toHaveBeenCalledWith(
        '[state] ws-retired-aside: parent workspace "ws-retired" is unsupported; aside not restored',
      );
      await server.close();
      expect(fs.readFileSync(metadataFile, "utf8")).toBe(metadata);
      expect(fs.readFileSync(asideMetadataFile, "utf8")).toBe(asideMetadata);
      expect([...readWorkspaceMetadata(base)].map((workspace) => workspace.id).sort()).toEqual([
        healthy.id,
        retired.id,
        retiredAside.id,
      ]);
      expect(loadWorkspaceMessages(base, retired.id)).toEqual(history);
      expect(loadWorkspaceMessages(base, retiredAside.id)).toEqual(asideHistory);
    } finally {
      await server.close();
      closeHistory(base);
    }
  });

  it("starts normally and exposes no Codex models without the Codex CLI", async () => {
    vi.doMock("../../src/config/codex-binary", () => ({
      codexBinary: () => {
        throw new Error("Codex CLI unavailable");
      },
    }));
    const { MODEL_OPTIONS } = await import("../../src/config/presets");
    expect(MODEL_OPTIONS).toEqual([]);
    const { Server: DegradedServer } = await import("../../src/server/server");
    const { base, web } = serverDirs();
    const server = new DegradedServer(0, base, web);
    await server.listening;
    await server.close();
  });

  it("supports /goal set, show, and clear on Codex and rejects non-Codex models", async () => {
    expect(mergeLocalCommands([])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "goal",
          source: "panel",
          argumentHint: "[objective|show|clear]",
        }),
      ]),
    );
    expect(
      mergeLocalCommands([
        { name: "goal", description: "ext", argumentHint: "", source: "extension" },
      ]),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "goal", source: "panel" }),
        expect.objectContaining({ name: "goal", source: "extension" }),
      ]),
    );

    const host = new FakeHost();
    const updated: Array<string | null> = [];
    const { ws } = createWorkspace(
      host,
      {
        onAgentUpdated: (_wsId, info) => updated.push(info.goal),
      },
      "gpt-6-astra",
    );
    const session = host.lastSession!;

    await ws.sendMessage("/goal");
    expect(session.sent).toEqual([]);
    expect(ws.messages.at(-1)?.content).toContain("has no active goal");

    await ws.sendMessage("/goal clear");
    expect(session.sent).toEqual([]);
    expect(ws.messages.at(-1)?.content).toContain("has no active goal");

    await ws.sendMessage("/goal finish everything");
    expect(session.getState().config.goal).toBe("finish everything");
    expect(ws.getState().agents[0].session.config.goal).toBe("finish everything");
    expect(ws.getInfo().agents[0].goal).toBe("finish everything");
    expect(updated).toEqual(["finish everything"]);
    expect(session.sent).toHaveLength(1);
    expect(session.sent[0]).toContain("create_goal");
    expect(session.sent[0]).toContain("Objective:\nfinish everything");
    expect(
      ws.messages.find((m) => m.kind === "user" && m.content === "/goal finish everything"),
    ).toBeTruthy();

    session.isRunning = false;
    session.emit("event", { kind: "result", content: "Started goal." });

    await ws.sendMessage("/goal show");
    expect(session.sent).toHaveLength(1);
    expect(ws.messages.at(-1)?.content).toContain("> finish everything");

    await ws.sendMessage("/goal clear");
    expect(session.getState().config.goal).toBeUndefined();
    expect(ws.getState().agents[0].session.config.goal).toBeUndefined();
    expect(ws.getInfo().agents[0].goal).toBeNull();
    expect(updated).toEqual(["finish everything", null]);
    expect(session.sent).toHaveLength(2);
    expect(session.sent[1]).toContain("update_goal");
    await ws.dispose();

    const piHost = new FakeHost();
    const { ws: piWs } = createWorkspace(piHost, {}, "antigravity-acp/gemini-4-neon", {
      backend: "pi",
    });
    await piWs.sendMessage("/goal finish everything");
    expect(piHost.lastSession?.sent).toEqual([]);
    expect(piHost.lastSession?.getState().config.goal).toBeUndefined();
    expect(piWs.messages.at(-1)?.content).toContain(
      "does not support goals; they are a Codex feature.",
    );
    await piWs.dispose();
  });

  it("disables macOS restart without restart_command and closes asynchronously", async () => {
    const { base, web } = serverDirs();
    const server = new Server(0, base, web);
    await server.listening;
    const close = vi.spyOn(server, "close");
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    try {
      await (server as unknown as { restartServer(): Promise<void> }).restartServer();
    } finally {
      platform.mockRestore();
    }
    expect(close).not.toHaveBeenCalled();
    const { httpServer } = server as unknown as { httpServer: { listening: boolean } };
    expect(httpServer.listening).toBe(true);

    const closing = server.close();
    expect(closing).toBeInstanceOf(Promise);
    await closing;
    expect(close).toHaveBeenCalledTimes(1);
    expect(httpServer.listening).toBe(false);
  });
});

describe("structured state fields, legacy disk compatibility, and unified originLabel", () => {
  it("handles both structured and legacy context-cleared messages identically", async () => {
    expect(
      isContextClearedMessage({
        kind: "system",
        content: "上下文已清空",
        systemKind: "context_cleared",
      }),
    ).toBe(true);
    expect(
      isContextClearedMessage({
        kind: "system",
        content: "A **Main** context cleared",
      }),
    ).toBe(true);
    expect(
      isContextClearedMessage({
        kind: "agent",
        content: "A **Main** context cleared",
      }),
    ).toBe(false);

    const host = new FakeHost();
    const { ws, agent, registry } = createWorkspace(host);
    ws.messages.push({
      id: "m-before-clear",
      kind: "agent",
      agentId: agent.id,
      content: "done",
      timestamp: 1,
      status: "done",
      context: { tokens: 1200, window: 10000 },
    });
    expect(ws.clearContext(agent.id)).toBe(true);
    const clearMsg = ws.messages.at(-1)!;
    expect(clearMsg.systemKind).toBe("context_cleared");
    expect(isContextClearedMessage(clearMsg)).toBe(true);

    // Persisting and reloading preserves structured systemKind; legacy messages without it also work.
    const dir = testDirectory("yaat-structured-compat-");
    const legacyState: WorkspaceState = {
      ...ws.getState(),
      messages: [
        ws.messages[0],
        {
          id: "m-legacy-clear",
          kind: "system",
          agentId: agent.id,
          content: `${agent.avatar} **${agent.name}** context cleared`,
          timestamp: 2,
          status: "done",
        },
      ],
    };
    try {
      saveWorkspace(dir, legacyState);
      closeHistory(dir);
      const reloaded = loadWorkspaceMessages(dir, ws.id);
      expect(isContextClearedMessage(reloaded[1])).toBe(true);
    } finally {
      closeHistory(dir);
    }

    const restored = Workspace.fromState(legacyState, registry);
    expect(restored.getInfo().agents[0].context).toBeUndefined();
    await ws.dispose();
    await restored.dispose();
  });

  it("handles both structured and legacy interrupted replies identically and emits interrupted on abort", async () => {
    expect(
      isInterruptedMessage({ content: "partial reply without English suffix", interrupted: true }),
    ).toBe(true);
    expect(
      isInterruptedMessage({
        content: `quoted ${INTERRUPTED_REPLY_MARKER}`,
        interrupted: false,
      }),
    ).toBe(false);
    expect(isInterruptedMessage({ content: `partial\n\n${INTERRUPTED_REPLY_MARKER}` })).toBe(true);
    expect(
      isForkableAnchorReply({
        kind: "agent",
        status: "done",
        content: "partial without suffix",
        interrupted: true,
      }),
    ).toBe(false);
    expect(
      isForkableAnchorReply({
        kind: "agent",
        status: "done",
        content: `partial\n\n${INTERRUPTED_REPLY_MARKER}`,
      }),
    ).toBe(false);

    const donePatches: Array<Record<string, unknown> | undefined> = [];
    const host = new FakeHost();
    const { ws, agent, registry } = createWorkspace(host, {
      onMessageDone: (_wsId, _msgId, _status, _content, _events, patch) => {
        donePatches.push(patch);
      },
    });
    const session = host.lastSession!;
    await ws.sendMessage("start", agent.id);
    session.emit("event", { kind: "text_delta", content: "working..." });
    ws.abortAgent(agent.id);

    const aborted = ws.messages.find((m) => m.kind === "agent")!;
    expect(aborted.interrupted).toBe(true);
    expect(aborted.content).toContain(INTERRUPTED_REPLY_MARKER);
    expect(isInterruptedMessage(aborted)).toBe(true);
    expect(donePatches.at(-1)).toMatchObject({ interrupted: true });

    // Crash-restore of an in-flight streaming message also marks interrupted: true.
    const crashRestored = Workspace.fromState(
      {
        ...ws.getState(),
        messages: [
          {
            id: "m-crash",
            kind: "agent",
            agentId: agent.id,
            content: "cut mid-turn",
            timestamp: 10,
            status: "streaming",
          },
        ],
      },
      registry,
    );
    const cut = crashRestored.messages[0];
    expect(cut.interrupted).toBe(true);
    expect(cut.content).toContain(INTERRUPTED_REPLY_MARKER);
    expect(isInterruptedMessage(cut)).toBe(true);
    await ws.dispose();
    await crashRestored.dispose();
  });

  it("handles structured compact phase and legacy compaction prose identically", () => {
    expect(
      isCompletedCompactEvent({ kind: "compact", content: "上下文已压缩", phase: "completed" }),
    ).toBe(true);
    expect(
      isCompletedCompactEvent({ kind: "compact", content: "Context compacted", phase: "started" }),
    ).toBe(false);
    expect(
      isCompletedCompactEvent({ kind: "compact", content: "Context compacted", phase: "failed" }),
    ).toBe(false);
    expect(
      isCompletedCompactEvent({
        kind: "compact",
        content: "Context compacted (overflow): 5000 → ~2000 tokens",
      }),
    ).toBe(true);
    expect(
      isCompletedCompactEvent({ kind: "compact", content: "Compacting context (overflow)" }),
    ).toBe(false);

    const ok = completedCompaction(
      {
        reason: "overflow",
        aborted: false,
        result: { tokensBefore: 5000, estimatedTokensAfter: 2000 },
      },
      100_000,
      () => undefined,
    );
    expect(ok.event.phase).toBe("completed");
    expect(isCompletedCompactEvent(ok.event)).toBe(true);
    expect(summarizeEvent(ok.event).phase).toBe("completed");

    const aborted = completedCompaction(
      { reason: "manual", aborted: true },
      100_000,
      () => undefined,
    );
    expect(aborted.event.phase).toBe("failed");
    expect(isCompletedCompactEvent(aborted.event)).toBe(false);
  });

  it("formats originLabel identically across server and webview", () => {
    const cases: Array<[MessageOrigin, string]> = [
      [{ workspaceId: "ws-lead", name: "Main", role: "lead" }, "Lead"],
      [{ workspaceId: "ws-w1", name: "Worker 1", role: "panel" }, "Panel: Worker 1"],
      [{ workspaceId: "ws-peer", name: "Other", role: "peer", projectId: "p2" }, "Other (lead)"],
      [{ workspaceId: "ws-w2", name: "Worker 2", role: "worker" }, "Worker 2"],
    ];
    for (const [origin, expected] of cases) {
      expect(serverOriginLabel(origin)).toBe(expected);
      expect(webviewOriginLabel(origin)).toBe(expected);
    }
  });
});
