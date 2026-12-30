import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { LocalHost } from "../../src/session/host";
import { inspectSessionFileEvidence } from "../../src/session/session-evidence";
import { yaatLayout } from "../../src/storage/layout";
import { readWorkspaceMetadata, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { Workspace } from "../../src/workspace/workspace";
import type { AgentState, Message, WorkspaceState } from "../../src/workspace/types";
import { emptyUsage } from "./fakes";
import { historyMessage, userMessage } from "./helpers/history";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

const PI_SID = "11111111-1111-4111-8111-111111111111";
const ACP_SID = "22222222-2222-4222-8222-222222222222";
const PREVIOUS_ACP_SID = "33333333-3333-4333-8333-333333333333";
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

function localRegistry() {
  const host = new LocalHost("local", "Local");
  onTestFinished(() => host.close());
  return workspaceRegistry(host);
}

function restoreClearWorkspace(
  base: string,
  opts: {
    model?: string;
    physicalModel?: string;
    backend?: "pi" | "codex";
    sessionId?: string | null;
    sessionFile?: string | null;
    codexRollout?: string;
    messages?: Message[];
    clearCount?: number;
    retiredSessions?: AgentState["retiredSessions"];
  } = {},
) {
  const model = opts.model ?? "antigravity-acp/m1";
  const physicalModel = opts.physicalModel ?? model;
  const backend = opts.backend ?? "pi";
  const state: WorkspaceState = {
    id: "ws-clear",
    name: "Clear",
    project: "project",
    hostId: "local",
    cwd: base,
    createdAt: 1,
    agents: [
      {
        id: "agent-1",
        name: "A",
        model,
        avatar: "A",
        color: "#888",
        isDefault: true,
        ...(opts.clearCount !== undefined && { clearCount: opts.clearCount }),
        ...(opts.retiredSessions && { retiredSessions: opts.retiredSessions }),
        session: {
          sessionId: opts.sessionId ?? null,
          ...(opts.sessionFile ? { sessionFile: opts.sessionFile } : undefined),
          ...(opts.codexRollout ? { codexRollout: opts.codexRollout } : undefined),
          config: { cwd: base, backend, model: physicalModel },
          usage: { ...emptyUsage },
        },
      },
    ],
    messages: opts.messages ?? [],
  };
  const ws = Workspace.fromState(state, localRegistry(), workspaceCallbacks, {
    dataDir: base,
    uploadsDir: join(base, "uploads"),
  });
  onTestFinished(() => ws.dispose());
  return { ws, agentId: "agent-1" };
}

function writeRetiredFile(base: string): string {
  const file = join(base, "retired.jsonl");
  writeFileSync(
    file,
    jsonl([
      { type: "session", version: 3, id: PI_SID, timestamp: 1, cwd: base },
      {
        type: "compaction",
        id: "compact-1",
        parentId: null,
        timestamp: 2,
        summary: "summary",
        firstKeptEntryId: "u1",
        details: { previousAcpSessionId: PREVIOUS_ACP_SID },
      },
    ]),
  );
  return file;
}

describe("Workspace clear context epochs", () => {
  it("retires a native thread independently of Pi files and estimated occupancy", () => {
    const base = testDirectory("clear-codex-");
    const rel = `sessions/rollout-2026-01-01T00-00-00-${PI_SID}.jsonl`;
    const { ws, agentId } = restoreClearWorkspace(base, {
      model: "gpt-6",
      backend: "codex",
      sessionId: PI_SID,
      codexRollout: rel,
      messages: [
        userMessage("u1", "hello", 1),
        historyMessage("a1", "reply", 2, {
          agentId: "agent-1",
          context: { tokens: 321, window: 1000 },
        }),
      ],
    });
    expect(ws.clearContext(agentId)).toBe(true);
    expect(ws.getState().agents[0]).toMatchObject({
      clearCount: 1,
      session: { sessionId: null },
      retiredSessions: [
        {
          backend: "codex",
          sessionId: PI_SID,
          sessionFile: null,
          codexRollout: rel,
          lastPromptTokens: null,
          model: "gpt-6",
        },
      ],
    });
    const saved = ws.getState();
    saveWorkspace(base, { ...saved, messages: undefined });
    saveIndex(base, [ws.id]);
    const persisted = [...readWorkspaceMetadata(base)][0];
    expect(persisted.agents[0].retiredSessions).toMatchObject([
      { backend: "codex", sessionId: PI_SID, codexRollout: rel, model: "gpt-6" },
    ]);
  });

  it("freezes bindings and prompt occupancy before reset, filters double clears, and round-trips workspace.json", () => {
    const base = testDirectory("workspace-clear-epoch-");
    const file = writeRetiredFile(base);
    const layout = yaatLayout(base);
    mkdirSync(dirname(layout.acpSessionRegistry), { recursive: true });
    writeFileSync(
      layout.acpSessionRegistry,
      JSON.stringify([{ piSessionId: PI_SID, acpSessionId: ACP_SID }]),
    );
    const { ws, agentId } = restoreClearWorkspace(base, {
      sessionId: PI_SID,
      sessionFile: file,
      messages: [
        userMessage("u1", "hello", 1),
        historyMessage("a1", "answer", 2, {
          agentId: "agent-1",
          context: { tokens: 321, window: 1_000 },
        }),
      ],
    });

    const session = ws.agents.get(agentId)!.session;
    const origReset = session.resetContext!.bind(session);
    let atReset: AgentState | undefined;
    session.resetContext = () => {
      atReset = structuredClone(ws.getState().agents[0]);
      origReset();
    };
    expect(ws.clearContext(agentId)).toBe(true);
    expect(atReset).toMatchObject({
      clearCount: 1,
      session: { sessionId: PI_SID, sessionFile: file },
      retiredSessions: [
        {
          backend: "pi",
          model: "antigravity-acp/m1",
          sessionId: PI_SID,
          sessionFile: file,
          acpSessionIds: [PREVIOUS_ACP_SID, ACP_SID],
          lastPromptTokens: 321,
        },
      ],
    });
    const epochId = atReset!.retiredSessions![0].id;
    expect(epochId).toMatch(/^epoch-[a-zA-Z0-9-]+$/);
    expect(epochId).not.toContain(file);

    expect(ws.clearContext(agentId)).toBe(true);
    const cleared = ws.getState().agents[0];
    expect(cleared.clearCount).toBe(2);
    expect(cleared.retiredSessions).toHaveLength(1);
    expect(cleared.session.sessionId).toBeNull();

    saveWorkspace(base, { ...ws.getState(), messages: undefined });
    saveIndex(base, [ws.id]);
    const persisted = [...readWorkspaceMetadata(base)][0];
    expect(persisted.agents[0]).toMatchObject({
      clearCount: 2,
      retiredSessions: [{ id: epochId, acpSessionIds: [PREVIOUS_ACP_SID, ACP_SID] }],
    });
    const restored = Workspace.fromState(
      { ...persisted, messages: [] },
      localRegistry(),
      workspaceCallbacks,
      { dataDir: base, uploadsDir: join(base, "uploads") },
    );
    onTestFinished(() => restored.dispose());
    expect(restored.getState().agents[0]).toMatchObject({
      clearCount: 2,
      retiredSessions: cleared.retiredSessions,
    });
  });

  it("preserves the physical Ultra route when reading a retired logical ACP model as Pi", () => {
    const base = testDirectory("workspace-clear-ultra-");
    const logicalModel = "antigravity-acp/gemini-3-pro";
    const physicalModel = "google-ai-ultra/gemini-3-pro";
    const file = join(base, "ultra-pi.jsonl");
    writeFileSync(
      file,
      jsonl([
        { type: "session", version: 3, id: PI_SID, timestamp: 1, cwd: base },
        {
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: 2,
          message: { role: "user", content: "ultra question", timestamp: 2 },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: 3,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "ultra Pi answer" }],
            api: "google-interactions",
            provider: "google-ai-ultra",
            model: "gemini-3-pro",
            stopReason: "stop",
            timestamp: 3,
            usage: {
              input: 100,
              cacheRead: 0,
              cacheWrite: 0,
              output: 10,
              totalTokens: 110,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
        },
      ]),
    );
    const { ws, agentId } = restoreClearWorkspace(base, {
      model: logicalModel,
      physicalModel,
      sessionId: PI_SID,
      sessionFile: file,
    });
    expect(ws.clearContext(agentId)).toBe(true);
    const epoch = ws.getState().agents[0].retiredSessions![0];
    expect(epoch).toMatchObject({ model: logicalModel, physicalModel });
    saveWorkspace(base, { ...ws.getState(), messages: undefined });
    saveIndex(base, [ws.id]);
    const persisted = [...readWorkspaceMetadata(base)][0];
    expect(persisted.agents[0].retiredSessions![0]).toMatchObject({
      model: logicalModel,
      physicalModel,
      sessionFile: file,
    });
  });

  it("treats a frozen ACP binding as materialized without a Pi session file", () => {
    const base = testDirectory("workspace-clear-acp-only-");
    const layout = yaatLayout(base);
    mkdirSync(dirname(layout.acpSessionRegistry), { recursive: true });
    writeFileSync(
      layout.acpSessionRegistry,
      JSON.stringify([{ piSessionId: PI_SID, acpSessionId: ACP_SID }]),
    );
    const { ws, agentId } = restoreClearWorkspace(base, { sessionId: PI_SID });
    expect(ws.clearContext(agentId)).toBe(true);
    expect(ws.getState().agents[0]).toMatchObject({
      clearCount: 1,
      retiredSessions: [{ sessionId: PI_SID, sessionFile: null, acpSessionIds: [ACP_SID] }],
    });
  });

  it("increments clearCount for an unused agent without creating an epoch and restores legacy state", () => {
    const base = testDirectory("workspace-clear-empty-");
    const { ws, agentId } = restoreClearWorkspace(base);
    expect(ws.getState().agents[0]).not.toHaveProperty("clearCount");
    expect(ws.getState().agents[0]).not.toHaveProperty("retiredSessions");

    expect(ws.clearContext(agentId)).toBe(true);
    expect(ws.getState().agents[0].clearCount).toBe(1);
    expect(ws.getState().agents[0].retiredSessions).toBeUndefined();

    const legacy = ws.getState();
    delete legacy.agents[0].clearCount;
    delete legacy.agents[0].retiredSessions;
    const restored = Workspace.fromState(legacy, localRegistry(), workspaceCallbacks, {
      dataDir: base,
      uploadsDir: join(base, "uploads"),
    });
    onTestFinished(() => restored.dispose());
    expect(restored.getState().agents[0]).not.toHaveProperty("clearCount");
    expect(restored.clearContext(agentId)).toBe(true);
    expect(restored.getState().agents[0].clearCount).toBe(1);
    expect(restored.getState().agents[0].retiredSessions).toBeUndefined();
  });

  it("keeps only the newest 15 materialized epochs while clearCount remains unbounded", () => {
    const base = testDirectory("workspace-clear-cap-");
    let clearCount: number | undefined;
    let retiredSessions: AgentState["retiredSessions"];
    for (let index = 0; index < 17; index++) {
      const file = join(base, `session-${index}.jsonl`);
      writeFileSync(file, `${JSON.stringify({ type: "session", id: `session-${index}` })}\n`);
      const { ws, agentId } = restoreClearWorkspace(base, {
        sessionId: `session-${index}`,
        sessionFile: file,
        clearCount,
        retiredSessions,
      });
      expect(ws.clearContext(agentId)).toBe(true);
      const next = ws.getState().agents[0];
      clearCount = next.clearCount;
      retiredSessions = next.retiredSessions;
    }
    expect(clearCount).toBe(17);
    expect(retiredSessions).toHaveLength(15);
    expect(retiredSessions![0].sessionId).toBe("session-16");
    expect(retiredSessions!.at(-1)!.sessionId).toBe("session-2");
    expect(new Set(retiredSessions!.map((retired) => retired.id)).size).toBe(15);
  });

  it("freezes the bounded ACP segment chain oldest first through the current binding", () => {
    const base = testDirectory("workspace-clear-tail-evidence-");
    const olderAcp = "44444444-4444-4444-8444-444444444444";
    expect(inspectSessionFileEvidence(null)).toEqual({
      materialized: false,
      acpSessionIds: [],
    });
    const emptyFile = join(base, "empty.jsonl");
    writeFileSync(emptyFile, "");
    expect(inspectSessionFileEvidence(emptyFile)).toEqual({
      materialized: false,
      acpSessionIds: [],
    });

    const largeFile = join(base, "large.jsonl");
    const filler = JSON.stringify({
      type: "message",
      id: "pad",
      message: { role: "user", content: "x".repeat(1_100_000) },
    });
    writeFileSync(
      largeFile,
      [
        JSON.stringify({ type: "session", version: 3, id: PI_SID, timestamp: 1, cwd: base }),
        filler,
        JSON.stringify({
          type: "compaction",
          id: "c1",
          details: { previousAcpSessionId: olderAcp },
        }),
        JSON.stringify({
          type: "compaction",
          id: "c2",
          details: { previousAcpSessionId: "not-a-uuid" },
        }),
        JSON.stringify({
          type: "compaction",
          id: "c3",
          details: { previousAcpSessionId: PREVIOUS_ACP_SID },
        }),
      ].join("\n") + "\n",
    );

    const layout = yaatLayout(base);
    mkdirSync(dirname(layout.acpSessionRegistry), { recursive: true });
    writeFileSync(
      layout.acpSessionRegistry,
      JSON.stringify([{ piSessionId: PI_SID, acpSessionId: ACP_SID }]),
    );

    const { ws, agentId } = restoreClearWorkspace(base, {
      sessionId: PI_SID,
      sessionFile: largeFile,
    });
    expect(ws.clearContext(agentId)).toBe(true);
    expect(ws.getState().agents[0].retiredSessions).toMatchObject([
      {
        sessionId: PI_SID,
        sessionFile: largeFile,
        acpSessionIds: [olderAcp, PREVIOUS_ACP_SID, ACP_SID],
      },
    ]);
  });
});
