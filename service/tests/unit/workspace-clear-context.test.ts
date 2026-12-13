import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { inspectSessionFileEvidence } from "../../src/session/session-evidence";
import { yaatLayout } from "../../src/storage/layout";
import { readSessionContext, readSessionContextItem } from "../../src/usage/session-context";
import { readWorkspaceMetadata, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { Workspace } from "../../src/workspace/workspace";
import type { AgentState } from "../../src/workspace/types";
import { FakeHost, FakeSession } from "./fakes";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

const PI_SID = "11111111-1111-4111-8111-111111111111";
const ACP_SID = "22222222-2222-4222-8222-222222222222";
const PREVIOUS_ACP_SID = "33333333-3333-4333-8333-333333333333";
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

function makeClearFixture(base: string, model = "antigravity-acp/m1", physicalModel = model) {
  const host = new FakeHost();
  const ws = new Workspace(
    "ws-clear",
    "Clear",
    "project",
    host.id,
    base,
    workspaceRegistry(host),
    workspaceCallbacks,
    { dataDir: base, uploadsDir: join(base, "uploads") },
  );
  const agent = ws.addAgent("A", model, "A", "#888", {
    backend: "pi",
    model: physicalModel,
  });
  const session = host.lastSession!;
  onTestFinished(() => ws.dispose());
  return { ws, agent, session };
}

function resetImmediately(session: FakeSession): void {
  Object.assign(session, {
    resetContext() {
      session.sessionId = null;
      session.sessionFile = null;
    },
  });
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
  it("retires a native thread independently of Pi files and estimated occupancy", async () => {
    const base = testDirectory("clear-codex-");
    const { ws, session, agent } = makeClearFixture(base, "gpt-6");
    const rel = `sessions/rollout-2026-01-01T00-00-00-${PI_SID}.jsonl`;
    session.sessionId = PI_SID;
    const state = session.getState.bind(session);
    session.getState = () => ({
      ...state(),
      config: { ...state().config, backend: "codex" },
      ...(session.sessionId === PI_SID && { codexRollout: rel }),
    });
    resetImmediately(session);
    await ws.sendMessage("hello");
    session.emit("event", { kind: "result", content: "", context: { tokens: 321, window: 1000 } });
    session.isRunning = false;
    expect(ws.clearContext(agent.id)).toBe(true);
    session.sessionId = ACP_SID;
    expect(ws.getState().agents[0]).toMatchObject({
      clearCount: 1,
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
    vi.stubEnv("CODEX_HOME", base);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    const rollout = readFileSync(
      join(__dirname, "../snap/codex/session-lifecycle.rollout.jsonl"),
      "utf8",
    ).replaceAll("00000000-0000-4000-8000-000000000001", PI_SID);
    writeFileSync(join(base, rel), rollout);
    const saved = ws.getState();
    saveWorkspace(base, { ...saved, messages: undefined });
    saveIndex(base, [ws.id]);
    const query = { workspaceId: ws.id, itemId: "system:base" };
    expect(readSessionContextItem(base, query)).toBeNull();
    const epochId = saved.agents[0].retiredSessions![0].id;
    expect(readSessionContextItem(base, { ...query, epochId })?.content.length).toBeGreaterThan(0);
  });
  it("freezes bindings and prompt occupancy before reset, filters double clears, and round-trips workspace.json", async () => {
    const base = testDirectory("workspace-clear-epoch-");
    const { ws, agent, session } = makeClearFixture(base);
    const file = writeRetiredFile(base);
    const layout = yaatLayout(base);
    mkdirSync(dirname(layout.acpSessionRegistry), { recursive: true });
    writeFileSync(
      layout.acpSessionRegistry,
      JSON.stringify([{ piSessionId: PI_SID, acpSessionId: ACP_SID }]),
    );
    session.sessionId = PI_SID;
    session.sessionFile = file;
    await ws.sendMessage("hello");
    session.emit("event", { kind: "text_delta", content: "answer" });
    session.emit("event", {
      kind: "result",
      content: "",
      context: { tokens: 321, window: 1_000 },
    });
    session.isRunning = false;

    let atReset: AgentState | undefined;
    Object.assign(session, {
      resetContext() {
        atReset = structuredClone(ws.getState().agents[0]);
        session.sessionId = null;
        session.sessionFile = null;
      },
    });
    expect(ws.clearContext(agent.id)).toBe(true);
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

    expect(ws.clearContext(agent.id)).toBe(true);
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
      workspaceRegistry(),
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
    const { ws, agent, session } = makeClearFixture(base, logicalModel, physicalModel);
    resetImmediately(session);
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
    session.sessionId = PI_SID;
    session.sessionFile = file;
    expect(ws.clearContext(agent.id)).toBe(true);
    const epoch = ws.getState().agents[0].retiredSessions![0];
    expect(epoch).toMatchObject({ model: logicalModel, physicalModel });
    saveWorkspace(base, { ...ws.getState(), messages: undefined });
    saveIndex(base, [ws.id]);

    expect(
      readSessionContext(base, {
        workspaceId: ws.id,
        epochId: epoch.id,
        limit: 60,
        browserOnly: false,
      }),
    ).toMatchObject({ status: "ok", sourceKind: "pi", model: logicalModel });
    expect(
      readSessionContextItem(base, {
        workspaceId: ws.id,
        epochId: epoch.id,
        itemId: "entry:u1",
      }),
    ).toMatchObject({ source: "pi-session", content: "ultra question" });
  });

  it("treats a frozen ACP binding as materialized without a Pi session file", () => {
    const base = testDirectory("workspace-clear-acp-only-");
    const { ws, agent, session } = makeClearFixture(base);
    resetImmediately(session);
    const layout = yaatLayout(base);
    mkdirSync(dirname(layout.acpSessionRegistry), { recursive: true });
    writeFileSync(
      layout.acpSessionRegistry,
      JSON.stringify([{ piSessionId: PI_SID, acpSessionId: ACP_SID }]),
    );
    session.sessionId = PI_SID;
    expect(ws.clearContext(agent.id)).toBe(true);
    expect(ws.getState().agents[0]).toMatchObject({
      clearCount: 1,
      retiredSessions: [{ sessionId: PI_SID, sessionFile: null, acpSessionIds: [ACP_SID] }],
    });
  });

  it("increments clearCount for an unused agent without creating an epoch and restores legacy state", () => {
    const base = testDirectory("workspace-clear-empty-");
    const { ws, agent, session } = makeClearFixture(base);
    resetImmediately(session);
    expect(ws.getState().agents[0]).not.toHaveProperty("clearCount");
    expect(ws.getState().agents[0]).not.toHaveProperty("retiredSessions");

    expect(ws.clearContext(agent.id)).toBe(true);
    expect(ws.getState().agents[0].clearCount).toBe(1);
    expect(ws.getState().agents[0].retiredSessions).toBeUndefined();

    const legacy = ws.getState();
    delete legacy.agents[0].clearCount;
    delete legacy.agents[0].retiredSessions;
    const restored = Workspace.fromState(legacy, workspaceRegistry(), workspaceCallbacks, {
      dataDir: base,
      uploadsDir: join(base, "uploads"),
    });
    onTestFinished(() => restored.dispose());
    expect(restored.getState().agents[0]).not.toHaveProperty("clearCount");
    expect(restored.clearContext(agent.id)).toBe(true);
    expect(restored.getState().agents[0].clearCount).toBe(1);
    expect(restored.getState().agents[0].retiredSessions).toBeUndefined();
  });

  it("keeps only the newest 15 materialized epochs while clearCount remains unbounded", () => {
    const base = testDirectory("workspace-clear-cap-");
    const { ws, agent, session } = makeClearFixture(base);
    resetImmediately(session);
    for (let index = 0; index < 17; index++) {
      const file = join(base, `session-${index}.jsonl`);
      writeFileSync(file, `${JSON.stringify({ type: "session", id: `session-${index}` })}\n`);
      session.sessionId = `session-${index}`;
      session.sessionFile = file;
      expect(ws.clearContext(agent.id)).toBe(true);
    }
    const state = ws.getState().agents[0];
    expect(state.clearCount).toBe(17);
    expect(state.retiredSessions).toHaveLength(15);
    expect(state.retiredSessions![0].sessionId).toBe("session-16");
    expect(state.retiredSessions!.at(-1)!.sessionId).toBe("session-2");
    expect(new Set(state.retiredSessions!.map((retired) => retired.id)).size).toBe(15);
  });

  it("extracts bounded tail compaction ACP bindings newest-first without workspace JSONL coupling", () => {
    const base = testDirectory("workspace-clear-tail-evidence-");
    const olderAcp = "44444444-4444-4444-8444-444444444444";
    expect(inspectSessionFileEvidence(null)).toEqual({
      materialized: false,
      previousAcpSessionIds: [],
      acpSessionIds: [],
    });
    const emptyFile = join(base, "empty.jsonl");
    writeFileSync(emptyFile, "");
    expect(inspectSessionFileEvidence(emptyFile)).toEqual({
      materialized: false,
      previousAcpSessionIds: [],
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

    const { ws, agent, session } = makeClearFixture(base);
    resetImmediately(session);
    session.sessionId = PI_SID;
    session.sessionFile = largeFile;

    expect(ws.clearContext(agent.id)).toBe(true);
    expect(ws.getState().agents[0].retiredSessions).toMatchObject([
      {
        sessionId: PI_SID,
        sessionFile: largeFile,
        acpSessionIds: [PREVIOUS_ACP_SID, olderAcp, ACP_SID],
      },
    ]);
  });
});
