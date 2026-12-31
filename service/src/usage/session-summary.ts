import * as fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { ContextUsage } from "../../../shared/context-usage";
import type {
  SessionAccountingStatus,
  SessionAgentTokenSummary,
  SessionTokenSummaryResponse,
  SessionTokenTotals,
} from "../../../shared/memory";
import { readAcpBindings } from "../storage/acp-registry";
import { openPrivateDatabase, yaatLayout } from "../storage/layout";
import { readWorkspaceMetadata } from "../workspace/state";
import type { AgentState, WorkspaceState } from "../workspace/types";

export interface LiveWorkspaceSummarySource {
  id: string;
  name: string;
  archived: boolean;
  defaultAgentId?: string;
  agents: ReadonlyArray<{
    state: AgentState;
    liveContext: ContextUsage | null | undefined;
  }>;
}

interface RawRow {
  source: string;
  session: string;
  id: string;
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  workspace_id: string | null;
  uw_workspace: string | null;
  uw_count: number | null;
}

interface Acc {
  calls: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

function emptyAcc(): Acc {
  return { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function finalizeTotals(acc: Acc): SessionTokenTotals {
  const prompt = acc.input + acc.cacheRead + acc.cacheWrite;
  const total = prompt + acc.output;
  return {
    calls: acc.calls,
    input: acc.input,
    cacheRead: acc.cacheRead,
    cacheWrite: acc.cacheWrite,
    output: acc.output,
    prompt,
    total,
    cacheHitRate: prompt > 0 ? acc.cacheRead / prompt : null,
  };
}

function openUsageReadOnly(
  baseDir: string,
): { status: "ok"; db: DatabaseSync } | { status: "missing" | "unavailable" } {
  const layout = yaatLayout(baseDir);
  if (!fs.existsSync(layout.usageFile)) return { status: "missing" };
  try {
    const db = openPrivateDatabase(layout.usageFile, { readOnly: true }, layout.root);
    try {
      db.exec("PRAGMA busy_timeout=50");
      const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (version !== 4) {
        db.close();
        return { status: "unavailable" };
      }
      return { status: "ok", db };
    } catch {
      db.close();
      return { status: "unavailable" };
    }
  } catch {
    // Some WAL states without an existing -shm file reject pure readOnly opens;
    // fall back to a normal WAL reader without copying the full database or WAL.
    try {
      const db = openPrivateDatabase(layout.usageFile, undefined, layout.root);
      db.exec("PRAGMA busy_timeout=50");
      const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (version !== 4) {
        db.close();
        return { status: "unavailable" };
      }
      return { status: "ok", db };
    } catch {
      return { status: "unavailable" };
    }
  }
}

function collectAcpSegmentsForPiSession(baseDir: string, piSessionId: string): string[] {
  const layout = yaatLayout(baseDir);
  const registry = readAcpBindings(layout.acpSessionRegistry);
  if (registry.status !== "ok") return [];
  const active = registry.bindings.get(piSessionId);
  return active ? [active] : [];
}

function summarizeAgentFromDb(
  db: DatabaseSync,
  baseDir: string,
  workspaceId: string,
  agent: AgentState,
  sharedSession: boolean,
  liveContext: ContextUsage | null | undefined,
  archived: boolean,
): SessionAgentTokenSummary {
  const backend = agent.session.config.backend ?? "pi";
  const sessionId = agent.session.sessionId;
  const base: Omit<
    SessionAgentTokenSummary,
    "accountingStatus" | "conversation" | "monitor" | "ambiguousRows"
  > = {
    agentId: agent.id,
    agentName: agent.name,
    backend,
    model: agent.model,
    liveContext,
    clearCount: agent.clearCount ?? 0,
    retiredCount: agent.retiredSessions?.length ?? 0,
    archived,
  };

  if (!sessionId) {
    return {
      ...base,
      accountingStatus: "missing",
      conversation: null,
      monitor: null,
      ambiguousRows: 0,
    };
  }

  if (sharedSession) {
    return {
      ...base,
      accountingStatus: "ambiguous",
      conversation: null,
      monitor: null,
      ambiguousRows: 0,
    };
  }

  const conditions: string[] = [];
  const params: string[] = [];

  if (backend === "codex") {
    conditions.push("(u.source = 'codex' AND u.session = ?)");
    params.push(sessionId);
  } else {
    // Pi sessions can emit native Pi rows AND ACP rows across segments (including provider switches).
    conditions.push("(u.source = 'pi' AND u.session = ?)");
    params.push(sessionId);
    conditions.push("(u.source = 'acp' AND u.pi_session_id = ?)");
    params.push(sessionId);

    const acpSegments = collectAcpSegmentsForPiSession(baseDir, sessionId);
    if (acpSegments.length > 0) {
      const placeholders = acpSegments.map(() => "?").join(", ");
      conditions.push(`(u.source = 'acp' AND u.session IN (${placeholders}))`);
      params.push(...acpSegments);
    }
  }

  // Primary key (source, session, id) guarantees each inference row is summed at most once.
  // Session-bound undated rows (timestamp IS NULL) are intentionally included.
  const sql = `
    SELECT
      u.source,
      u.session,
      u.id,
      u.input,
      u.cache_read,
      u.cache_write,
      u.output,
      u.workspace_id,
      uw.workspace AS uw_workspace,
      uw.cnt AS uw_count
    FROM observations AS u
    LEFT JOIN (
      SELECT source, session, min(workspace) AS workspace, count(*) AS cnt
      FROM usage_workspace
      GROUP BY source, session
    ) AS uw ON uw.source = u.source AND uw.session = u.session
    WHERE u.unit = 'inference' AND (${conditions.join(" OR ")})
  `;

  const rows = db.prepare(sql).all(...params) as unknown as RawRow[];
  const conv = emptyAcc();
  const mon = emptyAcc();
  let ambiguousRows = 0;

  for (const row of rows) {
    // Explicit workspace_id wins first; otherwise require a unique usage_workspace binding.
    if (row.workspace_id !== null) {
      if (row.workspace_id !== workspaceId) continue;
    } else if (row.uw_count === 1) {
      if (row.uw_workspace !== workspaceId) continue;
    } else if (row.uw_count !== null && row.uw_count > 1) {
      ambiguousRows++;
      continue;
    } else {
      // Unbound row (no explicit workspace_id and no usage_workspace entry).
      continue;
    }

    const isMonitor = row.source === "acp" && row.id.startsWith("monitor:");
    const target = isMonitor ? mon : conv;
    target.calls += 1;
    target.input += Number(row.input);
    target.cacheRead += Number(row.cache_read);
    target.cacheWrite += Number(row.cache_write);
    target.output += Number(row.output);
  }

  let accountingStatus: SessionAccountingStatus;
  if (conv.calls > 0 || mon.calls > 0) {
    accountingStatus = "ok";
  } else if (ambiguousRows > 0) {
    accountingStatus = "ambiguous";
  } else {
    accountingStatus = "pending";
  }

  return {
    ...base,
    accountingStatus,
    conversation: conv.calls > 0 ? finalizeTotals(conv) : null,
    monitor: mon.calls > 0 ? finalizeTotals(mon) : null,
    ambiguousRows,
  };
}

function loadPersistedWorkspace(
  baseDir: string,
  workspaceId: string,
): LiveWorkspaceSummarySource | null {
  for (const ws of readWorkspaceMetadata(baseDir, workspaceId)) {
    if (ws.id === workspaceId) {
      return fromWorkspaceState(ws);
    }
  }
  return null;
}

export function fromWorkspaceState(ws: WorkspaceState): LiveWorkspaceSummarySource {
  return {
    id: ws.id,
    name: ws.name,
    archived: ws.archivedAt != null,
    defaultAgentId: ws.agents[0]?.id,
    agents: ws.agents.map((state) => ({
      state,
      liveContext: undefined,
    })),
  };
}

export function readSessionTokenSummary(
  baseDir: string,
  workspaceId: string,
  options?: {
    agentId?: string;
    liveWorkspace?: LiveWorkspaceSummarySource | null;
  },
): Omit<SessionTokenSummaryResponse, "memoryEnabled"> | null {
  const source = options?.liveWorkspace ?? loadPersistedWorkspace(baseDir, workspaceId);
  if (!source) return null;

  // Detect duplicate active sessionIds across sibling agents in the same workspace.
  const sessionOwners = new Map<string, number>();
  for (const { state } of source.agents) {
    const sid = state.session.sessionId;
    if (!sid) continue;
    const key = `${state.session.config.backend}:${sid}`;
    sessionOwners.set(key, (sessionOwners.get(key) ?? 0) + 1);
  }

  const opened = openUsageReadOnly(baseDir);
  let summaries: SessionAgentTokenSummary[];
  if (opened.status !== "ok") {
    const fallbackStatus: SessionAccountingStatus =
      opened.status === "missing" ? "missing" : "unavailable";
    summaries = source.agents.map(({ state, liveContext }) => ({
      agentId: state.id,
      agentName: state.name,
      backend: state.session.config.backend ?? "pi",
      model: state.model,
      liveContext,
      accountingStatus: fallbackStatus,
      conversation: null,
      monitor: null,
      ambiguousRows: 0,
      clearCount: state.clearCount ?? 0,
      retiredCount: state.retiredSessions?.length ?? 0,
      archived: source.archived,
    }));
  } else {
    try {
      summaries = source.agents.map(({ state, liveContext }) => {
        const sid = state.session.sessionId;
        const shared =
          sid != null && (sessionOwners.get(`${state.session.config.backend}:${sid}`) ?? 0) > 1;
        return summarizeAgentFromDb(
          opened.db,
          baseDir,
          source.id,
          state,
          shared,
          liveContext,
          source.archived,
        );
      });
    } finally {
      opened.db.close();
    }
  }

  const requested = options?.agentId;
  const selectedAgentId =
    (requested && summaries.some((a) => a.agentId === requested) ? requested : null) ??
    (source.defaultAgentId && summaries.some((a) => a.agentId === source.defaultAgentId)
      ? source.defaultAgentId
      : null) ??
    summaries[0]?.agentId ??
    null;

  return {
    workspaceId: source.id,
    workspaceName: source.name,
    archived: source.archived,
    selectedAgentId,
    agents: summaries,
  };
}
