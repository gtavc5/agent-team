import * as fs from "fs";
import * as path from "path";
import {
  yaatLayout,
  ensurePrivateDir,
  restrictPrivateFile,
  PRIVATE_FILE_MODE,
} from "../storage/layout";
import { HistoryDb } from "./history-db";
import { Message, WorkspaceState } from "./workspace";
import type { CommandInfo, StreamEvent } from "../session/types";

interface StateIndex {
  workspaceIds: string[];
}

function indexPath(baseDir: string): string {
  return yaatLayout(baseDir).workspaceIndexFile;
}

let tmpCounter = 0;

function writeJson(file: string, data: unknown, root: string): void {
  const dir = path.dirname(file);
  ensurePrivateDir(dir, root);
  const tmp = `${file}.${process.pid}-${++tmpCounter}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: PRIVATE_FILE_MODE, flag: "wx" });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

// A workspace is <id>.json, what it is (name, folder, agents), and its
// messages in history.db (history-db.ts), which every workspace shares.
function metaPath(baseDir: string, id: string): string {
  return yaatLayout(baseDir).workspaceMetadataFile(id);
}

export function historyFile(baseDir: string): string {
  return yaatLayout(baseDir).historyFile;
}

// Derived from history.db (history-index.ts); safe to delete.
export function historyIndexFile(baseDir: string): string {
  return yaatLayout(baseDir).historyIndexFile;
}

const histories = new Map<string, HistoryDb>();

export function historyOf(baseDir: string): HistoryDb {
  const file = path.resolve(historyFile(baseDir));
  let db = histories.get(file);
  if (!db) {
    db = new HistoryDb(file);
    histories.set(file, db);
  }
  return db;
}

export function closeHistory(baseDir: string): void {
  const file = path.resolve(historyFile(baseDir));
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
  writeJson(metaPath(baseDir, ws.id), meta, baseDir);
  return messages ? historyOf(baseDir).save(ws.id, messages, changed) : false;
}

// Throws when the history cannot be read: an empty list would be saved
// over it.
export function loadWorkspaceMessages(baseDir: string, workspaceId: string): Message[] {
  return historyOf(baseDir).load(workspaceId);
}

// The history first: a stop in between leaves a workspace to delete again,
// not rows nothing lists.
export function deleteWorkspaceState(baseDir: string, workspaceId: string): void {
  historyOf(baseDir).delete(workspaceId);
  fs.rmSync(metaPath(baseDir, workspaceId), { force: true });
  const logs = path.dirname(yaatLayout(baseDir).workspaceLogFile(workspaceId));
  fs.rmSync(logs, { recursive: true, force: true });
  ensuredLogDirs.delete(logs);
}

export function saveIndex(baseDir: string, workspaceIds: string[]): void {
  writeJson(indexPath(baseDir), { workspaceIds }, baseDir);
}

/** Read indexed metadata without opening histories or migrating workspace files. */
export function* readWorkspaceMetadata(baseDir: string): Iterable<WorkspaceState> {
  const index = readJson<StateIndex>(indexPath(baseDir));
  if (!Array.isArray(index?.workspaceIds)) return;
  for (const id of index.workspaceIds) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) continue;
    const state = readJson<WorkspaceState>(metaPath(baseDir, id));
    if (state?.id === id && Array.isArray(state.agents)) yield state;
  }
}

export function loadAll(baseDir: string): WorkspaceState[] {
  const index = readJson<StateIndex>(indexPath(baseDir));
  if (!index) return [];

  const results: WorkspaceState[] = [];
  for (const id of index.workspaceIds) {
    const file = metaPath(baseDir, id);
    const ws = readJson<WorkspaceState>(file);
    if (!ws) continue;
    // Saved before history.db: loaded as it is, the first save would drop
    // the history.
    if (ws.messages) {
      throw new Error(`${file} still holds its messages, from before history.db`);
    }
    if (stripProviderEnv(ws)) writeJson(file, ws, baseDir);
    else restrictPrivateFile(file, baseDir);
    // Archived histories stay on disk until opened.
    if (!ws.archivedAt) {
      try {
        ws.messages = loadWorkspaceMessages(baseDir, id);
      } catch (e) {
        // Left unloaded, so nothing saves an empty history over it.
        console.error(`[state] ${id}: history unreadable`, e);
      }
    }
    results.push(ws);
  }
  return results;
}

// Older builds persisted account tokens and provider keys with the agents.
function stripProviderEnv(ws: WorkspaceState): number {
  let removed = 0;
  for (const a of ws.agents ?? []) {
    if (a.session?.config && "providerEnv" in a.session.config) {
      delete a.session.config.providerEnv;
      removed++;
    }
  }
  return removed;
}

// Thinking fragments are live-view only: the finished block is logged, and
// so are the empty markers of a block's start and end, which date a long
// think or a stalled request.
export function isLoggedEvent(event: StreamEvent): boolean {
  return event.kind !== "thinking_delta" || !event.content;
}

// appendLog runs on every stream event; only stat the directory once per workspace.
const ensuredLogDirs = new Set<string>();

export function appendLog(baseDir: string, workspaceId: string, entry: unknown): void {
  const layout = yaatLayout(baseDir);
  const file = layout.workspaceLogFile(workspaceId);
  const dir = path.dirname(file);
  if (!ensuredLogDirs.has(dir)) {
    ensurePrivateDir(dir, layout.root);
    restrictPrivateFile(file, layout.root);
    ensuredLogDirs.add(dir);
  }
  const flags =
    fs.constants.O_APPEND |
    fs.constants.O_CREAT |
    fs.constants.O_WRONLY |
    fs.constants.O_NOFOLLOW |
    fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags, PRIVATE_FILE_MODE);
  try {
    fs.appendFileSync(fd, JSON.stringify(entry) + "\n");
  } finally {
    fs.closeSync(fd);
  }
}

export function loadCachedCommands(baseDir: string): CommandInfo[] {
  return readJson<{ commands: CommandInfo[] }>(yaatLayout(baseDir).commandsFile)?.commands ?? [];
}

export function saveCachedCommands(baseDir: string, commands: CommandInfo[]): void {
  writeJson(yaatLayout(baseDir).commandsFile, { commands }, baseDir);
}
