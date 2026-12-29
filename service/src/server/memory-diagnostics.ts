import * as v8 from "node:v8";
import {
  MEMORY_LOG_MAX_BYTES,
  MEMORY_LOG_MAX_SAMPLES,
  parseMemorySamplesText,
  type MemorySample,
  type MemorySampleReason,
} from "../../../shared/memory-sample";
import type { StreamEvent } from "../session/types";
import { writeAtomicText } from "../storage/atomic-write";
import { ensurePrivateDir, yaatLayout } from "../storage/layout";
import { readBounded } from "../storage/regular";
import type { HistoryResidency } from "../workspace/history-residency";
import type { HistoryWorkerMemoryStats } from "../workspace/history-service";
import { historyCacheStats } from "../workspace/state";
import type { Message } from "../workspace/types";
import type { Workspace } from "../workspace/workspace";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WsClientHub } from "./ws-hub";

export const DEFAULT_MEMORY_TOP = 15;
export const MAX_MEMORY_TOP = 100;
export { MEMORY_LOG_MAX_SAMPLES, type MemorySample, type MemorySampleReason };
const SAMPLE_TOP_WORKSPACES = 5;
const DEFAULT_RECENT_SAMPLES = 24;

export interface MessageByteBreakdown {
  total: number;
  shell: number;
  content: number;
  events: number;
  toolEvents: number;
  subagentEvents: number;
  thinkingEvents: number;
  otherEvents: number;
}

export interface WorkspaceMemorySummary {
  id: string;
  name: string;
  archived: boolean;
  aside: boolean;
  role: "lead" | "worker" | null;
  lastActivityAt: number;
  messages: number;
  messagesWithEvents: number;
  eventCount: number;
  estimatedBytes: MessageByteBreakdown;
}

export interface MemoryDiagnosticsReport {
  capturedAt: string;
  pid: number;
  uptimeSec: number;
  nodeVersion: string;
  platform: NodeJS.Platform;
  process: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
    v8: {
      totalHeapSize: number;
      usedHeapSize: number;
      heapSizeLimit: number;
      mallocedMemory: number;
      peakMallocedMemory: number;
      totalPhysicalSize: number;
      totalAvailableSize: number;
      externalMemory: number;
      numberOfNativeContexts: number;
      numberOfDetachedContexts: number;
    };
    heapSpaces: Array<{
      name: string;
      size: number;
      used: number;
      physical: number;
    }>;
  };
  historyWorker: HistoryWorkerMemoryStats;
  runtime: {
    wsClients: number;
    workspaces: {
      total: number;
      roots: number;
      asides: number;
      loaded: number;
      loadedUnarchived: number;
      loadedArchived: number;
      unloadedArchived: number;
      pendingSaveTimers: number;
    };
    agents: {
      total: number;
      running: number;
    };
    historyDbCache: {
      sessions: number;
      entries: number;
    };
  };
  messages: {
    note: string;
    totalMessages: number;
    messagesWithEvents: number;
    eventCount: number;
    estimatedBytes: MessageByteBreakdown;
    byDetail: {
      summarized: { messages: number; eventsBytes: number };
      full: { messages: number; eventsBytes: number };
    };
    byResidency: {
      unarchived: { workspaces: number; messages: number; estimatedBytes: number };
      archived: { workspaces: number; messages: number; estimatedBytes: number };
    };
    topWorkspaces: WorkspaceMemorySummary[];
  };
  recentSamples: MemorySample[];
}

export interface MemoryDiagnosticsDeps {
  registry: WorkspaceRegistry;
  residency: HistoryResidency;
  wsHub: Pick<WsClientHub, "size">;
  baseDir: string;
}

const MAX_ESTIMATE_DEPTH = 16;

// Walk resident message trees without serializing JSON strings so inspecting
// large histories avoids multi-megabyte temporary allocations.
function estimateValueBytes(value: unknown, depth = 0): number {
  if (value == null) return 4;
  switch (typeof value) {
    case "string":
      return Buffer.byteLength(value) + 2;
    case "number":
    case "boolean":
      return 8;
    case "object": {
      if (depth >= MAX_ESTIMATE_DEPTH) return 16;
      if (Array.isArray(value)) {
        let sum = 2;
        for (let i = 0; i < value.length; i++) sum += estimateValueBytes(value[i], depth + 1) + 1;
        return sum;
      }
      if (ArrayBuffer.isView(value)) return value.byteLength;
      let sum = 2;
      const record = value as Record<string, unknown>;
      for (const k in record) {
        if (!Object.prototype.hasOwnProperty.call(record, k)) continue;
        const v = record[k];
        if (v === undefined) continue;
        sum += Buffer.byteLength(k) + 4 + estimateValueBytes(v, depth + 1);
      }
      return sum;
    }
    default:
      return 0;
  }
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

function addBreakdown(target: MessageByteBreakdown, delta: MessageByteBreakdown): void {
  target.total += delta.total;
  target.shell += delta.shell;
  target.content += delta.content;
  target.events += delta.events;
  target.toolEvents += delta.toolEvents;
  target.subagentEvents += delta.subagentEvents;
  target.thinkingEvents += delta.thinkingEvents;
  target.otherEvents += delta.otherEvents;
}

function measureMessage(
  message: Message,
  into: MessageByteBreakdown,
  byDetail?: {
    summarized: { messages: number; eventsBytes: number };
    full: { messages: number; eventsBytes: number };
  },
): number {
  const contentBytes = message.content ? Buffer.byteLength(message.content) : 0;
  let shellBytes = 2;
  const record = message as unknown as Record<string, unknown>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    if (key === "content" || key === "events") continue;
    const value = record[key];
    if (value === undefined) continue;
    shellBytes += Buffer.byteLength(key) + 4 + estimateValueBytes(value, 1);
  }
  let eventsBytes = 0;
  let toolEvents = 0;
  let subagentEvents = 0;
  let thinkingEvents = 0;
  let otherEvents = 0;
  const events: StreamEvent[] | undefined = message.events;
  const eventCount = events?.length ?? 0;
  if (events && eventCount > 0) {
    eventsBytes = 2;
    for (let i = 0; i < eventCount; i++) {
      const ev = events[i];
      const bytes = estimateValueBytes(ev, 1) + 1;
      eventsBytes += bytes;
      if (ev.subagent != null) subagentEvents += bytes;
      else if (ev.kind === "tool_use" || ev.kind === "tool_result") toolEvents += bytes;
      else if (ev.kind === "thinking") thinkingEvents += bytes;
      else otherEvents += bytes;
    }
    if (byDetail) {
      const bucket = message.detail === "summary" ? byDetail.summarized : byDetail.full;
      bucket.messages++;
      bucket.eventsBytes += eventsBytes;
    }
  }
  into.shell += shellBytes;
  into.content += contentBytes;
  into.events += eventsBytes;
  into.toolEvents += toolEvents;
  into.subagentEvents += subagentEvents;
  into.thinkingEvents += thinkingEvents;
  into.otherEvents += otherEvents;
  into.total += shellBytes + contentBytes + eventsBytes;
  return eventCount;
}

function truncateName(name: string): string {
  return name.length > 80 ? `${name.slice(0, 77)}...` : name;
}

function summarizeWorkspace(
  workspace: Workspace,
  byDetail: {
    summarized: { messages: number; eventsBytes: number };
    full: { messages: number; eventsBytes: number };
  },
): WorkspaceMemorySummary {
  const estimatedBytes = emptyBreakdown();
  const list = workspace.getMessages();
  let messagesWithEvents = 0;
  let eventCount = 0;
  for (let i = 0; i < list.length; i++) {
    const count = measureMessage(list[i], estimatedBytes, byDetail);
    if (count > 0) {
      messagesWithEvents++;
      eventCount += count;
    }
  }
  return {
    id: workspace.id,
    name: truncateName(workspace.name),
    archived: workspace.isArchived,
    aside: !!workspace.aside,
    role: workspace.projectLink?.role ?? null,
    lastActivityAt: workspace.lastActivityAt,
    messages: list.length,
    messagesWithEvents,
    eventCount,
    estimatedBytes,
  };
}

export async function collectMemoryDiagnostics(
  deps: MemoryDiagnosticsDeps,
  top = DEFAULT_MEMORY_TOP,
): Promise<MemoryDiagnosticsReport> {
  const clampedTop = Math.min(MAX_MEMORY_TOP, Math.max(1, Math.trunc(top)));
  // Sample process/V8 stats and all synchronous main-thread counters together
  // before walking message trees or awaiting the worker thread so the snapshot
  // is internally consistent and does not measure diagnostic traversal overhead.
  const capturedAt = new Date().toISOString();
  const uptimeSec = Math.round(process.uptime());
  const mem = process.memoryUsage();
  const heap = v8.getHeapStatistics();
  const heapSpaces = v8.getHeapSpaceStatistics().map((space) => ({
    name: space.space_name,
    size: space.space_size,
    used: space.space_used_size,
    physical: space.physical_space_size,
  }));
  const wsClients = deps.wsHub.size;
  const roots = deps.registry.rootCount;
  const asides = deps.registry.asideCount;
  const pendingSaveTimers = deps.residency.pendingSaveCount;
  const historyDbCache = historyCacheStats(deps.baseDir);
  const all = deps.registry.all();
  let loadedUnarchived = 0;
  let loadedArchived = 0;
  let unloadedArchived = 0;
  let agentsTotal = 0;
  let agentsRunning = 0;
  const totalBytes = emptyBreakdown();
  let totalMessages = 0;
  let totalMessagesWithEvents = 0;
  let totalEventCount = 0;
  const byDetail = {
    summarized: { messages: 0, eventsBytes: 0 },
    full: { messages: 0, eventsBytes: 0 },
  };
  const unarchivedBucket = { workspaces: 0, messages: 0, estimatedBytes: 0 };
  const archivedBucket = { workspaces: 0, messages: 0, estimatedBytes: 0 };
  const loadedSummaries: WorkspaceMemorySummary[] = [];

  for (const ws of all) {
    agentsTotal += ws.agents.size;
    for (const entry of ws.agents.values()) {
      if (entry.session.isRunning) agentsRunning++;
    }
    if (!ws.messagesLoaded) {
      if (ws.isArchived) unloadedArchived++;
      continue;
    }
    const summary = summarizeWorkspace(ws, byDetail);
    loadedSummaries.push(summary);
    addBreakdown(totalBytes, summary.estimatedBytes);
    totalMessages += summary.messages;
    totalMessagesWithEvents += summary.messagesWithEvents;
    totalEventCount += summary.eventCount;
    if (ws.isArchived) {
      loadedArchived++;
      archivedBucket.workspaces++;
      archivedBucket.messages += summary.messages;
      archivedBucket.estimatedBytes += summary.estimatedBytes.total;
    } else {
      loadedUnarchived++;
      unarchivedBucket.workspaces++;
      unarchivedBucket.messages += summary.messages;
      unarchivedBucket.estimatedBytes += summary.estimatedBytes.total;
    }
  }

  loadedSummaries.sort(
    (a, b) =>
      b.estimatedBytes.total - a.estimatedBytes.total ||
      b.messages - a.messages ||
      a.id.localeCompare(b.id),
  );

  const historyWorker = await deps.residency.searchIndex.memoryUsage();

  return {
    capturedAt,
    pid: process.pid,
    uptimeSec,
    nodeVersion: process.version,
    platform: process.platform,
    process: {
      rss: mem.rss,
      heapTotal: mem.heapTotal,
      heapUsed: mem.heapUsed,
      external: mem.external,
      arrayBuffers: mem.arrayBuffers,
      v8: {
        totalHeapSize: heap.total_heap_size,
        usedHeapSize: heap.used_heap_size,
        heapSizeLimit: heap.heap_size_limit,
        mallocedMemory: heap.malloced_memory,
        peakMallocedMemory: heap.peak_malloced_memory,
        totalPhysicalSize: heap.total_physical_size,
        totalAvailableSize: heap.total_available_size,
        externalMemory: heap.external_memory,
        numberOfNativeContexts: heap.number_of_native_contexts,
        numberOfDetachedContexts: heap.number_of_detached_contexts,
      },
      heapSpaces,
    },
    historyWorker,
    runtime: {
      wsClients,
      workspaces: {
        total: all.length,
        roots,
        asides,
        loaded: loadedUnarchived + loadedArchived,
        loadedUnarchived,
        loadedArchived,
        unloadedArchived,
        pendingSaveTimers,
      },
      agents: {
        total: agentsTotal,
        running: agentsRunning,
      },
      historyDbCache,
    },
    messages: {
      note: "Structural UTF-8 payload estimate of resident JS messages; actual V8 heap usage differs due to object headers, string encoding, and GC headroom.",
      totalMessages,
      messagesWithEvents: totalMessagesWithEvents,
      eventCount: totalEventCount,
      estimatedBytes: totalBytes,
      byDetail,
      byResidency: {
        unarchived: unarchivedBucket,
        archived: archivedBucket,
      },
      topWorkspaces: loadedSummaries.slice(0, clampedTop),
    },
    recentSamples: readMemorySamples(deps.baseDir, DEFAULT_RECENT_SAMPLES),
  };
}

export function toMemorySample(
  report: MemoryDiagnosticsReport,
  reason: MemorySampleReason,
): MemorySample {
  return {
    reason,
    capturedAt: report.capturedAt,
    pid: report.pid,
    uptimeSec: report.uptimeSec,
    rss: report.process.rss,
    heapUsed: report.process.heapUsed,
    heapTotal: report.process.heapTotal,
    external: report.process.external,
    arrayBuffers: report.process.arrayBuffers,
    v8Malloc: report.process.v8.mallocedMemory,
    detachedContexts: report.process.v8.numberOfDetachedContexts,
    workerMode: report.historyWorker.mode,
    workerHeapUsed: report.historyWorker.memory?.heapUsed ?? null,
    workerHeapTotal: report.historyWorker.memory?.heapTotal ?? null,
    wsClients: report.runtime.wsClients,
    workspacesLoaded: report.runtime.workspaces.loaded,
    workspacesLoadedArchived: report.runtime.workspaces.loadedArchived,
    workspacesUnloadedArchived: report.runtime.workspaces.unloadedArchived,
    agentsRunning: report.runtime.agents.running,
    historyDbCacheEntries: report.runtime.historyDbCache.entries,
    residentMessages: report.messages.totalMessages,
    residentBytesTotal: report.messages.estimatedBytes.total,
    residentBytesEvents: report.messages.estimatedBytes.events,
    topWorkspaces: report.messages.topWorkspaces.slice(0, SAMPLE_TOP_WORKSPACES).map((ws) => ({
      id: ws.id,
      name: ws.name,
      archived: ws.archived,
      messages: ws.messages,
      bytes: ws.estimatedBytes.total,
    })),
  };
}

function readBoundedMemoryLogText(baseDir: string): string | null {
  const layout = yaatLayout(baseDir);
  try {
    return readBounded(
      layout.memoryLogFile,
      MEMORY_LOG_MAX_BYTES,
      "Oversized memory diagnostics log",
      layout.root,
    ).bytes.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function readMemorySamples(baseDir: string, limit = MEMORY_LOG_MAX_SAMPLES): MemorySample[] {
  try {
    const raw = readBoundedMemoryLogText(baseDir);
    return raw === null ? [] : parseMemorySamplesText(raw, limit);
  } catch {
    return [];
  }
}

export function appendMemorySample(
  baseDir: string,
  sample: MemorySample,
  maxSamples = MEMORY_LOG_MAX_SAMPLES,
): void {
  const layout = yaatLayout(baseDir);
  ensurePrivateDir(layout.logsDir, layout.root);
  // Propagate non-ENOENT read errors (oversized/non-regular/permission failures)
  // rather than treating them as empty history and replacing the file.
  const raw = readBoundedMemoryLogText(baseDir);
  const existing = raw === null ? [] : parseMemorySamplesText(raw, Math.max(0, maxSamples - 1));
  existing.push(sample);
  const trimmed = existing.slice(-Math.max(1, maxSamples));
  writeAtomicText(
    layout.memoryLogFile,
    trimmed.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
}

function mb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "0.0%";
}

export function formatMemoryReport(report: MemoryDiagnosticsReport): string {
  const { process: proc, historyWorker, runtime, messages } = report;
  const b = messages.estimatedBytes;
  const lines = [
    `YAAT Runtime Memory Diagnostics (${report.capturedAt})`,
    `pid: ${report.pid} | uptime: ${report.uptimeSec}s | node: ${report.nodeVersion} (${report.platform})`,
    "",
    "Process & V8:",
    `  rss: ${mb(proc.rss)} | heapUsed: ${mb(proc.heapUsed)} / ${mb(proc.heapTotal)} (limit ${mb(proc.v8.heapSizeLimit)})`,
    `  external: ${mb(proc.external)} | arrayBuffers: ${mb(proc.arrayBuffers)} | v8Malloc: ${mb(proc.v8.mallocedMemory)} (peak ${mb(proc.v8.peakMallocedMemory)})`,
    `  nativeContexts: ${proc.v8.numberOfNativeContexts} | detachedContexts: ${proc.v8.numberOfDetachedContexts}`,
    historyWorker.active && historyWorker.memory
      ? `  historyWorker (${historyWorker.mode}): heapUsed ${mb(historyWorker.memory.heapUsed)} / ${mb(historyWorker.memory.heapTotal)} | external ${mb(historyWorker.memory.external)}`
      : `  historyWorker: ${historyWorker.mode}${historyWorker.timedOut ? " (timed out)" : ""}`,
    "",
    "Runtime Residency:",
    `  wsClients: ${runtime.wsClients} | agents: ${runtime.agents.running}/${runtime.agents.total} running`,
    `  workspaces: ${runtime.workspaces.total} total (${runtime.workspaces.roots} roots, ${runtime.workspaces.asides} asides)`,
    `  loaded: ${runtime.workspaces.loaded} (${runtime.workspaces.loadedUnarchived} unarchived, ${runtime.workspaces.loadedArchived} archived) | unloadedArchived: ${runtime.workspaces.unloadedArchived} | pendingSaves: ${runtime.workspaces.pendingSaveTimers}`,
    `  historyDbCache: ${runtime.historyDbCache.sessions} sessions, ${runtime.historyDbCache.entries} hashes`,
    "",
    `Resident Messages (${messages.totalMessages} msgs, ${messages.messagesWithEvents} with events, ${messages.eventCount} events):`,
    `  estimated payload: ${mb(b.total)} (unarchived ${mb(messages.byResidency.unarchived.estimatedBytes)}, archived ${mb(messages.byResidency.archived.estimatedBytes)})`,
    `    shell:    ${mb(b.shell)} (${pct(b.shell, b.total)})`,
    `    content:  ${mb(b.content)} (${pct(b.content, b.total)})`,
    `    events:   ${mb(b.events)} (${pct(b.events, b.total)}) [tool ${mb(b.toolEvents)}, subagent ${mb(b.subagentEvents)}, thinking ${mb(b.thinkingEvents)}, other ${mb(b.otherEvents)}]`,
    `      detail: summary ${mb(messages.byDetail.summarized.eventsBytes)} (${messages.byDetail.summarized.messages} msgs) | full ${mb(messages.byDetail.full.eventsBytes)} (${messages.byDetail.full.messages} msgs)`,
  ];
  if (messages.topWorkspaces.length) {
    lines.push("", `Top ${messages.topWorkspaces.length} Resident Workspaces:`);
    for (const ws of messages.topWorkspaces) {
      const tag = ws.archived ? "archived" : ws.role ? ws.role : "active";
      lines.push(
        `  ${mb(ws.estimatedBytes.total).padStart(8)} (ev ${mb(ws.estimatedBytes.events).padStart(8)}) | ${String(ws.messages).padStart(5)} msgs | ${tag.padEnd(8)} | ${ws.id} | ${ws.name}`,
      );
    }
  }
  if (report.recentSamples.length) {
    lines.push("", `Automatic Memory Samples (last ${report.recentSamples.length}):`);
    for (const s of report.recentSamples) {
      const worker = s.workerHeapUsed != null ? mb(s.workerHeapUsed) : s.workerMode;
      lines.push(
        `  ${s.capturedAt.slice(0, 19)}Z ${s.reason.padEnd(7)} pid=${s.pid} | rss ${mb(s.rss).padStart(8)} | heap ${mb(s.heapUsed).padStart(8)}/${mb(s.heapTotal).padStart(8)} | worker ${worker.padStart(8)} | loaded ${String(s.workspacesLoaded).padStart(3)} (${s.workspacesLoadedArchived} arch) | payload ${mb(s.residentBytesTotal).padStart(8)}`,
      );
    }
  }
  return lines.join("\n");
}
