import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Auth } from "../../src/server/auth";
import { DeployControl } from "../../src/server/deploy-control";
import { HttpHandler } from "../../src/server/http";
import {
  appendMemorySample,
  collectMemoryDiagnostics,
  formatMemoryReport,
  readMemorySamples,
  toMemorySample,
} from "../../src/server/memory-diagnostics";
import { MEMORY_LOG_MAX_BYTES } from "../../../shared/memory-sample";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { yaatLayout } from "../../src/storage/layout";
import { HistoryResidency } from "../../src/workspace/history-residency";
import { Workspace } from "../../src/workspace/workspace";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { serverDirectories, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";
import { workspaceCallbacks, workspaceRegistry } from "./helpers/workspace-fixture";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function createFixture() {
  const baseDir = testDirectory("yaat-mem-diag-");
  const registry = new WorkspaceRegistry();
  const hosts = workspaceRegistry();
  const residency = new HistoryResidency(baseDir, registry, () => {});
  cleanups.push(async () => {
    await residency.close();
  });

  const activeLead = new Workspace(
    "ws-lead",
    "yaat · lead",
    "yaat",
    "local",
    baseDir,
    hosts,
    workspaceCallbacks,
  );
  activeLead.projectLink = { projectId: "proj-1", role: "lead" };
  activeLead.setMessages([
    {
      id: "m1",
      kind: "user",
      agentId: null,
      content: "u".repeat(120),
      timestamp: 1000,
      status: "done",
    },
    {
      id: "m2",
      kind: "agent",
      agentId: "a1",
      content: "a".repeat(200),
      timestamp: 1001,
      status: "done",
      events: [
        {
          kind: "tool_use",
          content: "x".repeat(600),
          toolName: "Bash",
          toolUseId: "t1",
          toolResult: "r".repeat(1200),
        },
        {
          kind: "thinking",
          content: "k".repeat(400),
        },
        {
          kind: "subagent_done",
          content: "",
          subagent: {
            taskId: "sub-1",
            description: "scout",
            summary: "s".repeat(500),
            status: "completed",
            events: [{ kind: "text", content: "n".repeat(700) }],
          },
        },
        {
          kind: "notice",
          content: "z".repeat(100),
        },
      ],
    },
    {
      id: "m3",
      kind: "agent",
      agentId: "a1",
      content: "b".repeat(120),
      timestamp: 1002,
      status: "streaming",
      events: [
        {
          kind: "tool_use",
          content: "x".repeat(600),
          toolName: "Bash",
          toolUseId: "t2",
          toolResult: "r".repeat(1200),
        },
        {
          kind: "thinking",
          content: "k".repeat(400),
        },
        {
          kind: "subagent_done",
          content: "",
          subagent: {
            taskId: "sub-2",
            description: "scout",
            summary: "s".repeat(500),
            status: "completed",
            events: [{ kind: "text", content: "n".repeat(700) }],
          },
        },
        {
          kind: "notice",
          content: "z".repeat(100),
        },
      ],
    },
  ]);

  const openedArchive = new Workspace(
    "ws-arch-open",
    "archived opened",
    "yaat",
    "local",
    baseDir,
    hosts,
    workspaceCallbacks,
  );
  openedArchive.archivedAt = 500;
  openedArchive.setMessages([
    {
      id: "ao1",
      kind: "user",
      agentId: null,
      content: "hello archived",
      timestamp: 500,
      status: "done",
    },
  ]);

  const coldArchive = new Workspace(
    "ws-arch-cold",
    "archived cold",
    "yaat",
    "local",
    baseDir,
    hosts,
    workspaceCallbacks,
  );
  coldArchive.archivedAt = 400;
  coldArchive.unloadMessages();

  registry.add(activeLead);
  registry.add(openedArchive);
  registry.add(coldArchive);

  // Persist activeLead so HistoryDb.written holds real hash entries.
  residency.flush(activeLead.id, true);

  return { baseDir, registry, residency, activeLead, openedArchive, coldArchive };
}

describe("runtime memory diagnostics", () => {
  it("attributes resident payload by field and residency without waking cold archives", async () => {
    const { baseDir, registry, residency, activeLead, openedArchive, coldArchive } =
      createFixture();

    const report = await collectMemoryDiagnostics(
      { registry, residency, wsHub: { size: 3 }, baseDir },
      1,
    );

    expect(coldArchive.messagesLoaded).toBe(false);
    expect(report.pid).toBe(process.pid);
    expect(report.process.rss).toBeGreaterThan(0);
    expect(report.process.v8.usedHeapSize).toBeGreaterThan(0);
    expect(report.process.heapSpaces.length).toBeGreaterThan(0);
    expect(report.historyWorker).toEqual({ active: false, mode: "idle" });

    expect(report.runtime.wsClients).toBe(3);
    expect(report.runtime.workspaces).toMatchObject({
      total: 3,
      roots: 3,
      asides: 0,
      loaded: 2,
      loadedUnarchived: 1,
      loadedArchived: 1,
      unloadedArchived: 1,
    });
    expect(report.runtime.historyDbCache).toEqual({ sessions: 1, entries: 3 });

    expect(report.messages.totalMessages).toBe(4);
    expect(report.messages.messagesWithEvents).toBe(2);
    expect(report.messages.eventCount).toBe(8);
    expect(report.messages.byResidency.unarchived.workspaces).toBe(1);
    expect(report.messages.byResidency.archived.workspaces).toBe(1);
    // Committed done message m2 was demoted to summary while streaming m3 stays full.
    expect(activeLead.findMessage("m2")?.detail).toBe("summary");
    expect(activeLead.findMessage("m3")?.detail).toBeUndefined();
    expect(report.messages.byDetail.summarized.messages).toBe(1);
    expect(report.messages.byDetail.full.messages).toBe(1);
    expect(report.messages.byDetail.full.eventsBytes).toBeGreaterThan(
      report.messages.byDetail.summarized.eventsBytes,
    );

    const b = report.messages.estimatedBytes;
    expect(b.toolEvents).toBeGreaterThan(1800);
    expect(b.subagentEvents).toBeGreaterThan(1200);
    expect(b.thinkingEvents).toBeGreaterThan(400);
    expect(b.otherEvents).toBeGreaterThan(100);
    expect(b.events).toBeGreaterThan(b.content + b.shell);
    expect(b.total).toBe(b.shell + b.content + b.events);

    // top=1 returns only the largest loaded workspace.
    expect(report.messages.topWorkspaces).toHaveLength(1);
    expect(report.messages.topWorkspaces[0]).toMatchObject({
      id: activeLead.id,
      name: "yaat · lead",
      archived: false,
      role: "lead",
      messages: 3,
      messagesWithEvents: 2,
      eventCount: 8,
    });

    const full = await collectMemoryDiagnostics(
      { registry, residency, wsHub: { size: 3 }, baseDir },
      10,
    );
    expect(full.messages.topWorkspaces.map((w) => w.id)).toEqual([activeLead.id, openedArchive.id]);

    const text = formatMemoryReport(full);
    expect(text).toContain("YAAT Runtime Memory Diagnostics");
    expect(text).toContain("historyDbCache: 1 sessions, 3 hashes");
    expect(text).toContain("detail: summary ");
    expect(text).toContain("yaat · lead");
  });

  it("exposes GET /api/diagnostics/memory behind auth with JSON, text, and top validation", async () => {
    const { baseDir, registry, residency } = createFixture();
    const webDir = path.join(baseDir, "web");
    const uploadsDir = path.join(baseDir, "state", "uploads");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(uploadsDir, { recursive: true });

    const auth = new Auth(() => ({
      username: "u",
      password: "p",
      session_secret: "s1",
      max_age_days: 1,
    }));
    const handler = new HttpHandler({
      auth,
      webDir,
      uploadsDir,
      baseDir,
      memoryDiagnostics: (top) =>
        collectMemoryDiagnostics({ registry, residency, wsHub: { size: 1 }, baseDir }, top),
    });
    const server = http.createServer((req, res) => handler.handle(req, res));
    const port = await listenOnLoopback(server);
    cleanups.push(() => closeLoopback(server));

    expect((await loopbackRequest(port, "/api/diagnostics/memory", undefined, false)).status).toBe(
      401,
    );

    const cookie = sessionCookie((await loopbackRequest(port, "/login", loginForm, false)).headers);
    const authHeaders = { Cookie: cookie };

    const badTop = await loopbackRequest(
      port,
      "/api/diagnostics/memory?top=0",
      { headers: authHeaders },
      false,
    );
    expect(badTop.status).toBe(400);

    const okJson = await loopbackRequest(
      port,
      "/api/diagnostics/memory?top=1",
      { headers: authHeaders },
      false,
    );
    expect(okJson.status).toBe(200);
    const body = JSON.parse(okJson.body.toString()) as {
      messages: { topWorkspaces: Array<{ id: string }> };
      runtime: { wsClients: number };
    };
    expect(body.runtime.wsClients).toBe(1);
    expect(body.messages.topWorkspaces).toHaveLength(1);

    const okText = await loopbackRequest(
      port,
      "/api/diagnostics/memory?format=text",
      { headers: authHeaders },
      false,
    );
    expect(okText.status).toBe(200);
    expect(okText.headers["content-type"]).toContain("text/plain");
    expect(okText.body.toString()).toContain("YAAT Runtime Memory Diagnostics");
  });

  it("answers cmd=memory over DeployControl without mutating deploy leases", async () => {
    const { baseDir, registry, residency } = createFixture();
    let blocked = false;
    let resumedCount = 0;
    const control = new DeployControl(
      {
        installedRepoDir: os.tmpdir(),
        releaseId: "gen-test",
        baseDir,
        label: "test",
        port: 9800,
      },
      () => ({ turns: blocked ? 1 : 0 }),
      async () => {},
      () => {
        resumedCount++;
      },
      20_000,
      undefined,
      undefined,
      (top) => collectMemoryDiagnostics({ registry, residency, wsHub: { size: 2 }, baseDir }, top),
    );

    const status = await control.request({ cmd: "status" });
    await control.request({
      cmd: "seal",
      bootId: status.bootId,
      deployId: "dep-1",
    });
    expect(control.sealed).toBe(true);

    // A blocker appears before cmd=memory; status() would release the lease,
    // whereas cmd=memory must stay strictly read-only.
    blocked = true;
    const result = (await control.request({ cmd: "memory", top: 1 })) as {
      runtime: { wsClients: number };
      messages: { topWorkspaces: Array<{ id: string }> };
    };
    await new Promise((r) => setImmediate(r));
    expect(control.sealed).toBe(true);
    expect(resumedCount).toBe(0);
    expect(result.runtime.wsClients).toBe(2);
    expect(result.messages.topWorkspaces).toHaveLength(1);

    await expect(control.request({ cmd: "memory", top: 0 })).rejects.toThrow("Invalid top value");
    await expect(control.request({ cmd: "memory", top: "5" })).rejects.toThrow("Invalid top value");
    await control.close();
  });

  it("persists bounded 0600 startup and hourly memory samples and surfaces them in reports", async () => {
    const { baseDir, registry, residency } = createFixture();
    const initial = await collectMemoryDiagnostics(
      { registry, residency, wsHub: { size: 1 }, baseDir },
      5,
    );
    expect(initial.recentSamples).toEqual([]);

    const logFile = yaatLayout(baseDir).memoryLogFile;
    appendMemorySample(baseDir, toMemorySample(initial, "startup"), 2);
    appendMemorySample(baseDir, toMemorySample(initial, "hourly"), 2);
    appendMemorySample(baseDir, toMemorySample(initial, "hourly"), 2);

    if (process.platform !== "win32") {
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    }

    // Ring cap keeps only the newest 2 samples.
    const stored = readMemorySamples(baseDir, 10);
    expect(stored).toHaveLength(2);
    expect(stored.map((s) => s.reason)).toEqual(["hourly", "hourly"]);

    // Malformed JSON and parseable incomplete records are both ignored without crashing formatting.
    fs.appendFileSync(
      logFile,
      [
        "not-json",
        JSON.stringify({
          reason: "startup",
          capturedAt: "2026-12-28T00:00:00Z",
          pid: 42,
          rss: 100,
          heapUsed: 50,
        }),
      ].join("\n") + "\n",
    );
    const afterReport = await collectMemoryDiagnostics(
      { registry, residency, wsHub: { size: 1 }, baseDir },
      5,
    );
    expect(afterReport.recentSamples).toHaveLength(2);
    expect(formatMemoryReport(afterReport)).toContain("Automatic Memory Samples (last 2):");

    // Rotation drops corrupt/incomplete records rather than retaining them.
    appendMemorySample(baseDir, toMemorySample(initial, "hourly"), 5);
    const rotatedLines = fs.readFileSync(logFile, "utf8").trim().split("\n");
    expect(rotatedLines).toHaveLength(3);
  });

  it("refuses oversized or non-regular memory logs without clobbering them", async () => {
    const { baseDir, registry, residency } = createFixture();
    const report = await collectMemoryDiagnostics(
      { registry, residency, wsHub: { size: 1 }, baseDir },
      5,
    );
    const sample = toMemorySample(report, "startup");
    const layout = yaatLayout(baseDir);
    fs.mkdirSync(layout.logsDir, { recursive: true });

    // Oversized file: read returns [] safely, append throws and preserves file.
    fs.writeFileSync(layout.memoryLogFile, "x".repeat(MEMORY_LOG_MAX_BYTES + 32));
    expect(readMemorySamples(baseDir)).toEqual([]);
    expect(() => appendMemorySample(baseDir, sample)).toThrow(/Oversized memory diagnostics log/);
    expect(fs.statSync(layout.memoryLogFile).size).toBe(MEMORY_LOG_MAX_BYTES + 32);

    // Symlink target: read returns [] safely, append throws without following or replacing.
    fs.unlinkSync(layout.memoryLogFile);
    const outside = path.join(baseDir, "outside.txt");
    fs.writeFileSync(outside, "keep");
    fs.symlinkSync(outside, layout.memoryLogFile);
    expect(readMemorySamples(baseDir)).toEqual([]);
    expect(() => appendMemorySample(baseDir, sample)).toThrow();
    expect(fs.lstatSync(layout.memoryLogFile).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outside, "utf8")).toBe("keep");
  });

  it("records automatic startup and hourly samples on a real Server and drains cleanly on close", async () => {
    const dirs = serverDirectories("yaat-mem-lifecycle-", (dir) => {
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    });
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    cleanups.push(() => setIntervalSpy.mockRestore());

    const { server } = await startSeededServer(dirs.base, dirs.web, []);
    cleanups.push(async () => {
      await server.close();
    });

    // Wait for the automatic post-restore startup sample to land.
    await vi.waitFor(() => {
      expect(readMemorySamples(dirs.base).map((s) => s.reason)).toContain("startup");
    });

    // Trigger the registered hourly archiveTimer callback directly and confirm an hourly sample is persisted.
    const hourlyCall = setIntervalSpy.mock.calls.find((call) => call[1] === 3600_000);
    expect(hourlyCall).toBeDefined();
    (hourlyCall![0] as () => void)();
    await vi.waitFor(() => {
      expect(readMemorySamples(dirs.base).map((s) => s.reason)).toEqual(["startup", "hourly"]);
    });

    // Trigger another hourly sample right before close() and confirm close() drains it without error.
    (hourlyCall![0] as () => void)();
    await server.close();
    const finalSamples = readMemorySamples(dirs.base);
    expect(finalSamples.length).toBeGreaterThanOrEqual(2);
    expect(finalSamples.length).toBeLessThanOrEqual(3);
  });
});
