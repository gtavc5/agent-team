import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import type { UsageObservation } from "../../../shared/usage";
import { emptyUsage } from "../../src/session/types";
import { yaatLayout } from "../../src/storage/layout";
import { insertObservation, withLedger } from "../../src/usage/ledger";
import {
  readSessionTokenSummary,
  type LiveWorkspaceSummarySource,
} from "../../src/usage/session-summary";
import { recordWorkspaceBinding } from "../../src/usage/workspace-bindings";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { AgentState, WorkspaceState } from "../../src/workspace/types";
import { testDirectory } from "./helpers/temp-directory";

const EMPTY_PRICES = { schedules: [], receipts: [] };
const PI_SID_1 = "11111111-1111-4111-8111-111111111111";
const PI_SID_2 = "22222222-2222-4222-8222-222222222222";
const ACP_SEG_1 = "33333333-3333-4333-8333-333333333333";
const ACP_SEG_2 = "44444444-4444-4444-8444-444444444444";
const CODEX_ROOT = "55555555-5555-4555-8555-555555555555";
const CODEX_CHILD = "66666666-6666-4666-8666-666666666666";

function makeAgent(
  id: string,
  name: string,
  backend: "pi" | "codex",
  sessionId: string | null,
  extra?: Partial<AgentState>,
): AgentState {
  return {
    id,
    name,
    model: backend === "codex" ? "gpt-5.4" : "antigravity-acp/gemini-4-neon",
    avatar: name[0],
    color: "#4285f4",
    isDefault: false,
    session: {
      config: {
        backend,
        cwd: "/tmp/test",
        model: backend === "codex" ? "gpt-5.4" : "antigravity-acp/gemini-4-neon",
      },
      sessionId,
      sessionFile: null,
      usage: emptyUsage(),
    },
    ...extra,
  };
}

function makeObs(overrides: Partial<UsageObservation>): UsageObservation {
  return {
    source: "pi",
    sessionId: PI_SID_1,
    id: "obs-1",
    unit: "inference",
    timestamp: 1_700_000_000_000,
    model: "gemini-4-neon",
    input: 100,
    cacheRead: 300,
    cacheWrite: 100,
    output: 50,
    price: { kind: "unpriced", usd: null },
    ...overrides,
  };
}

describe("Section 1 current-session token summary", () => {
  it("reports missing when usage.sqlite does not exist without creating it, and preserves liveContext", () => {
    const base = testDirectory("sec1-missing-");
    const live: LiveWorkspaceSummarySource = {
      id: "ws-1",
      name: "Fresh Room",
      archived: false,
      defaultAgentId: "a1",
      agents: [
        {
          state: makeAgent("a1", "Alpha", "pi", PI_SID_1),
          liveContext: { tokens: 12_000, window: 200_000, estimated: true },
        },
        {
          state: makeAgent("a2", "Beta", "codex", null),
          liveContext: null,
        },
      ],
    };

    const res = readSessionTokenSummary(base, "ws-1", { liveWorkspace: live });
    expect(res).not.toBeNull();
    expect(existsSync(yaatLayout(base).usageFile)).toBe(false);
    expect(res!.selectedAgentId).toBe("a1");
    expect(res!.agents[0]).toMatchObject({
      agentId: "a1",
      liveContext: { tokens: 12_000, window: 200_000, estimated: true },
      accountingStatus: "missing",
      conversation: null,
      monitor: null,
    });
    expect(res!.agents[1]).toMatchObject({
      agentId: "a2",
      liveContext: null,
      accountingStatus: "missing",
      conversation: null,
    });
  });

  it("isolates 2 agents, includes undated rows, separates monitor: rows, and computes prompt/total/cacheHitRate", () => {
    const base = testDirectory("sec1-multi-");
    withLedger(base, (db) => {
      // Agent 1 (Pi + ACP segments + undated row + monitor row)
      insertObservation(
        db,
        makeObs({
          source: "pi",
          sessionId: PI_SID_1,
          id: "p1",
          workspaceId: "ws-multi",
          input: 100,
          cacheRead: 400,
          cacheWrite: 0,
          output: 50,
          timestamp: null, // session-bound undated row MUST be included!
        }),
        EMPTY_PRICES,
      );
      insertObservation(
        db,
        makeObs({
          source: "acp",
          sessionId: ACP_SEG_1,
          piSessionId: PI_SID_1,
          id: "0",
          workspaceId: "ws-multi",
          input: 50,
          cacheRead: 250,
          cacheWrite: 200,
          output: 100,
        }),
        EMPTY_PRICES,
      );
      // Safety monitor row on the same Pi session: must be separated from conversation totals!
      insertObservation(
        db,
        makeObs({
          source: "acp",
          sessionId: PI_SID_1,
          piSessionId: PI_SID_1,
          id: "monitor:req-1",
          workspaceId: "ws-multi",
          input: 200,
          cacheRead: 0,
          cacheWrite: 0,
          output: 20,
        }),
        EMPTY_PRICES,
      );
      // Non-inference row must be ignored
      insertObservation(
        db,
        makeObs({
          source: "pi",
          sessionId: PI_SID_1,
          id: "turn-row",
          unit: "turn",
          workspaceId: "ws-multi",
          input: 9999,
          cacheRead: 0,
          cacheWrite: 0,
          output: 9999,
        }),
        EMPTY_PRICES,
      );
      // Agent 2 (Codex root thread) + separate Codex child/fork thread (must NOT leak into root!)
      insertObservation(
        db,
        makeObs({
          source: "codex",
          sessionId: CODEX_ROOT,
          id: "c1",
          input: 300,
          cacheRead: 700,
          cacheWrite: 0,
          output: 200,
        }),
        EMPTY_PRICES,
      );
      recordWorkspaceBinding(db, "codex", CODEX_ROOT, "ws-multi");
      insertObservation(
        db,
        makeObs({
          source: "codex",
          sessionId: CODEX_CHILD,
          id: "child-1",
          workspaceId: "ws-multi",
          input: 5000,
          cacheRead: 5000,
          cacheWrite: 0,
          output: 1000,
        }),
        EMPTY_PRICES,
      );
    });

    const live: LiveWorkspaceSummarySource = {
      id: "ws-multi",
      name: "Two Agents",
      archived: false,
      defaultAgentId: "a1",
      agents: [
        {
          state: makeAgent("a1", "PiAgent", "pi", PI_SID_1),
          liveContext: { tokens: 5000, window: 100_000 },
        },
        { state: makeAgent("a2", "CodexAgent", "codex", CODEX_ROOT), liveContext: undefined },
      ],
    };

    const res = readSessionTokenSummary(base, "ws-multi", { agentId: "a2", liveWorkspace: live })!;
    expect(res.selectedAgentId).toBe("a2");

    // Agent 1: p1 (100/400/0/50) + acp0 (50/250/200/100) => input 150, cacheRead 650, cacheWrite 200, output 150
    // prompt = 150 + 650 + 200 = 1000, total = 1150, cacheHitRate = 650 / 1000 = 0.65
    expect(res.agents[0]).toMatchObject({
      agentId: "a1",
      accountingStatus: "ok",
      conversation: {
        calls: 2,
        input: 150,
        cacheRead: 650,
        cacheWrite: 200,
        output: 150,
        prompt: 1000,
        total: 1150,
        cacheHitRate: 0.65,
      },
      monitor: {
        calls: 1,
        input: 200,
        cacheRead: 0,
        cacheWrite: 0,
        output: 20,
        prompt: 200,
        total: 220,
        cacheHitRate: 0,
      },
    });

    // Agent 2: ONLY CODEX_ROOT (300/700/0/200), never CODEX_CHILD
    expect(res.agents[1]).toMatchObject({
      agentId: "a2",
      liveContext: undefined,
      accountingStatus: "ok",
      conversation: {
        calls: 1,
        input: 300,
        cacheRead: 700,
        cacheWrite: 0,
        output: 200,
        prompt: 1000,
        total: 1200,
        cacheHitRate: 0.7,
      },
      monitor: null,
    });
  });

  it("handles provider switch across Pi and ACP segments without double counting", () => {
    const base = testDirectory("sec1-switch-");
    const layout = yaatLayout(base);
    mkdirSync(dirname(layout.acpSessionRegistry), { recursive: true });
    writeFileSync(
      layout.acpSessionRegistry,
      JSON.stringify([{ piSessionId: PI_SID_1, acpSessionId: ACP_SEG_2 }]),
    );
    withLedger(base, (db) => {
      // Turn 1 on native Pi provider
      insertObservation(
        db,
        makeObs({
          source: "pi",
          sessionId: PI_SID_1,
          id: "t1",
          workspaceId: "ws-switch",
          input: 100,
          cacheRead: 0,
          cacheWrite: 0,
          output: 40,
        }),
        EMPTY_PRICES,
      );
      // Turn 2 after provider switch to ACP (older segment matched via pi_session_id)
      insertObservation(
        db,
        makeObs({
          source: "acp",
          sessionId: ACP_SEG_1,
          piSessionId: PI_SID_1,
          id: "0",
          workspaceId: "ws-switch",
          input: 50,
          cacheRead: 150,
          cacheWrite: 0,
          output: 60,
        }),
        EMPTY_PRICES,
      );
      // Turn 3 on active ACP segment (matches BOTH pi_session_id AND active registry segment — must count ONCE!)
      insertObservation(
        db,
        makeObs({
          source: "acp",
          sessionId: ACP_SEG_2,
          piSessionId: PI_SID_1,
          id: "0",
          workspaceId: "ws-switch",
          input: 50,
          cacheRead: 250,
          cacheWrite: 0,
          output: 100,
        }),
        EMPTY_PRICES,
      );
    });

    const res = readSessionTokenSummary(base, "ws-switch", {
      liveWorkspace: {
        id: "ws-switch",
        name: "Switch",
        archived: false,
        agents: [{ state: makeAgent("a1", "A", "pi", PI_SID_1), liveContext: undefined }],
      },
    })!;
    expect(res.agents[0].conversation).toEqual({
      calls: 3,
      input: 200,
      cacheRead: 400,
      cacheWrite: 0,
      output: 200,
      prompt: 600,
      total: 800,
      cacheHitRate: 400 / 600,
    });
  });

  it("handles clear (new session pending vs retired epoch) and archived workspace metadata fallback", () => {
    const base = testDirectory("sec1-clear-archive-");
    withLedger(base, (db) => {
      // Old retired session has rows
      insertObservation(
        db,
        makeObs({
          source: "pi",
          sessionId: PI_SID_1,
          id: "old-1",
          workspaceId: "ws-arch",
          input: 500,
          cacheRead: 500,
          cacheWrite: 0,
          output: 100,
        }),
        EMPTY_PRICES,
      );
    });

    // After clear, agent now points to fresh PI_SID_2 with no ledger rows yet => "pending", NOT 0 and NOT old retired totals!
    const wsState: WorkspaceState = {
      id: "ws-arch",
      name: "Archived After Clear",
      project: "chat",
      cwd: base,
      hostId: "local",
      createdAt: 1_700_000_000_000,
      archivedAt: 1_700_000_123_000,
      agents: [
        makeAgent("a1", "A", "pi", PI_SID_2, {
          clearCount: 1,
          retiredSessions: [
            {
              id: "epoch-1",
              backend: "pi",
              model: "antigravity-acp/gemini-4-neon",
              sessionId: PI_SID_1,
              sessionFile: null,
              clearedAt: 1_700_000_050_000,
              lastPromptTokens: 1000,
            },
          ],
        }),
      ],
      messages: [],
    };
    saveWorkspace(base, { ...wsState, messages: undefined });
    saveIndex(base, ["ws-arch"]);

    const res = readSessionTokenSummary(base, "ws-arch")!;
    expect(res.archived).toBe(true);
    expect(res.agents[0]).toMatchObject({
      accountingStatus: "pending",
      conversation: null,
      clearCount: 1,
      retiredCount: 1,
      archived: true,
    });
  });

  it("excludes ambiguous usage_workspace mappings while honoring explicit workspace_id precedence", () => {
    const base = testDirectory("sec1-ambig-");
    withLedger(base, (db) => {
      // Row without explicit workspace_id bound to TWO workspaces => ambiguous!
      insertObservation(
        db,
        makeObs({
          source: "codex",
          sessionId: CODEX_ROOT,
          id: "ambig-row",
          input: 100,
          cacheRead: 0,
          cacheWrite: 0,
          output: 50,
        }),
        EMPTY_PRICES,
      );
      recordWorkspaceBinding(db, "codex", CODEX_ROOT, "ws-a");
      recordWorkspaceBinding(db, "codex", CODEX_ROOT, "ws-b");

      // Another session with explicit workspace_id wins even if usage_workspace has two entries
      insertObservation(
        db,
        makeObs({
          source: "pi",
          sessionId: PI_SID_1,
          id: "explicit-row",
          workspaceId: "ws-a",
          input: 80,
          cacheRead: 20,
          cacheWrite: 0,
          output: 10,
        }),
        EMPTY_PRICES,
      );
      recordWorkspaceBinding(db, "pi", PI_SID_1, "ws-a");
      recordWorkspaceBinding(db, "pi", PI_SID_1, "ws-b");
    });

    const res = readSessionTokenSummary(base, "ws-a", {
      liveWorkspace: {
        id: "ws-a",
        name: "Ambiguous Test",
        archived: false,
        agents: [
          { state: makeAgent("a1", "AmbigCodex", "codex", CODEX_ROOT), liveContext: undefined },
          { state: makeAgent("a2", "ExplicitPi", "pi", PI_SID_1), liveContext: undefined },
        ],
      },
    })!;

    expect(res.agents[0]).toMatchObject({
      accountingStatus: "ambiguous",
      conversation: null,
      ambiguousRows: 1,
    });
    expect(res.agents[1]).toMatchObject({
      accountingStatus: "ok",
      conversation: { calls: 1, prompt: 100, total: 110, cacheHitRate: 0.2 },
      ambiguousRows: 0,
    });
  });

  it("handles zero-prompt rows with unavailable (null) cacheHitRate", () => {
    const base = testDirectory("sec1-zero-prompt-");
    withLedger(base, (db) => {
      insertObservation(
        db,
        makeObs({
          source: "pi",
          sessionId: PI_SID_1,
          id: "zero-p",
          workspaceId: "ws-zp",
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 15,
        }),
        EMPTY_PRICES,
      );
    });
    const res = readSessionTokenSummary(base, "ws-zp", {
      liveWorkspace: {
        id: "ws-zp",
        name: "Zero Prompt",
        archived: false,
        agents: [{ state: makeAgent("a1", "A", "pi", PI_SID_1), liveContext: undefined }],
      },
    })!;
    expect(res.agents[0].conversation).toEqual({
      calls: 1,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 15,
      prompt: 0,
      total: 15,
      cacheHitRate: null,
    });
  });
});
