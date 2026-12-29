import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import type {
  MemoryDiagnosticsReport,
  MessageByteBreakdown,
  WorkspaceMemorySummary,
} from "../../service/src/server/memory-diagnostics.ts";
import { yaatLayout } from "../../service/src/storage/layout.ts";
import {
  MEMORY_LOG_MAX_BYTES,
  parseMemorySamplesText,
  type MemorySample,
} from "../../shared/memory-sample.ts";
import { isScriptMain } from "./script-paths.mjs";

export interface MacFootprintCategory {
  category: string;
  dirtyBytes: number;
  cleanBytes: number;
  reclaimableBytes: number;
  regions: number;
}

export interface MacFootprintSummary {
  footprintBytes: number;
  categories: MacFootprintCategory[];
}

export interface ChildProcessEntry {
  pid: number;
  ppid: number;
  rssBytes: number;
  label: string;
}

export interface OsProcessFootprint {
  pid: number;
  rssBytes: number | null;
  macFootprint: MacFootprintSummary | null;
  children: {
    count: number;
    totalRssBytes: number;
    byLabel: Array<{ label: string; count: number; rssBytes: number }>;
  } | null;
}

export interface OfflineHistorySummary {
  dbFileBytes: number;
  walFileBytes: number;
  indexDbBytes: number;
  indexedWorkspaces: number;
  unarchivedWorkspaces: number;
  archivedWorkspaces: number;
  totalMessages: number;
  unarchivedMessages: number;
  archivedMessages: number;
  unarchivedRawJsonBytes: number;
  archivedRawJsonBytes: number;
  unarchivedBreakdown: MessageByteBreakdown;
  topUnarchived: WorkspaceMemorySummary[];
}

export interface FootprintSnapshot {
  capturedAt: string;
  source: "socket" | "http" | "legacy-socket" | "offline";
  baseDir?: string;
  url?: string;
  note?: string;
  server: MemoryDiagnosticsReport | null;
  os: OsProcessFootprint | null;
  offlineHistory: OfflineHistorySummary | null;
}

export interface WorkspaceDelta {
  id: string;
  name: string;
  archived: boolean;
  prevBytes: number;
  currBytes: number;
  deltaBytes: number;
  deltaMessages: number;
}

export interface EnteredWorkspaceEntry {
  id: string;
  name: string;
  archived: boolean;
  currBytes: number;
  messages: number;
}

export interface SnapshotDiff {
  elapsedSec: number;
  osFootprintDelta: number | null;
  osRssDelta: number | null;
  serverRssDelta: number | null;
  heapUsedDelta: number | null;
  heapTotalDelta: number | null;
  externalDelta: number | null;
  v8MallocDelta: number | null;
  detachedContextsDelta: number | null;
  workerHeapUsedDelta: number | null;
  wsClientsDelta: number | null;
  loadedWorkspacesDelta: number | null;
  loadedArchivedDelta: number | null;
  residentMessagesDelta: number | null;
  residentPayloadDelta: number | null;
  historyDbCacheEntriesDelta: number | null;
  childrenRssDelta: number | null;
  workspaceComparisonSkipped?: string;
  topGrowingWorkspaces: WorkspaceDelta[];
  enteredTopWorkspaces: EnteredWorkspaceEntry[];
}

const SIZE_MULTIPLIERS: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

export function parseSizeBytes(raw: string): number | null {
  const match = /^\s*([\d.]+)\s*(B|KB|MB|GB|TB)\s*$/i.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  const mult = SIZE_MULTIPLIERS[match[2].toUpperCase()];
  if (!Number.isFinite(value) || !mult) return null;
  return Math.round(value * mult);
}

export function parseMacFootprint(output: string, maxCategories = 8): MacFootprintSummary | null {
  const header = /Footprint:\s*([\d.]+\s*(?:B|KB|MB|GB|TB))\b/i.exec(output);
  if (!header) return null;
  const footprintBytes = parseSizeBytes(header[1]);
  if (footprintBytes == null) return null;

  const categories: MacFootprintCategory[] = [];
  let inTable = false;
  for (const line of output.split(/\r?\n/)) {
    if (!inTable) {
      if (/^\s*---\s+---\s+---/.test(line)) inTable = true;
      continue;
    }
    const row =
      /^\s*([\d.]+\s*(?:B|KB|MB|GB|TB))\s+([\d.]+\s*(?:B|KB|MB|GB|TB))\s+([\d.]+\s*(?:B|KB|MB|GB|TB))\s+(\d+)\s+(.+?)\s*$/i.exec(
        line,
      );
    if (!row) {
      if (categories.length > 0 && line.trim() === "") break;
      continue;
    }
    const dirtyBytes = parseSizeBytes(row[1]) ?? 0;
    const cleanBytes = parseSizeBytes(row[2]) ?? 0;
    const reclaimableBytes = parseSizeBytes(row[3]) ?? 0;
    categories.push({
      dirtyBytes,
      cleanBytes,
      reclaimableBytes,
      regions: Number(row[4]),
      category: row[5].trim(),
    });
    if (categories.length >= maxCategories) break;
  }
  return { footprintBytes, categories };
}

function classifyCommand(command: string): string {
  const trimmed = command.trim();
  if (/\bagy-acp-supervisor\b/.test(trimmed)) return "agy-acp-supervisor";
  if (/\bagy-mcp-stdio\b/.test(trimmed)) return "agy-mcp-stdio";
  if (/\bagy\s+acp\b/.test(trimmed)) return "agy acp";
  if (/\bcodex\b/.test(trimmed)) return "codex";
  const first = trimmed.split(/\s+/, 1)[0] ?? trimmed;
  return path.basename(first) || "unknown";
}

export function parseProcessTree(
  psOutput: string,
  rootPid: number,
): { rootRssBytes: number | null; children: ChildProcessEntry[] } {
  const byPid = new Map<number, { pid: number; ppid: number; rssBytes: number; command: string }>();
  const childrenByParent = new Map<number, number[]>();
  for (const line of psOutput.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssBytes = Number(match[3]) * 1024;
    const command = match[4];
    byPid.set(pid, { pid, ppid, rssBytes, command });
    let list = childrenByParent.get(ppid);
    if (!list) childrenByParent.set(ppid, (list = []));
    list.push(pid);
  }
  const root = byPid.get(rootPid);
  const visited = new Set<number>([rootPid]);
  const queue = [...(childrenByParent.get(rootPid) ?? [])];
  const children: ChildProcessEntry[] = [];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const proc = byPid.get(pid);
    if (!proc) continue;
    children.push({
      pid: proc.pid,
      ppid: proc.ppid,
      rssBytes: proc.rssBytes,
      label: classifyCommand(proc.command),
    });
    for (const next of childrenByParent.get(pid) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return { rootRssBytes: root?.rssBytes ?? null, children };
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function saveSnapshotFile(file: string, snapshot: FootprintSnapshot): void {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
  } finally {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
  }
}

function inspectOsProcess(pid: number): OsProcessFootprint {
  let rootRssBytes: number | null = null;
  let children: ChildProcessEntry[] | null = null;
  if (process.platform !== "win32") {
    try {
      const psOutput = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,command="], {
        encoding: "utf8",
        timeout: 5000,
      });
      const parsed = parseProcessTree(psOutput, pid);
      rootRssBytes = parsed.rootRssBytes;
      children = parsed.children;
    } catch {
      // Leave children null when ps fails so diffs do not fabricate freed RSS.
    }
  }
  let macFootprint: MacFootprintSummary | null = null;
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("footprint", [String(pid)], {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      macFootprint = parseMacFootprint(out);
    } catch {
      // footprint may require matching uid or fail if process exited.
    }
  }
  let childrenSummary: OsProcessFootprint["children"] = null;
  if (children !== null) {
    const grouped = new Map<string, { label: string; count: number; rssBytes: number }>();
    let totalRssBytes = 0;
    for (const child of children) {
      totalRssBytes += child.rssBytes;
      const entry = grouped.get(child.label) ?? { label: child.label, count: 0, rssBytes: 0 };
      entry.count++;
      entry.rssBytes += child.rssBytes;
      grouped.set(child.label, entry);
    }
    const byLabel = [...grouped.values()].sort(
      (a, b) => b.rssBytes - a.rssBytes || a.label.localeCompare(b.label),
    );
    childrenSummary = { count: children.length, totalRssBytes, byLabel };
  }
  return {
    pid,
    rssBytes: rootRssBytes,
    macFootprint,
    children: childrenSummary,
  };
}

function sendSocketCommand(socketFile: string, payload: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketFile);
    let data = "";
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`Timed out querying ${socketFile}`));
    }, 5000);
    client.on("connect", () => {
      client.write(JSON.stringify(payload) + "\n");
    });
    client.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
    });
    client.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(data.trim()));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    client.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emptyBreakdown(): MessageByteBreakdown {
  return {
    total: 0,
    shell: 0,
    content: 0,
    events: 0,
    toolEvents: 0,
    subagentEvents: 0,
    thinkingEvents: 0,
    otherEvents: 0,
  };
}

function inspectOfflineHistory(baseDir: string, top: number): OfflineHistorySummary | null {
  const layout = yaatLayout(baseDir);
  if (!fs.existsSync(layout.historyFile) || !fs.existsSync(layout.workspaceIndexFile)) return null;
  const index = JSON.parse(fs.readFileSync(layout.workspaceIndexFile, "utf8")) as {
    workspaceIds?: string[];
  };
  const ids = Array.isArray(index.workspaceIds) ? index.workspaceIds : [];
  const metaMap = new Map<
    string,
    {
      name: string;
      archived: boolean;
      aside: boolean;
      role: "lead" | "worker" | null;
      lastActivityAt: number;
    }
  >();
  let unarchivedWorkspaces = 0;
  let archivedWorkspaces = 0;
  for (const id of ids) {
    try {
      const meta = JSON.parse(fs.readFileSync(layout.workspaceMetadataFile(id), "utf8")) as {
        name?: string;
        archivedAt?: number | null;
        aside?: unknown;
        projectLink?: { role?: "lead" | "worker" };
        lastActivityAt?: number;
        createdAt?: number;
      };
      const archived = meta.archivedAt != null;
      if (archived) archivedWorkspaces++;
      else unarchivedWorkspaces++;
      metaMap.set(id, {
        name: meta.name ?? id,
        archived,
        aside: meta.aside != null,
        role: meta.projectLink?.role ?? null,
        lastActivityAt: meta.lastActivityAt ?? meta.createdAt ?? 0,
      });
    } catch {
      // Skip unreadable metadata during offline inspection.
    }
  }

  const db = new DatabaseSync(layout.historyFile, { readOnly: true });
  try {
    const stmt = db.prepare("select session, body from messages");
    const perWs = new Map<string, WorkspaceMemorySummary>();
    const unarchivedBreakdown = emptyBreakdown();
    let totalMessages = 0;
    let unarchivedMessages = 0;
    let archivedMessages = 0;
    let unarchivedRawJsonBytes = 0;
    let archivedRawJsonBytes = 0;

    for (const rawRow of stmt.iterate()) {
      const row = rawRow as { session: string; body: string | Uint8Array };
      totalMessages++;
      const raw =
        typeof row.body === "string" ? row.body : zstdDecompressSync(row.body).toString("utf8");
      const rawBytes = Buffer.byteLength(raw);
      const meta = metaMap.get(row.session);
      if (meta?.archived) {
        archivedMessages++;
        archivedRawJsonBytes += rawBytes;
        continue;
      }
      if (!meta) continue;
      unarchivedMessages++;
      unarchivedRawJsonBytes += rawBytes;

      let summary = perWs.get(row.session);
      if (!summary) {
        summary = {
          id: row.session,
          name: meta.name.length > 80 ? `${meta.name.slice(0, 77)}...` : meta.name,
          archived: false,
          aside: meta.aside,
          role: meta.role,
          lastActivityAt: meta.lastActivityAt,
          messages: 0,
          messagesWithEvents: 0,
          eventCount: 0,
          estimatedBytes: emptyBreakdown(),
        };
        perWs.set(row.session, summary);
      }
      summary.messages++;
      const parsed = JSON.parse(raw) as {
        content?: string;
        events?: Array<{ kind?: string; subagent?: unknown }>;
      };
      const contentBytes = parsed.content ? Buffer.byteLength(parsed.content) : 0;
      const events = Array.isArray(parsed.events) ? parsed.events : [];
      let eventsBytes = 0;
      let toolEvents = 0;
      let subagentEvents = 0;
      let thinkingEvents = 0;
      let otherEvents = 0;
      if (events.length > 0) {
        summary.messagesWithEvents++;
        summary.eventCount += events.length;
        for (const ev of events) {
          const eb = Buffer.byteLength(JSON.stringify(ev));
          eventsBytes += eb;
          if (ev.subagent != null) subagentEvents += eb;
          else if (ev.kind === "tool_use" || ev.kind === "tool_result") toolEvents += eb;
          else if (ev.kind === "thinking") thinkingEvents += eb;
          else otherEvents += eb;
        }
      }
      const shellBytes = Math.max(0, rawBytes - contentBytes - eventsBytes);
      for (const target of [summary.estimatedBytes, unarchivedBreakdown]) {
        target.total += rawBytes;
        target.shell += shellBytes;
        target.content += contentBytes;
        target.events += eventsBytes;
        target.toolEvents += toolEvents;
        target.subagentEvents += subagentEvents;
        target.thinkingEvents += thinkingEvents;
        target.otherEvents += otherEvents;
      }
    }

    const topUnarchived = [...perWs.values()]
      .sort((a, b) => b.estimatedBytes.total - a.estimatedBytes.total || b.messages - a.messages)
      .slice(0, top);

    const fileSize = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.size ?? 0;
    return {
      dbFileBytes: fileSize(layout.historyFile),
      walFileBytes: fileSize(`${layout.historyFile}-wal`),
      indexDbBytes: fileSize(layout.historyIndexFile),
      indexedWorkspaces: ids.length,
      unarchivedWorkspaces,
      archivedWorkspaces,
      totalMessages,
      unarchivedMessages,
      archivedMessages,
      unarchivedRawJsonBytes,
      archivedRawJsonBytes,
      unarchivedBreakdown,
      topUnarchived,
    };
  } finally {
    db.close();
  }
}

function deltaOrNull(a: number | null | undefined, b: number | null | undefined): number | null {
  return a != null && b != null ? b - a : null;
}

export function computeSnapshotDiff(
  prev: FootprintSnapshot,
  curr: FootprintSnapshot,
): SnapshotDiff {
  const elapsedSec = Math.max(
    0,
    Math.round((Date.parse(curr.capturedAt) - Date.parse(prev.capturedAt)) / 1000),
  );
  const prevKind = prev.server ? "runtime" : prev.offlineHistory ? "offline" : "none";
  const currKind = curr.server ? "runtime" : curr.offlineHistory ? "offline" : "none";
  let workspaceComparisonSkipped: string | undefined;
  let topGrowingWorkspaces: WorkspaceDelta[] = [];
  let enteredTopWorkspaces: EnteredWorkspaceEntry[] = [];

  if (prevKind !== "none" && currKind !== "none") {
    if (prevKind !== currKind) {
      workspaceComparisonSkipped = `snapshot modes differ (${prevKind} vs ${currKind})`;
    } else {
      const prevList =
        prevKind === "runtime"
          ? prev.server!.messages.topWorkspaces
          : prev.offlineHistory!.topUnarchived;
      const currList =
        currKind === "runtime"
          ? curr.server!.messages.topWorkspaces
          : curr.offlineHistory!.topUnarchived;
      const prevById = new Map(prevList.map((w) => [w.id, w]));
      const shared: WorkspaceDelta[] = [];
      const entered: EnteredWorkspaceEntry[] = [];
      for (const w of currList) {
        const old = prevById.get(w.id);
        if (!old) {
          entered.push({
            id: w.id,
            name: w.name,
            archived: w.archived,
            currBytes: w.estimatedBytes.total,
            messages: w.messages,
          });
          continue;
        }
        const deltaBytes = w.estimatedBytes.total - old.estimatedBytes.total;
        const deltaMessages = w.messages - old.messages;
        if (deltaBytes !== 0 || deltaMessages !== 0) {
          shared.push({
            id: w.id,
            name: w.name,
            archived: w.archived,
            prevBytes: old.estimatedBytes.total,
            currBytes: w.estimatedBytes.total,
            deltaBytes,
            deltaMessages,
          });
        }
      }
      topGrowingWorkspaces = shared
        .sort((a, b) => Math.abs(b.deltaBytes) - Math.abs(a.deltaBytes))
        .slice(0, 10);
      enteredTopWorkspaces = entered.slice(0, 10);
    }
  }

  return {
    elapsedSec,
    osFootprintDelta: deltaOrNull(
      prev.os?.macFootprint?.footprintBytes,
      curr.os?.macFootprint?.footprintBytes,
    ),
    osRssDelta: deltaOrNull(prev.os?.rssBytes, curr.os?.rssBytes),
    serverRssDelta: deltaOrNull(prev.server?.process.rss, curr.server?.process.rss),
    heapUsedDelta: deltaOrNull(prev.server?.process.heapUsed, curr.server?.process.heapUsed),
    heapTotalDelta: deltaOrNull(prev.server?.process.heapTotal, curr.server?.process.heapTotal),
    externalDelta: deltaOrNull(prev.server?.process.external, curr.server?.process.external),
    v8MallocDelta: deltaOrNull(
      prev.server?.process.v8.mallocedMemory,
      curr.server?.process.v8.mallocedMemory,
    ),
    detachedContextsDelta: deltaOrNull(
      prev.server?.process.v8.numberOfDetachedContexts,
      curr.server?.process.v8.numberOfDetachedContexts,
    ),
    workerHeapUsedDelta: deltaOrNull(
      prev.server?.historyWorker.memory?.heapUsed,
      curr.server?.historyWorker.memory?.heapUsed,
    ),
    wsClientsDelta: deltaOrNull(prev.server?.runtime.wsClients, curr.server?.runtime.wsClients),
    loadedWorkspacesDelta: deltaOrNull(
      prev.server?.runtime.workspaces.loaded,
      curr.server?.runtime.workspaces.loaded,
    ),
    loadedArchivedDelta: deltaOrNull(
      prev.server?.runtime.workspaces.loadedArchived,
      curr.server?.runtime.workspaces.loadedArchived,
    ),
    residentMessagesDelta: deltaOrNull(
      prev.server?.messages.totalMessages,
      curr.server?.messages.totalMessages,
    ),
    residentPayloadDelta: deltaOrNull(
      prev.server?.messages.estimatedBytes.total,
      curr.server?.messages.estimatedBytes.total,
    ),
    historyDbCacheEntriesDelta: deltaOrNull(
      prev.server?.runtime.historyDbCache.entries,
      curr.server?.runtime.historyDbCache.entries,
    ),
    childrenRssDelta: deltaOrNull(
      prev.os?.children?.totalRssBytes,
      curr.os?.children?.totalRssBytes,
    ),
    ...(workspaceComparisonSkipped ? { workspaceComparisonSkipped } : {}),
    topGrowingWorkspaces,
    enteredTopWorkspaces,
  };
}

function mb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function signedMb(bytes: number): string {
  const sign = bytes > 0 ? "+" : "";
  return `${sign}${(bytes / 1048576).toFixed(2)} MB`;
}

function signedInt(n: number): string {
  return `${n > 0 ? "+" : ""}${n}`;
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "0.0%";
}

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export function formatFootprintSnapshot(
  snapshot: FootprintSnapshot,
  diff?: SnapshotDiff | null,
): string {
  const lines: string[] = [
    `YAAT Memory Footprint Attribution (${snapshot.capturedAt})`,
    `source: ${snapshot.source}${snapshot.baseDir ? ` | baseDir: ${snapshot.baseDir}` : ""}${snapshot.url ? ` | url: ${snapshot.url}` : ""}`,
  ];
  if (snapshot.note) lines.push(`note: ${snapshot.note}`);

  if (snapshot.os) {
    lines.push("", `OS Process Footprint (pid ${snapshot.os.pid}):`);
    const parts: string[] = [];
    if (snapshot.os.macFootprint)
      parts.push(`physicalFootprint: ${mb(snapshot.os.macFootprint.footprintBytes)}`);
    if (snapshot.os.rssBytes != null) parts.push(`psRSS: ${mb(snapshot.os.rssBytes)}`);
    if (parts.length) lines.push(`  ${parts.join(" | ")}`);
    if (snapshot.os.macFootprint?.categories.length) {
      lines.push("  Top macOS VM categories:");
      for (const cat of snapshot.os.macFootprint.categories) {
        lines.push(
          `    ${mb(cat.dirtyBytes).padStart(8)} dirty | ${mb(cat.reclaimableBytes).padStart(8)} reclaimable | ${String(cat.regions).padStart(4)} regions | ${cat.category}`,
        );
      }
    }
    if (snapshot.os.children && snapshot.os.children.count > 0) {
      const breakdown = snapshot.os.children.byLabel
        .map((c) => `${c.label} x${c.count}: ${mb(c.rssBytes)}`)
        .join(", ");
      lines.push(
        `  Child processes (${snapshot.os.children.count}, separate from server.js): ${mb(snapshot.os.children.totalRssBytes)} RSS [${breakdown}]`,
      );
    }
  }

  if (snapshot.server) {
    const s = snapshot.server;
    const p = s.process;
    const w = s.historyWorker;
    const b = s.messages.estimatedBytes;
    const workerHeap = w.active && w.memory ? w.memory.heapTotal : 0;
    const nodeAccounted = p.heapTotal + p.external + workerHeap;
    lines.push(
      "",
      `Node Runtime Reconciliation (uptime ${formatDuration(s.uptimeSec)}, ${s.nodeVersion}):`,
      `  nodeRSS: ${mb(p.rss)} | v8HeapUsed: ${mb(p.heapUsed)} / ${mb(p.heapTotal)} (physical ${mb(p.v8.totalPhysicalSize)}, limit ${mb(p.v8.heapSizeLimit)})`,
      `  external: ${mb(p.external)} | arrayBuffers: ${mb(p.arrayBuffers)} | v8Malloc: ${mb(p.v8.mallocedMemory)} (peak ${mb(p.v8.peakMallocedMemory)})`,
      `  contexts: native=${p.v8.numberOfNativeContexts} detached=${p.v8.numberOfDetachedContexts}`,
      w.active && w.memory
        ? `  historyWorker (${w.mode}): heapUsed ${mb(w.memory.heapUsed)} / ${mb(w.memory.heapTotal)} | external ${mb(w.memory.external)}`
        : `  historyWorker: ${w.mode}${w.timedOut ? " (timed out)" : ""}`,
    );
    if (snapshot.os?.macFootprint) {
      const gap = snapshot.os.macFootprint.footprintBytes - nodeAccounted;
      lines.push(
        `  OS Footprint vs (main heapTotal + external + worker heapTotal): ${mb(snapshot.os.macFootprint.footprintBytes)} - ${mb(nodeAccounted)} = ${signedMb(gap)} (native/SQLite/page-table/unused V8)`,
      );
    }
    lines.push(
      "",
      "Runtime Residency & Caches:",
      `  wsClients: ${s.runtime.wsClients} | agents: ${s.runtime.agents.running}/${s.runtime.agents.total} running`,
      `  workspaces: ${s.runtime.workspaces.total} total (${s.runtime.workspaces.roots} roots, ${s.runtime.workspaces.asides} asides)`,
      `  loaded: ${s.runtime.workspaces.loaded} (${s.runtime.workspaces.loadedUnarchived} unarchived, ${s.runtime.workspaces.loadedArchived} archived) | unloadedArchived: ${s.runtime.workspaces.unloadedArchived} | pendingSaves: ${s.runtime.workspaces.pendingSaveTimers}`,
      `  historyDbCache: ${s.runtime.historyDbCache.sessions} sessions, ${s.runtime.historyDbCache.entries} hashes`,
      "",
      `Resident Messages (${s.messages.totalMessages} msgs, ${s.messages.messagesWithEvents} with events, ${s.messages.eventCount} events):`,
      `  estimated payload: ${mb(b.total)} (unarchived ${mb(s.messages.byResidency.unarchived.estimatedBytes)}, archived ${mb(s.messages.byResidency.archived.estimatedBytes)})`,
      `    shell:    ${mb(b.shell).padStart(8)} (${pct(b.shell, b.total)})`,
      `    content:  ${mb(b.content).padStart(8)} (${pct(b.content, b.total)})`,
      `    events:   ${mb(b.events).padStart(8)} (${pct(b.events, b.total)}) [tool ${mb(b.toolEvents)}, subagent ${mb(b.subagentEvents)}, thinking ${mb(b.thinkingEvents)}, other ${mb(b.otherEvents)}]`,
    );
    if (s.messages.topWorkspaces.length) {
      lines.push("", `Top ${s.messages.topWorkspaces.length} Resident Workspaces:`);
      for (const ws of s.messages.topWorkspaces) {
        const tag = ws.archived ? "archived" : ws.role ? ws.role : "active";
        lines.push(
          `  ${mb(ws.estimatedBytes.total).padStart(8)} (ev ${mb(ws.estimatedBytes.events).padStart(8)}) | ${String(ws.messages).padStart(5)} msgs | ${tag.padEnd(8)} | ${ws.id} | ${ws.name}`,
        );
      }
    }
    if (s.recentSamples?.length) {
      lines.push(...formatSampleTimeline(s.recentSamples, s.pid));
    }
  } else if (snapshot.offlineHistory) {
    const h = snapshot.offlineHistory;
    const b = h.unarchivedBreakdown;
    lines.push(
      "",
      `Offline history.db Profile (history.db ${mb(h.dbFileBytes)} + wal ${mb(h.walFileBytes)}, history-index.db ${mb(h.indexDbBytes)}):`,
      `  workspaces: ${h.indexedWorkspaces} indexed (${h.unarchivedWorkspaces} unarchived, ${h.archivedWorkspaces} archived)`,
      `  unarchived (loaded at startup): ${h.unarchivedMessages} msgs, ${mb(h.unarchivedRawJsonBytes)} raw JSON`,
      `  archived (lazy on-disk):        ${h.archivedMessages} msgs, ${mb(h.archivedRawJsonBytes)} raw JSON`,
      `  unarchived field breakdown:`,
      `    shell:    ${mb(b.shell).padStart(8)} (${pct(b.shell, b.total)})`,
      `    content:  ${mb(b.content).padStart(8)} (${pct(b.content, b.total)})`,
      `    events:   ${mb(b.events).padStart(8)} (${pct(b.events, b.total)}) [tool ${mb(b.toolEvents)}, subagent ${mb(b.subagentEvents)}, thinking ${mb(b.thinkingEvents)}, other ${mb(b.otherEvents)}]`,
    );
    if (h.topUnarchived.length) {
      lines.push("", `Top ${h.topUnarchived.length} Unarchived Workspaces (on disk):`);
      for (const ws of h.topUnarchived) {
        const tag = ws.role ?? "active";
        lines.push(
          `  ${mb(ws.estimatedBytes.total).padStart(8)} (ev ${mb(ws.estimatedBytes.events).padStart(8)}) | ${String(ws.messages).padStart(5)} msgs | ${tag.padEnd(8)} | ${ws.id} | ${ws.name}`,
        );
      }
    }
  }

  if (diff) {
    const hours = diff.elapsedSec > 0 ? diff.elapsedSec / 3600 : 0;
    const rate = (bytes: number | null) =>
      bytes != null && hours >= 1 / 60 ? ` (${signedMb(bytes / hours)}/hr)` : "";
    lines.push("", `Delta vs Previous Snapshot (elapsed ${formatDuration(diff.elapsedSec)}):`);
    if (diff.osFootprintDelta != null)
      lines.push(
        `  osFootprint:     ${signedMb(diff.osFootprintDelta)}${rate(diff.osFootprintDelta)}`,
      );
    if (diff.osRssDelta != null)
      lines.push(`  osRSS:           ${signedMb(diff.osRssDelta)}${rate(diff.osRssDelta)}`);
    if (diff.serverRssDelta != null)
      lines.push(`  nodeRSS:         ${signedMb(diff.serverRssDelta)}${rate(diff.serverRssDelta)}`);
    if (diff.heapUsedDelta != null)
      lines.push(`  v8HeapUsed:      ${signedMb(diff.heapUsedDelta)}${rate(diff.heapUsedDelta)}`);
    if (diff.heapTotalDelta != null)
      lines.push(`  v8HeapTotal:     ${signedMb(diff.heapTotalDelta)}`);
    if (diff.externalDelta != null)
      lines.push(`  external:        ${signedMb(diff.externalDelta)}`);
    if (diff.v8MallocDelta != null)
      lines.push(`  v8Malloc:        ${signedMb(diff.v8MallocDelta)}`);
    if (diff.workerHeapUsedDelta != null)
      lines.push(`  workerHeapUsed:  ${signedMb(diff.workerHeapUsedDelta)}`);
    if (diff.residentPayloadDelta != null)
      lines.push(
        `  residentPayload: ${signedMb(diff.residentPayloadDelta)} (${signedInt(diff.residentMessagesDelta ?? 0)} msgs)`,
      );
    if (diff.loadedWorkspacesDelta != null || diff.loadedArchivedDelta != null)
      lines.push(
        `  loadedWs:        ${signedInt(diff.loadedWorkspacesDelta ?? 0)} (archived ${signedInt(diff.loadedArchivedDelta ?? 0)})`,
      );
    if (diff.detachedContextsDelta != null && diff.detachedContextsDelta !== 0)
      lines.push(`  detachedCtx:     ${signedInt(diff.detachedContextsDelta)}`);
    if (diff.wsClientsDelta != null && diff.wsClientsDelta !== 0)
      lines.push(`  wsClients:       ${signedInt(diff.wsClientsDelta)}`);
    if (diff.historyDbCacheEntriesDelta != null && diff.historyDbCacheEntriesDelta !== 0)
      lines.push(`  historyDbHashes: ${signedInt(diff.historyDbCacheEntriesDelta)}`);
    if (diff.childrenRssDelta != null)
      lines.push(`  childrenRSS:     ${signedMb(diff.childrenRssDelta)}`);
    if (diff.workspaceComparisonSkipped) {
      lines.push(`  workspaces: skipped (${diff.workspaceComparisonSkipped})`);
    }
    if (diff.topGrowingWorkspaces.length) {
      lines.push("  Changed Workspaces (shared in both top lists):");
      for (const w of diff.topGrowingWorkspaces) {
        lines.push(
          `    ${signedMb(w.deltaBytes).padStart(10)} (${signedInt(w.deltaMessages)} msgs) | ${w.id} | ${w.name}`,
        );
      }
    }
    if (diff.enteredTopWorkspaces.length) {
      lines.push("  Newly Entered Top List (previous size unknown):");
      for (const w of diff.enteredTopWorkspaces) {
        lines.push(
          `    ${mb(w.currBytes).padStart(10)} (${w.messages} msgs) | ${w.id} | ${w.name}`,
        );
      }
    }
  }
  return lines.join("\n");
}

const USAGE = `Usage: npm run diag:memory -- [options]

Inspect YAAT server runtime memory attribution and OS physical footprint.

Options:
  --base-dir <dir>   YAAT base directory (default: AGENT_TEAM_BASE_DIR or ~/.yaat)
  --url <url>        Query GET <url>/api/diagnostics/memory instead of deploy.sock
  --top <n>          Number of top resident workspaces to show (1-100, default 15)
  --history [n]      Show up to n automatic startup/hourly samples from logs/memory-footprint.jsonl (default 48)
  --offline          Inspect history.db directly without querying a running server
  --save <file>      Save snapshot JSON (0600) for later diffing
  --compare <file>   Compare current snapshot against a previously saved JSON file
  --json             Print raw JSON snapshot (and diff if --compare is set)
  -h, --help         Show this help
`;

function latestRunSlice(samples: readonly MemorySample[], currentPid?: number): MemorySample[] {
  if (!samples.length) return [];
  let end = samples.length - 1;
  if (currentPid != null) {
    while (end >= 0 && samples[end].pid !== currentPid) end--;
    if (end < 0) return [];
  }
  const targetPid = samples[end].pid;
  let start = end;
  while (start > 0) {
    if (samples[start].reason === "startup") break;
    if (samples[start - 1].pid !== targetPid) break;
    start--;
  }
  return samples.slice(start, end + 1);
}

function formatSampleTimeline(samples: readonly MemorySample[], currentPid?: number): string[] {
  if (!samples.length) return [];
  const lines = ["", `Automatic Memory Timeline (last ${samples.length} samples):`];
  const currentRun = latestRunSlice(samples, currentPid);
  if (currentRun.length >= 2) {
    const first = currentRun[0];
    const last = currentRun.at(-1)!;
    const elapsedSec = Math.max(
      0,
      Math.round((Date.parse(last.capturedAt) - Date.parse(first.capturedAt)) / 1000),
    );
    const hours = elapsedSec > 0 ? elapsedSec / 3600 : 0;
    const rate = (delta: number) => (hours >= 1 / 60 ? ` (${signedMb(delta / hours)}/hr)` : "");
    lines.push(
      `  since ${first.reason} (${formatDuration(elapsedSec)}, pid ${first.pid}): rss ${signedMb(last.rss - first.rss)}${rate(last.rss - first.rss)} | heap ${signedMb(last.heapUsed - first.heapUsed)}${rate(last.heapUsed - first.heapUsed)} | payload ${signedMb(last.residentBytesTotal - first.residentBytesTotal)} | loaded ${signedInt(last.workspacesLoaded - first.workspacesLoaded)}`,
    );
  }
  for (const s of samples) {
    const worker = s.workerHeapUsed != null ? mb(s.workerHeapUsed) : s.workerMode;
    lines.push(
      `  ${s.capturedAt.slice(0, 19)}Z ${s.reason.padEnd(7)} pid=${String(s.pid).padEnd(6)} | rss ${mb(s.rss).padStart(8)} | heap ${mb(s.heapUsed).padStart(8)}/${mb(s.heapTotal).padStart(8)} | worker ${worker.padStart(8)} | loaded ${String(s.workspacesLoaded).padStart(3)} (${s.workspacesLoadedArchived} arch) | payload ${mb(s.residentBytesTotal).padStart(8)}`,
    );
  }
  return lines;
}

export function readLocalMemoryTimeline(baseDir: string, limit = 48): MemorySample[] {
  const file = yaatLayout(baseDir).memoryLogFile;
  let fd: number | null = null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MEMORY_LOG_MAX_BYTES) return [];
    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(file, flags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.size > MEMORY_LOG_MAX_BYTES) return [];
    const buf = Buffer.allocUnsafe(fstat.size);
    let offset = 0;
    while (offset < fstat.size) {
      const read = fs.readSync(fd, buf, offset, fstat.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return parseMemorySamplesText(buf.subarray(0, offset).toString("utf8"), limit);
  } catch {
    return [];
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function parseArgs(argv: string[]) {
  const opts: {
    baseDir: string;
    url?: string;
    top: number;
    history?: number;
    offline: boolean;
    save?: string;
    compare?: string;
    json: boolean;
    help: boolean;
  } = {
    baseDir: process.env.AGENT_TEAM_BASE_DIR || path.join(os.homedir(), ".yaat"),
    top: 15,
    offline: false,
    json: false,
    help: false,
  };
  const next = (i: number, flag: string) => {
    if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--offline") opts.offline = true;
    else if (arg === "--base-dir") opts.baseDir = next(i++, arg);
    else if (arg === "--url") opts.url = next(i++, arg);
    else if (arg === "--save") opts.save = next(i++, arg);
    else if (arg === "--compare") opts.compare = next(i++, arg);
    else if (arg === "--history") {
      const peek = argv[i + 1];
      if (peek && !peek.startsWith("-")) {
        const parsed = Number(peek);
        if (!/^\d{1,3}$/.test(peek) || parsed < 1 || parsed > 168)
          throw new Error("--history must be an integer from 1 to 168");
        opts.history = parsed;
        i++;
      } else {
        opts.history = 48;
      }
    } else if (arg === "--top") {
      const raw = next(i++, arg);
      const parsed = Number(raw);
      if (!/^\d{1,3}$/.test(raw) || parsed < 1 || parsed > 100)
        throw new Error("--top must be an integer from 1 to 100");
      opts.top = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (opts.history != null && (opts.offline || opts.url || opts.save || opts.compare)) {
    throw new Error("--history cannot be combined with --offline, --url, --save, or --compare");
  }
  return opts;
}

export async function runCli(
  argv: string[],
  out: Pick<NodeJS.WriteStream, "write"> = process.stdout,
): Promise<void> {
  const opts = parseArgs(argv);
  if (opts.help) {
    out.write(USAGE);
    return;
  }
  if (opts.history != null) {
    const samples = readLocalMemoryTimeline(opts.baseDir, opts.history);
    if (opts.json) {
      out.write(JSON.stringify({ baseDir: opts.baseDir, samples }, null, 2) + "\n");
    } else if (!samples.length) {
      out.write(`No automatic memory samples yet at ${yaatLayout(opts.baseDir).memoryLogFile}.\n`);
    } else {
      out.write(formatSampleTimeline(samples).join("\n").trimStart() + "\n");
    }
    return;
  }

  let snapshot: FootprintSnapshot;
  if (opts.offline) {
    snapshot = {
      capturedAt: new Date().toISOString(),
      source: "offline",
      baseDir: opts.baseDir,
      server: null,
      os: null,
      offlineHistory: inspectOfflineHistory(opts.baseDir, opts.top),
    };
  } else if (opts.url) {
    const endpoint = new URL("/api/diagnostics/memory", opts.url);
    endpoint.searchParams.set("top", String(opts.top));
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${endpoint.toString()}`);
    const server = (await res.json()) as MemoryDiagnosticsReport;
    const local = isLoopbackUrl(opts.url);
    snapshot = {
      capturedAt: server.capturedAt,
      source: "http",
      url: opts.url,
      ...(local ? {} : { note: "OS process footprint omitted for non-loopback --url." }),
      server,
      os: local ? inspectOsProcess(server.pid) : null,
      offlineHistory: null,
    };
  } else {
    const socketFile = yaatLayout(opts.baseDir).deploySocketFile;
    const reply = (await sendSocketCommand(socketFile, { cmd: "memory", top: opts.top })) as
      MemoryDiagnosticsReport | { error: string };
    if ("error" in reply) {
      if (reply.error === "Unavailable command") {
        const status = (await sendSocketCommand(socketFile, { cmd: "status" })) as {
          pid?: number;
          releaseId?: string;
        };
        snapshot = {
          capturedAt: new Date().toISOString(),
          source: "legacy-socket",
          baseDir: opts.baseDir,
          note: `Running server (${status.releaseId ?? "unknown"}, pid ${status.pid ?? "?"}) predates cmd=memory; showing OS process footprint only (pass --offline to inspect history.db on disk).`,
          server: null,
          os: typeof status.pid === "number" ? inspectOsProcess(status.pid) : null,
          offlineHistory: null,
        };
      } else {
        throw new Error(reply.error);
      }
    } else {
      snapshot = {
        capturedAt: reply.capturedAt,
        source: "socket",
        baseDir: opts.baseDir,
        server: reply,
        os: inspectOsProcess(reply.pid),
        offlineHistory: null,
      };
    }
  }

  // Compute comparison before writing --save so `--save f --compare f` diffs against the old file.
  let diff: SnapshotDiff | null = null;
  if (opts.compare) {
    const prev = JSON.parse(fs.readFileSync(opts.compare, "utf8")) as FootprintSnapshot;
    diff = computeSnapshotDiff(prev, snapshot);
  }

  if (opts.save) {
    saveSnapshotFile(opts.save, snapshot);
  }

  if (opts.json) {
    out.write(JSON.stringify(diff ? { snapshot, diff } : snapshot, null, 2) + "\n");
  } else {
    out.write(formatFootprintSnapshot(snapshot, diff) + "\n");
  }
}

if (isScriptMain("memory-footprint.ts")) {
  runCli(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
