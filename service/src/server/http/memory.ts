import type * as http from "node:http";
import type {
  EmbedderMode,
  ImportRequest,
  MemoryCardCreate,
  MemoryCardPatch,
  MemorySettingsPatch,
  MemoryStatus,
  MemoryTrack,
  RetrievalSandboxRequest,
} from "../../../../shared/memory";
import { MemoryConflictError } from "../../memory/store";
import type { MemoryService } from "../../memory/service";
import {
  readSessionTokenSummary,
  type LiveWorkspaceSummarySource,
} from "../../usage/session-summary";
import { json, readJson } from "./response";

const MAX_IMPORT_BODY_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BODY_BYTES = 1024 * 1024;

export interface MemoryRouteDeps {
  baseDir: string;
  memory: MemoryService;
  workspaceSummaryOf?: (workspaceId: string) =>
    | (Omit<LiveWorkspaceSummarySource, "agents"> & {
        projectScope?: string;
        agents: ReadonlyArray<
          LiveWorkspaceSummarySource["agents"][number] & { recallSupported?: boolean }
        >;
      })
    | null;
}

function parseTrack(raw: string | null): "all" | MemoryTrack {
  if (raw === "fact" || raw === "behavior") return raw;
  return "all";
}

function parseStatus(raw: string | null): "all" | MemoryStatus {
  if (raw === "active" || raw === "archived" || raw === "superseded") return raw;
  return "all";
}

function parseBoundedInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export async function handleMemoryHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  searchParams: URLSearchParams,
  deps: MemoryRouteDeps,
): Promise<boolean> {
  if (!pathname.startsWith("/api/memory")) return false;

  const method = req.method ?? "GET";

  try {
    // Section 1: lightweight current-session token summary
    if (pathname === "/api/memory/session-summary") {
      if (method !== "GET") {
        json(res, 405, { error: "Expected GET" });
        return true;
      }
      const workspaceId = searchParams.get("workspaceId")?.trim();
      if (!workspaceId) {
        json(res, 400, { error: "workspaceId is required" });
        return true;
      }
      const agentId = searchParams.get("agentId")?.trim() || undefined;
      const liveWorkspace = deps.workspaceSummaryOf?.(workspaceId) ?? undefined;
      const summary = readSessionTokenSummary(deps.baseDir, workspaceId, {
        agentId,
        liveWorkspace,
      });
      if (!summary) {
        json(res, 404, { error: "No such workspace" });
        return true;
      }
      json(res, 200, summary);
      return true;
    }

    const session = /^\/api\/memory\/sessions\/([^/]+)\/(trace|block)$/.exec(pathname);
    if (session) {
      const trace = session[2] === "trace";
      if (method !== (trace ? "GET" : "POST")) {
        json(res, 405, { error: "Method not allowed" });
        return true;
      }
      const agentId = searchParams.get("agentId")?.trim();
      if (!agentId) {
        json(res, 400, { error: "agentId is required" });
        return true;
      }
      const workspaceId = decodeURIComponent(session[1]);
      const workspace = deps.workspaceSummaryOf?.(workspaceId);
      const agent = workspace?.agents.find(({ state }) => state.id === agentId);
      if (!workspace || !agent) {
        json(res, 404, { error: "No such session" });
        return true;
      }
      if (trace) {
        const result = deps.memory.recall.trace(workspaceId, agentId, workspace.projectScope);
        json(
          res,
          200,
          agent.recallSupported === false ? { ...result, core: [], unsupported: true } : result,
        );
        return true;
      }
      const parsed = await readJson(req, res, MAX_JSON_BODY_BYTES);
      if (!parsed) return true;
      const body = parsed.value as { cardId?: unknown; blocked?: unknown };
      if (
        typeof body?.cardId !== "string" ||
        !body.cardId.trim() ||
        (body.blocked !== undefined && typeof body.blocked !== "boolean")
      ) {
        json(res, 400, { error: "Expected cardId and optional boolean blocked" });
        return true;
      }
      deps.memory.recall.block(workspaceId, agentId, body.cardId, body.blocked);
      json(res, 200, { ok: true });
      return true;
    }

    // Global stats
    if (pathname === "/api/memory/stats") {
      if (method !== "GET") {
        json(res, 405, { error: "Expected GET" });
        return true;
      }
      json(res, 200, deps.memory.getStats());
      return true;
    }

    // Cards list / create
    if (pathname === "/api/memory/cards") {
      if (method === "GET") {
        const result = deps.memory.listCards({
          q: searchParams.get("q") ?? undefined,
          track: parseTrack(searchParams.get("track")),
          status: parseStatus(searchParams.get("status")),
          coreOnly: searchParams.get("coreOnly") === "1" || searchParams.get("coreOnly") === "true",
          protectedOnly:
            searchParams.get("protectedOnly") === "1" ||
            searchParams.get("protectedOnly") === "true",
          limit: parseBoundedInt(searchParams.get("limit"), 50, 1, 200),
          offset: parseBoundedInt(searchParams.get("offset"), 0, 0, 100_000),
        });
        json(res, 200, result);
        return true;
      }
      if (method === "POST") {
        const parsed = await readJson(req, res, MAX_JSON_BODY_BYTES);
        if (!parsed) return true;
        const body = parsed.value as MemoryCardCreate;
        if (
          !body ||
          (body.track !== "fact" && body.track !== "behavior") ||
          typeof body.content !== "string"
        ) {
          json(res, 400, { error: "Invalid card payload" });
          return true;
        }
        const created = deps.memory.createCard(body);
        json(res, 201, created);
        return true;
      }
      json(res, 405, { error: "Method not allowed" });
      return true;
    }

    // Single card detail / patch / archive-or-delete
    const cardMatch = /^\/api\/memory\/cards\/([^/]+)$/.exec(pathname);
    if (cardMatch) {
      const id = decodeURIComponent(cardMatch[1]);
      if (method === "GET") {
        const detail = deps.memory.getCardDetail(id);
        if (!detail) {
          json(res, 404, { error: "Memory card not found" });
          return true;
        }
        json(res, 200, detail);
        return true;
      }
      if (method === "PATCH") {
        const parsed = await readJson(req, res, MAX_JSON_BODY_BYTES);
        if (!parsed) return true;
        const patch = parsed.value as MemoryCardPatch;
        if (
          patch?.expectedVersion !== undefined &&
          (!Number.isInteger(patch.expectedVersion) || patch.expectedVersion < 1)
        ) {
          throw new RangeError("expectedVersion must be a positive integer");
        }
        const updated = deps.memory.patchCard(id, patch ?? {});
        if (!updated) {
          json(res, 404, { error: "Memory card not found" });
          return true;
        }
        json(res, 200, updated);
        return true;
      }
      if (method === "DELETE") {
        const hard = searchParams.get("hard") === "1" || searchParams.get("hard") === "true";
        const deleted = deps.memory.deleteCard(id, hard);
        if (!deleted) {
          json(res, 404, { error: "Memory card not found" });
          return true;
        }
        json(res, 200, { ok: true, id, hard });
        return true;
      }
      json(res, 405, { error: "Method not allowed" });
      return true;
    }

    // Channel A bulk import: dry-run & commit
    if (pathname === "/api/memory/import/dry-run") {
      if (method !== "POST") {
        json(res, 405, { error: "Expected POST" });
        return true;
      }
      const parsed = await readJson(req, res, MAX_IMPORT_BODY_BYTES);
      if (!parsed) return true;
      const body = parsed.value as ImportRequest;
      const preview = deps.memory.dryRunImport(body ?? {});
      json(res, 200, preview);
      return true;
    }

    if (pathname === "/api/memory/import/commit") {
      if (method !== "POST") {
        json(res, 405, { error: "Expected POST" });
        return true;
      }
      const parsed = await readJson(req, res, MAX_IMPORT_BODY_BYTES);
      if (!parsed) return true;
      const body = parsed.value as ImportRequest;
      const result = deps.memory.commitImport(body ?? {});
      json(res, 200, result);
      return true;
    }

    // Retrieval Playground sandbox
    if (pathname === "/api/memory/sandbox/search") {
      if (method !== "POST") {
        json(res, 405, { error: "Expected POST" });
        return true;
      }
      const parsed = await readJson(req, res, MAX_JSON_BODY_BYTES);
      if (!parsed) return true;
      const body = parsed.value as RetrievalSandboxRequest;
      if (!body || typeof body.lastUserTurn !== "string") {
        json(res, 400, { error: "lastUserTurn is required" });
        return true;
      }
      const result = await deps.memory.searchSandbox(body);
      json(res, 200, result);
      return true;
    }

    // Settings & Embedder control
    if (pathname === "/api/memory/settings") {
      if (method === "GET") {
        const probe = searchParams.get("probe") === "1";
        const data = probe ? await deps.memory.getSettingsWithProbe() : deps.memory.getSettings();
        json(res, 200, data);
        return true;
      }
      if (method === "PATCH") {
        const parsed = await readJson(req, res, MAX_JSON_BODY_BYTES);
        if (!parsed) return true;
        const patch = parsed.value as MemorySettingsPatch;
        const data = await deps.memory.updateSettings(patch ?? {});
        json(res, 200, data);
        return true;
      }
      json(res, 405, { error: "Method not allowed" });
      return true;
    }

    if (pathname === "/api/memory/embedder/download") {
      if (method !== "POST") {
        json(res, 405, { error: "Expected POST" });
        return true;
      }
      const status = await deps.memory.downloadLocalModel();
      json(res, 200, status);
      return true;
    }

    if (pathname === "/api/memory/embedder/unload") {
      if (method !== "POST") {
        json(res, 405, { error: "Expected POST" });
        return true;
      }
      const status = await deps.memory.unloadEmbedder();
      json(res, 200, status);
      return true;
    }

    if (pathname === "/api/memory/embedder/rebuild") {
      if (method !== "POST") {
        json(res, 405, { error: "Expected POST" });
        return true;
      }
      type RebuildRequest = {
        mode?: "backfill" | "rebuild";
        expectedMode?: EmbedderMode;
        expectedModelId?: string | null;
      };
      let body: RebuildRequest | null = null;
      if (req.headers["content-type"]?.toLowerCase().includes("application/json")) {
        const parsed = await readJson(req, res, MAX_JSON_BODY_BYTES);
        if (!parsed) return true;
        body = parsed.value as RebuildRequest | null;
      }
      const mode = body?.mode === "backfill" ? "backfill" : "rebuild";
      const job = deps.memory.startEmbeddingJob(mode, {
        expectedMode: body?.expectedMode,
        expectedModelId: body?.expectedModelId,
      });
      json(res, 202, { job });
      return true;
    }

    // Jobs list & cancel
    if (pathname === "/api/memory/jobs") {
      if (method !== "GET") {
        json(res, 405, { error: "Expected GET" });
        return true;
      }
      const limit = parseBoundedInt(searchParams.get("limit"), 20, 1, 100);
      json(res, 200, { jobs: deps.memory.listJobs(limit) });
      return true;
    }

    const cancelMatch = /^\/api\/memory\/jobs\/([^/]+)\/cancel$/.exec(pathname);
    if (cancelMatch) {
      if (method !== "POST") {
        json(res, 405, { error: "Expected POST" });
        return true;
      }
      const id = decodeURIComponent(cancelMatch[1]);
      const job = deps.memory.cancelJob(id);
      if (!job) {
        json(res, 404, { error: "Job not found" });
        return true;
      }
      json(res, 200, { job });
      return true;
    }

    json(res, 404, { error: "Unknown memory route" });
    return true;
  } catch (err) {
    if (err instanceof MemoryConflictError) {
      json(res, 409, {
        error: err.message,
        code: "version_conflict",
        currentVersion: err.currentVersion,
      });
      return true;
    }
    if (err instanceof RangeError) {
      json(res, 400, { error: err.message });
      return true;
    }
    json(res, 500, { error: err instanceof Error ? err.message : "Memory operation failed" });
    return true;
  }
}
