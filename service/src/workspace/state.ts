import * as fs from "fs";
import { diskSpelling } from "../storage/path-identity";
import { isRecord } from "../../../shared/ws-protocol";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import {
  ensurePrivateDir,
  privateDirectoryExists,
  restrictPrivateFile,
  yaatLayout,
} from "../storage/layout";
import { readBounded } from "../storage/regular";
import { HistoryDb } from "./history-db";
import { clearLiveTiming, normalizeEvents } from "./stream-projection";
import { canSummarizeResidentMessage, summarizeResidentMessage } from "./summary";
import type { Message, WorkspaceState } from "./types";

const workspaceIdPattern = /^[a-zA-Z0-9_-]+$/;

export function historyFile(baseDir: string): string {
  return yaatLayout(baseDir).historyFile;
}

// Derived from history.db (history-index.ts); safe to delete.
export function historyIndexFile(baseDir: string): string {
  return yaatLayout(baseDir).historyIndexFile;
}

const histories = new Map<string, HistoryDb>();

export function historyOf(baseDir: string): HistoryDb {
  const file = diskSpelling(historyFile(baseDir));
  if (!histories.has(file)) histories.set(file, new HistoryDb(file));
  return histories.get(file)!;
}

export function historyCacheStats(baseDir: string): { sessions: number; entries: number } {
  const file = diskSpelling(historyFile(baseDir));
  return histories.get(file)?.cacheStats() ?? { sessions: 0, entries: 0 };
}

export function closeHistory(baseDir: string): void {
  const file = diskSpelling(historyFile(baseDir));
  histories.get(file)?.close();
  histories.delete(file);
}

// A state without `messages` describes an unloaded (archived) workspace:
// its history stays as it is. `changed` names the messages to write (new
// and removed ones are found anyway); "all" compares every one. True when
// the history changed.
export function saveWorkspace(
  baseDir: string,
  ws: WorkspaceState,
  changed: ReadonlySet<string> | "all" = "all",
): boolean {
  const { messages, ...meta } = ws;
  // The first dispatch boundary must not become durable before its allocated session ID.
  const layout = yaatLayout(baseDir);
  ensurePrivateDir(layout.workspaceCacheDir, layout.root);
  writeAtomicJson(layout.workspaceMetadataFile(ws.id), meta);
  return messages ? historyOf(baseDir).save(ws.id, messages, changed) : false;
}

// Throws when the history cannot be read: an empty list would be saved
// over it.
export function loadWorkspaceMessages(
  baseDir: string,
  workspaceId: string,
  mapMessage?: (message: Message) => Message,
): Message[] {
  return historyOf(baseDir).load(workspaceId, mapMessage);
}

export function loadWorkspaceMessage(
  baseDir: string,
  workspaceId: string,
  messageId: string,
): Message | undefined {
  return historyOf(baseDir).loadMessage(workspaceId, messageId);
}

export function prepareLoadedMessage(
  msg: Message & { queuedPrompt?: string },
  activeTasks: ReadonlyMap<string, ReadonlySet<string>>,
  pinnedIds?: ReadonlySet<string>,
): Message {
  if (
    msg.detail === "summary" ||
    !msg.events?.length ||
    (msg.status !== "done" && msg.status !== "error" && msg.status !== "outcome_unknown") ||
    msg.steering !== undefined ||
    msg.queuedPrompt !== undefined ||
    pinnedIds?.has(msg.id)
  ) {
    return msg;
  }
  clearLiveTiming(msg);
  normalizeEvents(msg.events, activeTasks.get(msg.agentId ?? ""));
  return canSummarizeResidentMessage(msg, pinnedIds) ? summarizeResidentMessage(msg) : msg;
}

// The history first: a stop in between leaves a workspace to delete again,
// not rows nothing lists.
export function deleteWorkspaceState(baseDir: string, workspaceId: string): void {
  historyOf(baseDir).delete(workspaceId);
  fs.rmSync(yaatLayout(baseDir).workspaceMetadataFile(workspaceId), { force: true });
}

export function saveIndex(baseDir: string, workspaceIds: string[]): void {
  const layout = yaatLayout(baseDir);
  ensurePrivateDir(layout.cacheDir, layout.root);
  writeAtomicJson(layout.workspaceIndexFile, { workspaceIds });
}

function indexIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isRecord(value) || !Array.isArray(value.workspaceIds))
    throw new Error("Invalid workspace index");
  const ids = new Set<string>();
  for (const id of value.workspaceIds) {
    if (typeof id !== "string" || !workspaceIdPattern.test(id) || ids.has(id))
      throw new Error("Invalid workspace ID in index");
    ids.add(id);
  }
  return [...ids];
}

function indexedState(value: unknown, id: string, file: string): WorkspaceState {
  if (value === undefined) throw new Error(`Missing indexed workspace metadata: ${file}`);
  if (isRecord(value) && "messages" in value) {
    throw new Error(`${file} still holds its messages, from before history.db`);
  }
  if (
    !isRecord(value) ||
    value.id !== id ||
    typeof value.name !== "string" ||
    typeof value.project !== "string" ||
    (value.hostId !== undefined && typeof value.hostId !== "string") ||
    typeof value.cwd !== "string" ||
    !Number.isFinite(value.createdAt) ||
    (value.lastActivityAt !== undefined && !Number.isFinite(value.lastActivityAt)) ||
    (value.archivedAt != null && !Number.isFinite(value.archivedAt)) ||
    (value.sealed !== undefined && typeof value.sealed !== "boolean") ||
    !Array.isArray(value.agents) ||
    !value.agents.every(validIndexedAgent) ||
    new Set(value.agents.map((agent: { id: string }) => agent.id)).size !== value.agents.length ||
    (value.projectLink !== undefined && !validProjectLink(value.projectLink)) ||
    (value.aside !== undefined && !validAside(value.aside))
  )
    throw new Error(`Invalid workspace metadata: ${file}`);
  return value as unknown as WorkspaceState;
}

function validIndexedAgent(agent: unknown): agent is { id: string } {
  return (
    isRecord(agent) &&
    typeof agent.id === "string" &&
    agent.id.length > 0 &&
    typeof agent.name === "string" &&
    isRecord(agent.session) &&
    isRecord(agent.session.config) &&
    typeof agent.session.config.cwd === "string" &&
    (agent.session.asyncTasks === undefined ||
      (Array.isArray(agent.session.asyncTasks) &&
        agent.session.asyncTasks.every(
          (task) => isRecord(task) && typeof task.taskId === "string",
        ))) &&
    (agent.pendingTurnFailures === undefined || Array.isArray(agent.pendingTurnFailures)) &&
    (agent.delivered === undefined ||
      (isRecord(agent.delivered) && Array.isArray(agent.delivered.replies)))
  );
}

function validProjectLink(link: unknown): boolean {
  return (
    isRecord(link) &&
    typeof link.projectId === "string" &&
    link.projectId.length > 0 &&
    (link.role === "lead" || link.role === "worker")
  );
}

function validAside(aside: unknown): boolean {
  return (
    isRecord(aside) &&
    typeof aside.parentWorkspaceId === "string" &&
    workspaceIdPattern.test(aside.parentWorkspaceId) &&
    typeof aside.anchorMessageId === "string" &&
    isRecord(aside.anchor) &&
    isRecord(aside.advisors)
  );
}

type Unavailable = (id: string, error: unknown) => void;

function* indexedStates(
  baseDir: string,
  onUnavailable?: Unavailable,
  workspaceId?: string,
): Iterable<WorkspaceState> {
  const layout = yaatLayout(baseDir);
  const read = (file: string): unknown => {
    if (workspaceId === undefined) return readJson(file, undefined, layout.root);
    // Inspector requests are bounded and do not traverse unrelated metadata.
    const { bytes } = readBounded(file, 2 * 1024 * 1024, "Oversized context metadata", layout.root);
    return JSON.parse(bytes.toString().replace(/^\uFEFF/, ""));
  };
  const index = read(layout.workspaceIndexFile);
  if (
    index === undefined &&
    privateDirectoryExists(layout.workspaceCacheDir, layout.root) &&
    fs.readdirSync(layout.workspaceCacheDir).some((file) => file.endsWith(".json"))
  )
    throw new Error("Workspace index missing from existing cache");
  for (const id of indexIds(index)) {
    if (workspaceId !== undefined && id !== workspaceId) continue;
    const file = layout.workspaceMetadataFile(id);
    let state: WorkspaceState;
    try {
      state = indexedState(read(file), id, file);
    } catch (error) {
      if (!onUnavailable) throw error;
      onUnavailable(id, error);
      continue;
    }
    yield state;
  }
}

/** Read indexed metadata for operations that require complete workspace membership. */
export function readIndexedStates(baseDir: string): Iterable<WorkspaceState> {
  return indexedStates(baseDir);
}

/** Inspect readable indexed metadata without opening histories or migrating workspace files. */
export function* readWorkspaceMetadata(
  baseDir: string,
  workspaceId?: string,
): Iterable<WorkspaceState> {
  try {
    yield* indexedStates(baseDir, () => {}, workspaceId);
  } catch {
    // A missing or unreadable index has no safe entries to inspect.
  }
}

export function loadAll(
  baseDir: string,
  onUnavailable?: Unavailable,
  options?: { summarize?: boolean },
): WorkspaceState[] {
  const results: WorkspaceState[] = [];
  const layout = yaatLayout(baseDir);
  for (const ws of indexedStates(baseDir, onUnavailable)) {
    try {
      restrictPrivateFile(layout.workspaceMetadataFile(ws.id), layout.root);
    } catch (error) {
      if (!onUnavailable) throw error;
      onUnavailable(ws.id, error);
      continue;
    }
    if (!results.length && !fs.statSync(layout.historyFile, { throwIfNoEntry: false })?.size)
      throw new Error("Missing workspace history database");
    // Archived and sealed histories stay on disk until opened.
    if (ws.archivedAt == null && !ws.sealed) {
      try {
        if (options?.summarize) {
          const activeTasks = new Map<string, ReadonlySet<string>>(
            ws.agents.map((agent) => [
              agent.id,
              new Set(agent.session.asyncTasks?.map((task) => task.taskId)),
            ]),
          );
          const pinnedIds = new Set(
            ws.agents.flatMap((agent) => agent.pendingTurnFailures?.map((f) => f.replyId) ?? []),
          );
          ws.messages = loadWorkspaceMessages(baseDir, ws.id, (msg) =>
            prepareLoadedMessage(msg, activeTasks, pinnedIds),
          );
        } else {
          ws.messages = loadWorkspaceMessages(baseDir, ws.id);
        }
      } catch (error) {
        // Left unloaded, so nothing saves an empty history over it.
        console.error(`[state] ${ws.id}: history unreadable`, error);
      }
    }
    results.push(ws);
  }
  return results;
}
