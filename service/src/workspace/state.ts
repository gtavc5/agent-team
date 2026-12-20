import * as fs from "fs";
import * as path from "path";
import {
  yaatLayout,
  ensurePrivateDir,
  restrictPrivateFile,
  PRIVATE_FILE_MODE,
} from "../storage/layout";
import { readBounded } from "../storage/regular";
import { HistoryDb } from "./history-db";
import { readJson as readStoredJson } from "../storage/atomic-write";
import { Message, WorkspaceState } from "./types";
import type { CommandInfo } from "../session/types";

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
  try {
    return readStoredJson<T>(file) ?? null;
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
  if (!histories.has(file)) histories.set(file, new HistoryDb(file));
  return histories.get(file)!;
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
}

export function saveIndex(baseDir: string, workspaceIds: string[]): void {
  writeJson(indexPath(baseDir), { workspaceIds }, baseDir);
}

/** Read indexed metadata without opening histories or migrating workspace files. */
export function* readWorkspaceMetadata(
  baseDir: string,
  workspaceId?: string,
): Iterable<WorkspaceState> {
  // Inspector requests must not traverse unrelated files or follow links outside the instance.
  const read = <T>(file: string): T | null => {
    if (workspaceId === undefined) return readJson<T>(file);
    try {
      const { bytes } = readBounded(
        file,
        2 * 1024 * 1024,
        "Oversized context metadata",
        yaatLayout(baseDir).root,
      );
      return JSON.parse(bytes.toString()) as T;
    } catch {
      return null;
    }
  };
  const index = read<StateIndex>(indexPath(baseDir));
  if (!Array.isArray(index?.workspaceIds)) return;
  for (const id of index.workspaceIds) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) continue;
    if (workspaceId !== undefined && id !== workspaceId) continue;
    const state = read<WorkspaceState>(metaPath(baseDir, id));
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
    if (ws.archivedAt == null) {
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

export function loadCachedCommands(baseDir: string): CommandInfo[] {
  return readJson<{ commands: CommandInfo[] }>(yaatLayout(baseDir).commandsFile)?.commands ?? [];
}

export function saveCachedCommands(baseDir: string, commands: CommandInfo[]): void {
  writeJson(yaatLayout(baseDir).commandsFile, { commands }, baseDir);
}
