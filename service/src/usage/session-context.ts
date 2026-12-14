import type * as SC from "../../../shared/session-context";
import { ACP } from "../acp-provider/constants";
import { readAcpBindings } from "../storage/acp-registry";
import { rejectRawDotSegments, yaatLayout } from "../storage/layout";
import { readBounded } from "../storage/regular";
import {
  MAX_RETIRED_SESSIONS,
  type AgentState,
  type RetiredAgentSession,
  type WorkspaceState,
} from "../workspace/types";
import { readAcpContext, readAcpContextItem, type AcpContextResult } from "./context-acp";
import { readCodexContext, readCodexContextItem } from "./context-codex";
import {
  loadPiTranscript,
  readPiContext,
  readPiContextItem,
  type PiContextResult,
  type PiTranscriptLoadResult,
} from "./context-pi";
import { ContextNotFoundError, type ContextItemQuery, type ContextQuery } from "./context-request";
import * as shared from "./context-shared";
import { readOnlyUsageSnapshot } from "./ledger";
import { piSessionHeaderId } from "./workspace-bindings";

export { ContextNotFoundError };

const MAX_META_BYTES = 2 * 1024 * 1024;
const LEDGER_SESSION_SQL =
  "SELECT 1 FROM observations WHERE session = ? AND (source = 'acp' OR channel = ?) LIMIT 1";
const LEDGER_PI_SESSION_SQL =
  "SELECT 1 FROM observations WHERE pi_session_id = ? AND source = 'acp' LIMIT 1";
const EPOCH_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function readJsonRegular<T>(file: string, rootDir: string): T | null {
  try {
    const { bytes } = readBounded(file, MAX_META_BYTES, "Oversized context metadata", rootDir);
    return JSON.parse(bytes.toString("utf8")) as T;
  } catch {
    return null;
  }
}

function loadWorkspace(baseDir: string, workspaceId: string, agentId?: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(workspaceId)) throw new ContextNotFoundError("No such workspace");
  const layout = yaatLayout(baseDir);
  const index = readJsonRegular<{ workspaceIds?: unknown }>(layout.workspaceIndexFile, layout.root);
  if (!Array.isArray(index?.workspaceIds) || !index.workspaceIds.includes(workspaceId)) {
    throw new ContextNotFoundError("No such workspace");
  }
  const workspace = readJsonRegular<WorkspaceState>(
    layout.workspaceMetadataFile(workspaceId),
    layout.root,
  );
  if (workspace?.id !== workspaceId || !Array.isArray(workspace.agents)) {
    throw new ContextNotFoundError("No such workspace");
  }
  const agents: SC.SessionContextAgent[] = workspace.agents.map((agent) => {
    const backend = agent.session?.config?.backend;
    return {
      id: agent.id,
      name: agent.name,
      avatar: agent.avatar,
      color: agent.color,
      model: agent.model,
      isDefault: agent.isDefault,
      backend: backend === "pi" || backend === "codex" ? backend : "unknown",
    };
  });
  let selected: (typeof workspace.agents)[number] | undefined =
    workspace.agents.find((agent) => agent.isDefault) ?? workspace.agents[0];
  if (agentId !== undefined) selected = workspace.agents.find((agent) => agent.id === agentId);
  if (agentId !== undefined && !selected) throw new ContextNotFoundError("No such agent");
  return { ws: workspace, agents, selected };
}

const isNullableNonEmptyString = (value: unknown) =>
  value === null || shared.nonEmptyString(value) !== null;
const isNullableTokenCount = (value: unknown) =>
  value === null || shared.isSafeNonNegativeInt(value);

function readRetiredSessions(agent: AgentState | undefined): RetiredAgentSession[] {
  const raw: unknown = agent?.retiredSessions;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (value): value is RetiredAgentSession =>
        shared.isRecord(value) &&
        typeof value.id === "string" &&
        value.id !== "current" &&
        EPOCH_ID.test(value.id) &&
        (value.backend === "pi" || value.backend === "codex") &&
        isNullableNonEmptyString(value.model) &&
        (value.physicalModel === undefined || isNullableNonEmptyString(value.physicalModel)) &&
        isNullableNonEmptyString(value.sessionId) &&
        isNullableNonEmptyString(value.sessionFile) &&
        (value.acpSessionIds === undefined ||
          (Array.isArray(value.acpSessionIds) &&
            value.acpSessionIds.every((id) => typeof id === "string"))) &&
        typeof value.clearedAt === "number" &&
        Number.isFinite(value.clearedAt) &&
        value.clearedAt >= 0 &&
        isNullableTokenCount(value.lastPromptTokens),
    )
    .slice(0, MAX_RETIRED_SESSIONS);
}

function resolveEpoch(selected: AgentState | undefined, epochId: string | undefined) {
  const retiredSessions = readRetiredSessions(selected);
  const retired =
    epochId !== undefined && epochId !== "current"
      ? retiredSessions.find((candidate) => candidate.id === epochId)
      : undefined;
  if (epochId !== undefined && epochId !== "current" && !retired) {
    throw new ContextNotFoundError("No such context epoch");
  }
  return { selectedEpochId: retired?.id ?? "current", retiredSessions, retired };
}

type EpochSelection = ReturnType<typeof resolveEpoch>;

function agentAtEpoch(selected: AgentState, retired: RetiredAgentSession | undefined): AgentState {
  if (!retired) return selected;
  return {
    ...selected,
    model: retired.model ?? "",
    session: {
      ...selected.session,
      sessionId: retired.sessionId,
      sessionFile: retired.sessionFile,
      codexRollout: retired.codexRollout,
      acpBound: retired.acpSessionIds?.length ? true : undefined,
      config: {
        ...selected.session.config,
        backend: retired.backend,
        model: retired.physicalModel ?? retired.model ?? undefined,
      },
    },
  };
}

function epochResponseFields(
  selected: AgentState | undefined,
  selection: EpochSelection,
  currentModel: string | null,
  currentLastPromptTokens: number | null,
): Pick<
  SC.SessionContextResponse,
  "clearCount" | "selectedEpochId" | "epochs" | "retiredSessionsLimit"
> {
  const currentBackend = selected?.session?.config?.backend === "codex" ? "codex" : "pi";
  return {
    clearCount: shared.isSafeNonNegativeInt(selected?.clearCount) ? selected.clearCount : 0,
    selectedEpochId: selection.selectedEpochId,
    retiredSessionsLimit: MAX_RETIRED_SESSIONS,
    epochs: [
      {
        id: "current",
        current: true,
        backend: currentBackend,
        model: currentModel,
        clearedAt: null,
        lastPromptTokens: selection.retired ? null : currentLastPromptTokens,
      },
      ...selection.retiredSessions.map((retired): SC.SessionContextEpoch => ({
        id: retired.id,
        current: false,
        backend: retired.backend,
        model: retired.model,
        clearedAt: retired.clearedAt,
        lastPromptTokens: retired.lastPromptTokens,
      })),
    ],
  };
}

function recoverHeaderSessionId(
  baseDir: string,
  sessionFile: string,
  budget: shared.ByteBudget,
): { headerId: string | null; probeFailed: boolean } {
  let headerId: string | null = null;
  let headerParseFailed = false;
  try {
    const scan = shared.scanCompleteLines(
      sessionFile,
      yaatLayout(baseDir).root,
      (line) => {
        try {
          const parsed = JSON.parse(line) as unknown;
          headerId = piSessionHeaderId(shared.isRecord(parsed) ? parsed : null, false) ?? null;
        } catch {
          headerParseFailed = true;
        }
        return false;
      },
      { budget },
    );
    return {
      headerId,
      probeFailed: headerParseFailed || scan.incomplete || scan.budgetExceeded || scan.oversized,
    };
  } catch (error) {
    return { headerId: null, probeFailed: !shared.isAbsentOrRejectedPathError(error) };
  }
}

type PiBackendResolution =
  | { kind: "acp"; piSessionId: string | null; probeFailed: boolean }
  | { kind: "unverified"; reason?: string }
  | {
      kind: "pi";
      piSessionId: string | null;
      sessionFile: string | null;
      preloaded?: PiTranscriptLoadResult;
    };

function resolvePiBackendSource(
  baseDir: string,
  agent: AgentState,
  budget: shared.ByteBudget,
): PiBackendResolution {
  const sessionFile = shared.nonEmptyString(agent.session?.sessionFile);
  const persistedSessionId = shared.nonEmptyString(agent.session?.sessionId);

  // Prefer the physical session model over the logical selection: Gemini dual-pool
  // routing can keep `agent.model` on `antigravity-acp/...` while running purely on
  // `google-ai-ultra/...` (with a Pi JSONL transcript and no ACP binding).
  const physicalModel = shared.nonEmptyString(agent.session?.config?.model);
  const routeModel = physicalModel ?? agent.model;
  const knownAcp =
    agent.session?.acpBound === true ||
    (typeof routeModel === "string" && routeModel.startsWith(`${ACP}/`));

  if (knownAcp) {
    if (persistedSessionId !== null || sessionFile === null) {
      return { kind: "acp", piSessionId: persistedSessionId, probeFailed: false };
    }
    const recovered = recoverHeaderSessionId(baseDir, sessionFile, budget);
    return { kind: "acp", piSessionId: recovered.headerId, probeFailed: recovered.probeFailed };
  }

  let registryFailed = false;
  let cachedBindings: ReturnType<typeof readAcpBindings> | null = null;
  const isAcpInRegistry = (sessionId: string | null): boolean => {
    if (!sessionId) return false;
    if (!cachedBindings) {
      const layout = yaatLayout(baseDir);
      cachedBindings = readAcpBindings(layout.acpSessionRegistry, layout.root);
      if (cachedBindings.status === "unavailable") registryFailed = true;
    }
    return cachedBindings.status === "ok" && cachedBindings.bindings.has(sessionId);
  };

  let ledgerFailed = false;
  const isAcpInLedger = (sessionId: string | null): boolean => {
    if (!sessionId) return false;
    const snapshot = readOnlyUsageSnapshot(
      baseDir,
      (db) =>
        Boolean(db.prepare(LEDGER_SESSION_SQL).get(sessionId, ACP)) ||
        Boolean(db.prepare(LEDGER_PI_SESSION_SQL).get(sessionId)),
    );
    if (snapshot.status === "failed") {
      ledgerFailed = true;
      return false;
    }
    return snapshot.status !== "missing" && snapshot.value;
  };

  if (isAcpInRegistry(persistedSessionId)) {
    return { kind: "acp", piSessionId: persistedSessionId, probeFailed: false };
  }

  if (sessionFile === null) {
    if (isAcpInLedger(persistedSessionId)) {
      return { kind: "acp", piSessionId: persistedSessionId, probeFailed: false };
    }
    if (registryFailed || ledgerFailed) return { kind: "unverified" };
    return { kind: "pi", piSessionId: persistedSessionId, sessionFile: null };
  }

  // Single bounded scan: verifies ACP absence and parses Pi entries in one pass.
  const loaded = loadPiTranscript(baseDir, sessionFile, persistedSessionId, budget, {
    isAcpSessionId: isAcpInRegistry,
  });
  if (!loaded.ok && loaded.reason === "acp-mirror") {
    return {
      kind: "acp",
      piSessionId: persistedSessionId ?? loaded.headerId,
      probeFailed: loaded.headerParseFailed,
    };
  }

  const effectiveSessionId = persistedSessionId ?? loaded.headerId;
  const unverifiedTranscript = !loaded.ok && loaded.unverifiedSource;
  if (isAcpInLedger(effectiveSessionId)) {
    return { kind: "acp", piSessionId: effectiveSessionId, probeFailed: unverifiedTranscript };
  }
  if (unverifiedTranscript || registryFailed || ledgerFailed) {
    const reason =
      !loaded.ok && loaded.reason === "oversized-line"
        ? "Session transcript contains an oversized line and cannot be verified."
        : undefined;
    return { kind: "unverified", reason };
  }
  return {
    kind: "pi",
    piSessionId: effectiveSessionId,
    sessionFile,
    preloaded: loaded,
  };
}

export type SessionContextReadOptions = {
  maxSessionBytes?: number;
  byteBudget?: shared.ByteBudget;
};

export function readSessionContext(
  baseDir: string,
  query: ContextQuery,
  liveContextWindows?: Record<string, number>,
  opts?: SessionContextReadOptions,
): SC.SessionContextResponse {
  rejectRawDotSegments(baseDir);
  const { ws, agents, selected } = loadWorkspace(baseDir, query.workspaceId, query.agentId);
  const epoch = resolveEpoch(selected, query.epochId);
  const sourceAgent = selected ? agentAtEpoch(selected, epoch.retired) : undefined;
  const currentModel = selected?.model || selected?.session?.config?.model || null;
  const model = epoch.retired ? epoch.retired.model : currentModel;
  const liveWindow =
    selected && !epoch.retired ? (liveContextWindows?.[selected.id] ?? null) : null;
  const inferredWindow = shared.inferContextWindow(model, liveWindow);
  type BaseResponse = Omit<
    SC.SessionContextResponse,
    "clearCount" | "selectedEpochId" | "epochs" | "retiredSessionsLimit"
  >;
  const responseWithDefaults = (patch: Partial<BaseResponse> = {}): SC.SessionContextResponse => {
    const response: BaseResponse = {
      workspaceId: ws.id,
      workspaceName: ws.name,
      agents,
      selectedAgentId: selected?.id ?? null,
      status: "unavailable",
      sourceKind: "none",
      sessionKey: null,
      logicalSessionKey: null,
      partial: false,
      model,
      channel: null,
      contextWindow: inferredWindow,
      summary: shared.emptySummary(),
      timing: shared.emptyTiming(),
      timeline: shared.emptyTimeline(),
      browser: null,
      ...patch,
    };
    return {
      ...response,
      ...epochResponseFields(selected, epoch, currentModel, response.summary.livePromptTokens),
    };
  };

  if (!selected || !sourceAgent) {
    return responseWithDefaults({ statusReason: "Workspace has no agents." });
  }
  const backend = sourceAgent.session?.config?.backend;
  const jobBudget = opts?.byteBudget ?? shared.createByteBudget(opts?.maxSessionBytes);
  if (backend === "codex") {
    return responseWithDefaults(
      readCodexContext(baseDir, query, sourceAgent.session, model, liveWindow, jobBudget),
    );
  }
  if (backend !== "pi") {
    return responseWithDefaults({
      statusReason: "Context inspection is not available for this backend.",
    });
  }

  type ShellResult = AcpContextResult | (PiContextResult & { sourceKind: "pi" });
  const wrapShell = (result: ShellResult, partial: boolean): SC.SessionContextResponse => {
    const response: BaseResponse = {
      workspaceId: ws.id,
      workspaceName: ws.name,
      agents,
      selectedAgentId: selected.id,
      ...result,
      partial,
    };
    return {
      ...response,
      ...epochResponseFields(selected, epoch, currentModel, result.summary.livePromptTokens),
    };
  };

  const resolution = resolvePiBackendSource(baseDir, sourceAgent, jobBudget);
  if (resolution.kind === "acp") {
    const result = readAcpContext({
      ...query,
      baseDir,
      workspaceId: ws.id,
      piSessionId: resolution.piSessionId,
      sessionFile: sourceAgent.session?.sessionFile ?? null,
      acpSessionIds: epoch.retired?.acpSessionIds,
      model,
      contextWindow: liveWindow,
      byteBudget: jobBudget,
    });
    return wrapShell(result, result.partial || resolution.probeFailed);
  }
  if (resolution.kind === "unverified") {
    const fallbackReason = jobBudget.exceeded
      ? "Session transcript exceeds inspection size budget."
      : "Session transcript could not be fully read to verify its source.";
    return responseWithDefaults({
      partial: true,
      statusReason: resolution.reason ?? fallbackReason,
    });
  }

  const result = readPiContext({
    ...query,
    baseDir,
    workspaceId: ws.id,
    sessionId: resolution.piSessionId,
    sessionFile: resolution.sessionFile,
    model,
    contextWindow: liveWindow,
    byteBudget: jobBudget,
    preloaded: resolution.preloaded,
  });
  return wrapShell({ ...result, sourceKind: "pi" }, result.partial);
}

export function readSessionContextItem(
  baseDir: string,
  query: ContextItemQuery,
  opts?: SessionContextReadOptions,
): SC.SessionContextItemBody | null {
  rejectRawDotSegments(baseDir);
  const { selected } = loadWorkspace(baseDir, query.workspaceId, query.agentId);
  const epoch = resolveEpoch(selected, query.epochId);
  const sourceAgent = selected ? agentAtEpoch(selected, epoch.retired) : undefined;
  const jobBudget = opts?.byteBudget ?? shared.createByteBudget(opts?.maxSessionBytes);
  if (sourceAgent?.session?.config?.backend === "codex") {
    return readCodexContextItem(query, sourceAgent.session, jobBudget);
  }
  if (sourceAgent?.session?.config?.backend !== "pi") return null;

  const resolution = resolvePiBackendSource(baseDir, sourceAgent, jobBudget);
  if (resolution.kind === "acp") {
    return readAcpContextItem({
      ...query,
      baseDir,
      piSessionId: resolution.piSessionId,
      sessionFile: sourceAgent.session?.sessionFile ?? null,
      acpSessionIds: epoch.retired?.acpSessionIds,
      byteBudget: jobBudget,
    });
  }
  if (resolution.kind === "unverified") return null;

  return readPiContextItem({
    ...query,
    baseDir,
    sessionFile: resolution.sessionFile,
    sessionId: resolution.piSessionId,
    byteBudget: jobBudget,
    preloaded: resolution.preloaded,
  });
}
