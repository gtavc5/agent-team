import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { yaatLayout } from "../../service/src/storage/layout.ts";
import {
  computeSnapshotDiff,
  formatFootprintSnapshot,
  isLoopbackUrl,
  parseMacFootprint,
  parseProcessTree,
  runCli,
  saveSnapshotFile,
  type FootprintSnapshot,
} from "./memory-footprint.ts";

function makeRuntimeSnapshot(
  capturedAt: string,
  footprintMb: number,
  heapUsedMb: number,
  topWorkspaces: Array<{ id: string; name: string; bytesMb: number; msgs: number }>,
  childrenRssMb: number | null = 0,
): FootprintSnapshot {
  const totalBytes = topWorkspaces.reduce((sum, w) => sum + w.bytesMb * 1048576, 0);
  const totalMsgs = topWorkspaces.reduce((sum, w) => sum + w.msgs, 0);
  return {
    capturedAt,
    source: "socket",
    baseDir: "/tmp/.yaat",
    server: {
      capturedAt,
      pid: 100,
      uptimeSec: 3600,
      nodeVersion: "v26.15.0",
      platform: "darwin",
      process: {
        rss: footprintMb * 1048576,
        heapTotal: (heapUsedMb + 40) * 1048576,
        heapUsed: heapUsedMb * 1048576,
        external: 10 * 1048576,
        arrayBuffers: 2 * 1048576,
        v8: {
          totalHeapSize: (heapUsedMb + 40) * 1048576,
          usedHeapSize: heapUsedMb * 1048576,
          heapSizeLimit: 4096 * 1048576,
          mallocedMemory: 5 * 1048576,
          peakMallocedMemory: 8 * 1048576,
          totalPhysicalSize: heapUsedMb * 1048576,
          totalAvailableSize: 3000 * 1048576,
          externalMemory: 10 * 1048576,
          numberOfNativeContexts: 2,
          numberOfDetachedContexts: 0,
        },
        heapSpaces: [],
      },
      historyWorker: { active: false, mode: "idle" },
      runtime: {
        wsClients: 2,
        workspaces: {
          total: 10,
          roots: 10,
          asides: 0,
          loaded: topWorkspaces.length,
          loadedUnarchived: topWorkspaces.length,
          loadedArchived: 0,
          unloadedArchived: 10 - topWorkspaces.length,
          pendingSaveTimers: 0,
        },
        agents: { total: 4, running: 1 },
        historyDbCache: { sessions: topWorkspaces.length, entries: totalMsgs },
      },
      messages: {
        note: "estimate",
        totalMessages: totalMsgs,
        messagesWithEvents: 10,
        eventCount: 50,
        estimatedBytes: {
          total: totalBytes,
          shell: 1 * 1048576,
          content: 2 * 1048576,
          events: Math.max(0, totalBytes - 3 * 1048576),
          toolEvents: Math.max(0, totalBytes - 3 * 1048576),
          subagentEvents: 0,
          thinkingEvents: 0,
          otherEvents: 0,
        },
        byDetail: {
          summarized: { messages: 8, eventsBytes: Math.max(0, totalBytes - 3 * 1048576) },
          full: { messages: 2, eventsBytes: 0 },
        },
        byResidency: {
          unarchived: {
            workspaces: topWorkspaces.length,
            messages: totalMsgs,
            estimatedBytes: totalBytes,
          },
          archived: { workspaces: 0, messages: 0, estimatedBytes: 0 },
        },
        topWorkspaces: topWorkspaces.map((w) => ({
          id: w.id,
          name: w.name,
          archived: false,
          aside: false,
          role: "lead" as const,
          lastActivityAt: 1000,
          messages: w.msgs,
          messagesWithEvents: 10,
          eventCount: 50,
          estimatedBytes: {
            total: w.bytesMb * 1048576,
            shell: 1 * 1048576,
            content: 2 * 1048576,
            events: Math.max(0, (w.bytesMb - 3) * 1048576),
            toolEvents: Math.max(0, (w.bytesMb - 3) * 1048576),
            subagentEvents: 0,
            thinkingEvents: 0,
            otherEvents: 0,
          },
        })),
      },
      recentSamples: [],
    },
    os: {
      pid: 100,
      rssBytes: footprintMb * 1048576,
      macFootprint: { footprintBytes: footprintMb * 1048576, categories: [] },
      children:
        childrenRssMb === null
          ? null
          : {
              count: childrenRssMb > 0 ? 1 : 0,
              totalRssBytes: childrenRssMb * 1048576,
              byLabel: [],
            },
    },
    offlineHistory: null,
  };
}

void test("parseMacFootprint parses physical footprint and top dirty VM categories", () => {
  const sample = `
======================================================================
node [13227]: 64-bit    Footprint: 789 MB (16384 bytes per page)
======================================================================

  Dirty      Clean  Reclaimable    Regions    Category
    ---        ---          ---        ---    ---
 611 MB        0 B       912 KB       2455    App-Specific Tag 16
 112 MB        0 B        89 MB         97    Malloc Small
  54 MB        0 B          0 B          1    page table
6320 KB        0 B          0 B          2    Malloc Large
`;
  const parsed = parseMacFootprint(sample, 3);
  assert.ok(parsed);
  assert.equal(parsed.footprintBytes, 789 * 1024 * 1024);
  assert.equal(parsed.categories.length, 3);
  assert.deepEqual(parsed.categories[0], {
    category: "App-Specific Tag 16",
    dirtyBytes: 611 * 1024 * 1024,
    cleanBytes: 0,
    reclaimableBytes: 912 * 1024,
    regions: 2455,
  });
  assert.equal(parsed.categories[2].category, "page table");
});

void test("parseProcessTree walks descendants of rootPid only and classifies agent processes", () => {
  const ps = `
13227     1 772432 /opt/homebrew/opt/node/bin/node /Users/amagi/src/yaat/server.js
20945 13227 256880 pi
21021 20945  41168 /opt/homebrew/bin/node /path/agy-acp-supervisor.mjs --command agy acp
21022 21021 255056 /Users/amagi/.local/bin/agy acp --app-data-dir antigravity-acp
21024 21022  66432 /opt/homebrew/bin/node /path/agy-mcp-stdio.mjs
99999     1 100000 /usr/bin/unrelated
`;
  const tree = parseProcessTree(ps, 13227);
  assert.equal(tree.rootRssBytes, 772432 * 1024);
  assert.deepEqual(
    tree.children.map((c) => [c.pid, c.label]),
    [
      [20945, "pi"],
      [21021, "agy-acp-supervisor"],
      [21022, "agy acp"],
      [21024, "agy-mcp-stdio"],
    ],
  );
});

void test("computeSnapshotDiff avoids fictitious growth on ranking turnover and unavailable children", () => {
  const prev = makeRuntimeSnapshot(
    "2026-12-28T00:00:00.000Z",
    700,
    300,
    [{ id: "ws-lead", name: "yaat · lead", bytesMb: 80, msgs: 1000 }],
    200,
  );
  const curr = makeRuntimeSnapshot(
    "2026-12-28T02:00:00.000Z",
    760,
    330,
    [
      { id: "ws-new-top", name: "rose to top", bytesMb: 101, msgs: 900 },
      { id: "ws-lead", name: "yaat · lead", bytesMb: 90, msgs: 1050 },
    ],
    null,
  );
  const diff = computeSnapshotDiff(prev, curr);

  assert.equal(diff.elapsedSec, 7200);
  assert.equal(diff.osFootprintDelta, 60 * 1048576);
  assert.equal(diff.heapUsedDelta, 30 * 1048576);
  // Unavailable child RSS in current snapshot must stay null instead of -200 MB.
  assert.equal(diff.childrenRssDelta, null);
  // Only shared IDs appear in topGrowingWorkspaces; ws-new-top is reported as newly entered.
  assert.deepEqual(
    diff.topGrowingWorkspaces.map((w) => [w.id, w.deltaBytes, w.deltaMessages]),
    [["ws-lead", 10 * 1048576, 50]],
  );
  assert.deepEqual(
    diff.enteredTopWorkspaces.map((w) => [w.id, w.currBytes]),
    [["ws-new-top", 101 * 1048576]],
  );

  const formatted = formatFootprintSnapshot(curr, diff);
  assert.match(formatted, /Delta vs Previous Snapshot \(elapsed 2h 0m 0s\)/);
  assert.match(formatted, /\+60\.00 MB \(\+30\.00 MB\/hr\)/);
  assert.match(formatted, /Newly Entered Top List \(previous size unknown\):/);
  assert.doesNotMatch(formatted, /childrenRSS:/);
});

void test("computeSnapshotDiff skips workspace comparison across incompatible snapshot modes", () => {
  const prev = makeRuntimeSnapshot("2026-12-28T00:00:00.000Z", 700, 300, [
    { id: "ws-lead", name: "yaat · lead", bytesMb: 80, msgs: 1000 },
  ]);
  const offlineCurr: FootprintSnapshot = {
    capturedAt: "2026-12-28T01:00:00.000Z",
    source: "offline",
    baseDir: "/tmp/.yaat",
    server: null,
    os: null,
    offlineHistory: {
      dbFileBytes: 100,
      walFileBytes: 0,
      indexDbBytes: 0,
      indexedWorkspaces: 1,
      unarchivedWorkspaces: 1,
      archivedWorkspaces: 0,
      totalMessages: 1000,
      unarchivedMessages: 1000,
      archivedMessages: 0,
      unarchivedRawJsonBytes: 80 * 1048576,
      archivedRawJsonBytes: 0,
      unarchivedBreakdown: {
        total: 80 * 1048576,
        shell: 1,
        content: 1,
        events: 79 * 1048576,
        toolEvents: 79 * 1048576,
        subagentEvents: 0,
        thinkingEvents: 0,
        otherEvents: 0,
      },
      topUnarchived: prev.server!.messages.topWorkspaces,
    },
  };
  const diff = computeSnapshotDiff(prev, offlineCurr);
  assert.match(diff.workspaceComparisonSkipped ?? "", /runtime vs offline/);
  assert.equal(diff.topGrowingWorkspaces.length, 0);
});

void test("isLoopbackUrl distinguishes loopback from remote endpoints", () => {
  assert.equal(isLoopbackUrl("http://127.0.0.1:9800"), true);
  assert.equal(isLoopbackUrl("http://localhost:9800"), true);
  assert.equal(isLoopbackUrl("http://[::1]:9800"), true);
  assert.equal(isLoopbackUrl("https://yaat.example.test"), false);
  assert.equal(isLoopbackUrl("http://192.168.1.10:9800"), false);
});

void test("saveSnapshotFile atomically tightens existing permissive file permissions to 0600", () => {
  using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "yaat-mem-save-"));
  const file = path.join(dir.path, "snap.json");
  fs.writeFileSync(file, "{}", { mode: 0o644 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o644);
  saveSnapshotFile(
    file,
    makeRuntimeSnapshot("2026-12-28T00:00:00.000Z", 100, 50, [
      { id: "ws-1", name: "private", bytesMb: 5, msgs: 10 },
    ]),
  );
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

void test("runCli --save and --compare on the same path reads baseline before overwriting", async () => {
  using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "yaat-mem-cli-"));
  const snapFile = path.join(dir.path, "same.json");
  const prev = makeRuntimeSnapshot("2026-12-28T00:00:00.000Z", 500, 200, [
    { id: "ws-lead", name: "yaat · lead", bytesMb: 50, msgs: 100 },
  ]);
  saveSnapshotFile(snapFile, prev);

  const currReport = makeRuntimeSnapshot("2026-12-28T01:00:00.000Z", 560, 240, [
    { id: "ws-lead", name: "yaat · lead", bytesMb: 65, msgs: 120 },
  ]).server!;
  currReport.pid = process.pid;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(currReport));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  let output = "";
  try {
    await runCli(
      ["--url", `http://127.0.0.1:${port}`, "--save", snapFile, "--compare", snapFile, "--json"],
      {
        write(chunk: string) {
          output += chunk;
          return true;
        },
      },
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const parsed = JSON.parse(output) as {
    snapshot: FootprintSnapshot;
    diff: { heapUsedDelta: number; residentPayloadDelta: number };
  };
  assert.equal(parsed.diff.heapUsedDelta, 40 * 1048576);
  assert.equal(parsed.diff.residentPayloadDelta, 15 * 1048576);
  const saved = JSON.parse(fs.readFileSync(snapFile, "utf8")) as FootprintSnapshot;
  assert.equal(saved.capturedAt, "2026-12-28T01:00:00.000Z");
});

void test("runCli legacy-socket fallback reports OS footprint only without opening history.db", async () => {
  if (process.platform === "win32") return;
  using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "yaat-mem-legacy-"));
  const layout = yaatLayout(dir.path);
  fs.mkdirSync(layout.runDir, { recursive: true });
  fs.mkdirSync(layout.cacheDir, { recursive: true });
  // Place an invalid history.db and index.json so any attempt to open them would throw.
  fs.writeFileSync(layout.workspaceIndexFile, "{invalid json");
  fs.writeFileSync(layout.historyFile, "not-sqlite");

  const sockServer = net.createServer((client) => {
    let buf = "";
    client.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      if (!buf.includes("\n")) return;
      const req = JSON.parse(buf) as { cmd?: string };
      if (req.cmd === "memory") client.end(JSON.stringify({ error: "Unavailable command" }) + "\n");
      else client.end(JSON.stringify({ pid: process.pid, releaseId: "gen-old" }) + "\n");
    });
  });
  await new Promise<void>((resolve) => sockServer.listen(layout.deploySocketFile, resolve));

  let output = "";
  try {
    await runCli(["--base-dir", dir.path, "--json"], {
      write(chunk: string) {
        output += chunk;
        return true;
      },
    });
  } finally {
    await new Promise<void>((resolve) => sockServer.close(() => resolve()));
  }

  const snapshot = JSON.parse(output) as FootprintSnapshot;
  assert.equal(snapshot.source, "legacy-socket");
  assert.equal(snapshot.server, null);
  assert.equal(snapshot.offlineHistory, null);
  assert.equal(snapshot.os?.pid, process.pid);
});

void test("runCli --history scopes trend to latest startup run, skips incomplete records, and rejects conflicting flags", async () => {
  using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "yaat-mem-history-"));
  const layout = yaatLayout(dir.path);
  fs.mkdirSync(layout.logsDir, { recursive: true });
  const baseSample = {
    external: 10 * 1048576,
    arrayBuffers: 1048576,
    v8Malloc: 5 * 1048576,
    detachedContexts: 0,
    workerMode: "worker",
    workerHeapUsed: 30 * 1048576,
    workerHeapTotal: 40 * 1048576,
    wsClients: 1,
    workspacesLoaded: 49,
    workspacesLoadedArchived: 0,
    workspacesUnloadedArchived: 788,
    agentsRunning: 1,
    historyDbCacheEntries: 8000,
    residentMessages: 8000,
    residentBytesEvents: 170 * 1048576,
    topWorkspaces: [],
  };
  const lines = [
    // Previous process before restart (higher RSS, same PID reused later to verify startup boundary).
    JSON.stringify({
      ...baseSample,
      pid: 13227,
      reason: "startup",
      capturedAt: "2026-12-27T20:00:00.000Z",
      uptimeSec: 10,
      rss: 900 * 1048576,
      heapUsed: 500 * 1048576,
      heapTotal: 550 * 1048576,
      residentBytesTotal: 190 * 1048576,
    }),
    // Parseable but incomplete record that must be ignored rather than crashing padStart().
    JSON.stringify({
      reason: "hourly",
      capturedAt: "2026-12-27T21:00:00.000Z",
      pid: 13227,
      rss: 910 * 1048576,
      heapUsed: 510 * 1048576,
    }),
    // New run after restart (same PID reused): trend must start here, NOT at 900 MB.
    JSON.stringify({
      ...baseSample,
      pid: 13227,
      reason: "startup",
      capturedAt: "2026-12-28T00:00:00.000Z",
      uptimeSec: 12,
      rss: 550 * 1048576,
      heapUsed: 300 * 1048576,
      heapTotal: 350 * 1048576,
      residentBytesTotal: 190 * 1048576,
    }),
    JSON.stringify({
      ...baseSample,
      pid: 13227,
      reason: "hourly",
      capturedAt: "2026-12-28T02:00:00.000Z",
      uptimeSec: 7212,
      rss: 610 * 1048576,
      heapUsed: 330 * 1048576,
      heapTotal: 380 * 1048576,
      residentBytesTotal: 196 * 1048576,
    }),
  ];
  fs.writeFileSync(layout.memoryLogFile, lines.join("\n") + "\n", { mode: 0o600 });

  let output = "";
  await runCli(["--base-dir", dir.path, "--history", "10"], {
    write(chunk: string) {
      output += chunk;
      return true;
    },
  });

  // Incomplete record was dropped, leaving 3 valid samples; trend covers only the latest startup->hourly run.
  assert.match(output, /Automatic Memory Timeline \(last 3 samples\):/);
  assert.match(
    output,
    /since startup \(2h 0m 0s, pid 13227\): rss \+60\.00 MB \(\+30\.00 MB\/hr\)/,
  );
  assert.match(output, /heap \+30\.00 MB \(\+15\.00 MB\/hr\)/);

  // Conflicting flags must fail explicitly instead of silently ignoring --history.
  await assert.rejects(
    runCli(["--base-dir", dir.path, "--history", "10", "--save", path.join(dir.path, "out.json")]),
    /--history cannot be combined/,
  );
});
