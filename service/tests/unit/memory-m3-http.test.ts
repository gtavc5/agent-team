import * as http from "node:http";
import * as path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type {
  ChannelBDryRunResponse,
  ChannelBStatusResponse,
  MemoryCard,
  MemoryJobSummary,
  SleepConflictProposal,
  SleepRunSummary,
  SleepStatusResponse,
} from "../../../shared/memory";
import { MemoryService } from "../../src/memory/service";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { initializePrivateStorage, yaatLayout } from "../../src/storage/layout";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { testDirectory } from "./helpers/temp-directory";

async function startMemoryHttpServer(options?: ConstructorParameters<typeof MemoryService>[1]) {
  const dir = testDirectory("yaat-m3-http-");
  initializePrivateStorage(yaatLayout(dir));
  const memory = new MemoryService(dir, options);
  const handler = new HttpHandler({
    auth: new Auth(() => null),
    webDir: dir,
    uploadsDir: path.join(dir, "uploads"),
    baseDir: dir,
    memory: { baseDir: dir, memory },
  });
  const server = http.createServer((req, res) => {
    void handler.handle(req, res);
  });
  const port = await listenOnLoopback(server);
  onTestFinished(async () => {
    await closeLoopback(server);
    await memory.close();
  });
  return { dir, memory, port };
}

describe("M3 HTTP routes: Archive Restore, JSONL Export round-trip, Sleep & Channel B", () => {
  it("restores archived and superseded cards via POST /api/memory/cards/:id/restore", async () => {
    const { memory, port } = await startMemoryHttpServer();
    const archivedCard = memory.createCard({
      track: "behavior",
      title: "Concise replies",
      content: "Keep replies concise and direct.",
      protected: false,
    });
    memory.deleteCard(archivedCard.id, false);
    expect(memory.getCardDetail(archivedCard.id)?.status).toBe("archived");

    const winner = memory.createCard({
      track: "fact",
      title: "Primary editor",
      content: "Primary editor: Neovim",
      asOf: "2026-12-01",
      protected: false,
    });
    const stale = memory.createCard({
      track: "fact",
      title: "Primary editor",
      content: "Primary editor: VS Code",
      asOf: "2026-06-01",
      protected: false,
    });
    memory.patchCard(stale.id, { status: "superseded", supersededBy: winner.id });

    const r1 = await loopbackRequest(
      port,
      `/api/memory/cards/${encodeURIComponent(archivedCard.id)}/restore`,
      { method: "POST" },
    );
    expect(r1.status).toBe(200);
    const restored1 = JSON.parse(r1.body.toString("utf8")) as MemoryCard;
    expect(restored1.status).toBe("active");
    expect(restored1.supersededBy).toBeNull();

    const r2 = await loopbackRequest(
      port,
      `/api/memory/cards/${encodeURIComponent(stale.id)}/restore`,
      { method: "POST" },
    );
    expect(r2.status).toBe(200);
    const restored2 = JSON.parse(r2.body.toString("utf8")) as MemoryCard;
    expect(restored2.status).toBe("active");
    expect(restored2.supersededBy).toBeNull();

    const missing = await loopbackRequest(port, "/api/memory/cards/does-not-exist/restore", {
      method: "POST",
    });
    expect(missing.status).toBe(404);
  });

  it("exports JSONL via GET /api/memory/export and round-trips cleanly into a fresh store", async () => {
    const { memory, port } = await startMemoryHttpServer();
    memory.commitImport({
      content: [
        JSON.stringify({
          id: "EXP-1",
          track: "behavior",
          category: "preference_taste",
          title: "Avoid overengineering",
          content: "Ship the minimal runnable workflow first and iterate from real logs.",
          scope_condition: "Workflow design",
          always_on_core: true,
          as_of: "2026-08-01",
          source_ids: ["L1-0258", "L1-0261"],
        }),
        JSON.stringify({
          id: "EXP-2",
          track: "fact",
          category: "environment_infra",
          title: "Build host",
          content: "Linux CI runs on guan-linux.",
          as_of: "2026-12-10",
          source_ids: ["L1-0900"],
        }),
      ].join("\n"),
    });
    const archived = memory.createCard({
      track: "fact",
      title: "Old host",
      content: "Old host was retired.",
      protected: true,
    });
    memory.deleteCard(archived.id, false);
    const staleFact = memory.createCard({
      track: "fact",
      title: "Build host",
      content: "Build host was legacy-box.",
      asOf: "2026-01-01",
      protected: false,
    });
    memory.patchCard(staleFact.id, { status: "superseded", supersededBy: "EXP-2" });
    memory.store.db
      .prepare(
        "INSERT OR IGNORE INTO memory_lineage(memory_id, source_id, relation, created_at) VALUES(?, ?, 'supersedes', ?)",
      )
      .run("EXP-2", staleFact.id, Date.now());

    // Active-only export excludes archived & superseded cards
    const activeRes = await loopbackRequest(port, "/api/memory/export?format=jsonl&status=active");
    expect(activeRes.status).toBe(200);
    expect(activeRes.headers["content-type"]).toContain("application/x-ndjson");
    expect(activeRes.headers["content-disposition"]).toContain("yaat-memories-");
    const activeText = activeRes.body.toString("utf8");
    const activeLines = activeText.trim().split("\n");
    expect(activeLines).toHaveLength(2);

    // All-status export includes archived & superseded cards too
    const allRes = await loopbackRequest(port, "/api/memory/export?format=jsonl&status=all");
    expect(allRes.status).toBe(200);
    const allText = allRes.body.toString("utf8");
    expect(allText.trim().split("\n")).toHaveLength(4);

    // Round-trip FULL status=all JSONL into a brand-new MemoryService via Channel A import
    const dir2 = testDirectory("yaat-m3-roundtrip-");
    initializePrivateStorage(yaatLayout(dir2));
    const memory2 = new MemoryService(dir2);
    onTestFinished(async () => {
      await memory2.close();
    });

    const imported = memory2.commitImport({ content: allText });
    expect(imported.created).toBe(4);
    expect(imported.invalidRows).toHaveLength(0);

    const card1 = memory2.getCardDetail("EXP-1");
    expect(card1).not.toBeNull();
    expect(card1?.alwaysOnCore).toBe(true);
    expect(card1?.scopeCondition).toBe("Workflow design");
    expect(card1?.lineage.map((e) => e.sourceId).sort()).toEqual(["L1-0258", "L1-0261"]);

    const card2 = memory2.getCardDetail("EXP-2");
    expect(card2?.track).toBe("fact");
    expect(card2?.asOf).toBe("2026-12-10");
    expect(card2?.lineage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: "L1-0900", relation: "derived_from" }),
        expect.objectContaining({ sourceId: staleFact.id, relation: "supersedes" }),
      ]),
    );

    const restoredArchived = memory2.getCardDetail(archived.id);
    expect(restoredArchived?.status).toBe("archived");
    expect(restoredArchived?.protected).toBe(true);

    const restoredSuperseded = memory2.getCardDetail(staleFact.id);
    expect(restoredSuperseded?.status).toBe("superseded");
    expect(restoredSuperseded?.supersededBy).toBe("EXP-2");
    expect(restoredSuperseded?.version).toBe(2);
  });

  it("handles Sleep dry-run, run, protected conflict resolution + undo, and run undo over HTTP", async () => {
    const { memory, port } = await startMemoryHttpServer();
    await memory.updateSettings({ embedderMode: "fts-only" });
    // Unprotected older fact + newer fact -> auto-supersede
    const oldUnprotected = memory.createCard({
      track: "fact",
      category: "environment_infra",
      title: "Build server",
      content: "Build server: old-box-1",
      asOf: "2026-03-01",
      protected: false,
    });
    memory.createCard({
      track: "fact",
      category: "environment_infra",
      title: "Build server",
      content: "Build server: guan-linux",
      asOf: "2026-12-20",
      protected: false,
    });
    // Protected older fact + newer fact -> must queue conflict proposal
    const oldProtected = memory.createCard({
      track: "fact",
      category: "user_profile",
      title: "Primary editor",
      content: "Primary editor: VS Code",
      asOf: "2026-04-01",
      protected: true,
    });
    memory.createCard({
      track: "fact",
      category: "user_profile",
      title: "Primary editor",
      content: "Primary editor: Neovim",
      asOf: "2026-12-25",
      protected: false,
    });

    const dryRes = await loopbackRequest(port, "/api/memory/sleep/dry-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tracks: "fact" }),
    });
    expect(dryRes.status).toBe(200);
    const drySummary = JSON.parse(dryRes.body.toString("utf8")) as SleepRunSummary;
    expect(drySummary.dryRun).toBe(true);
    expect(drySummary.factsSuperseded).toBe(1);
    expect(drySummary.conflictsQueued).toBe(1);
    // Dry-run must not mutate DB
    expect(memory.getCardDetail(oldUnprotected.id)?.status).toBe("active");

    const runRes = await loopbackRequest(port, "/api/memory/sleep/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tracks: "fact" }),
    });
    expect(runRes.status).toBe(202);
    const { job } = JSON.parse(runRes.body.toString("utf8")) as { job: MemoryJobSummary };
    await memory.sleep.waitForActiveRun();

    const statusRes = await loopbackRequest(port, "/api/memory/sleep/status");
    expect(statusRes.status).toBe(200);
    const status = JSON.parse(statusRes.body.toString("utf8")) as SleepStatusResponse;
    expect(status.pendingConflicts).toHaveLength(1);
    expect(status.pendingConflicts[0].protectedCardId).toBe(oldProtected.id);
    expect(memory.getCardDetail(oldUnprotected.id)?.status).toBe("superseded");
    expect(memory.getCardDetail(oldProtected.id)?.status).toBe("active");

    // Resolve conflict -> accept, then undo conflict resolution
    const propId = status.pendingConflicts[0].id;
    const resolveRes = await loopbackRequest(
      port,
      `/api/memory/sleep/conflicts/${encodeURIComponent(propId)}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "accept" }),
      },
    );
    expect(resolveRes.status).toBe(200);
    const { proposal: accepted } = JSON.parse(resolveRes.body.toString("utf8")) as {
      proposal: SleepConflictProposal;
    };
    expect(accepted.status).toBe("accepted");
    expect(memory.getCardDetail(oldProtected.id)?.status).toBe("superseded");

    const undoConflictRes = await loopbackRequest(
      port,
      `/api/memory/sleep/conflicts/${encodeURIComponent(propId)}/undo`,
      { method: "POST" },
    );
    expect(undoConflictRes.status).toBe(200);
    expect(memory.getCardDetail(oldProtected.id)?.status).toBe("active");

    // Undo entire Sleep run
    const undoRunRes = await loopbackRequest(
      port,
      `/api/memory/sleep/runs/${encodeURIComponent(job.id)}/undo`,
      { method: "POST" },
    );
    expect(undoRunRes.status).toBe(200);
    expect(memory.getCardDetail(oldUnprotected.id)?.status).toBe("active");
    expect(memory.getCardDetail(oldUnprotected.id)?.supersededBy).toBeNull();
  });

  it("previews Sleep against the same effective budget as live recall", async () => {
    const { memory, port } = await startMemoryHttpServer({
      config: { enabled: true, budget_chars: 200 },
    });
    await memory.updateSettings({ embedderMode: "fts-only" });
    for (const id of ["rule-a", "rule-b"]) {
      memory.createCard({
        id,
        track: "behavior",
        content: "Never deploy without approval. Review logs before deployment.",
        protected: false,
      });
    }
    const preview = async () => {
      const response = await loopbackRequest(port, "/api/memory/sleep/dry-run", { method: "POST" });
      expect(response.status).toBe(200);
      return JSON.parse(response.body.toString("utf8")) as SleepRunSummary;
    };
    expect(await preview()).toMatchObject({ clustersFound: 1, behaviorCardsArchived: 0 });
    await memory.updateSettings({ retrieval: { budgetChars: 2400 } });
    expect(await preview()).toMatchObject({ clustersFound: 1, behaviorCardsArchived: 2 });
  });

  it("handles Channel B dry-run, run, status, and cancel over HTTP", async () => {
    const { memory, port } = await startMemoryHttpServer();
    const mdContent = [
      "## Session Preferences",
      "User: Always prefer minimal runnable workflows instead of speculative abstractions.",
      "---",
      "User: My main workstation runs macOS on Apple Silicon.",
    ].join("\n");

    const dryRes = await loopbackRequest(port, "/api/memory/channel-b/dry-run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceType: "markdown",
        content: mdContent,
        fileName: "notes.md",
      }),
    });
    expect(dryRes.status).toBe(200);
    const preview = JSON.parse(dryRes.body.toString("utf8")) as ChannelBDryRunResponse;
    expect(preview.sourceType).toBe("markdown");
    expect(preview.newChunks).toBeGreaterThanOrEqual(2);

    const runRes = await loopbackRequest(port, "/api/memory/channel-b/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceType: "markdown",
        content: mdContent,
        fileName: "notes.md",
      }),
    });
    expect(runRes.status).toBe(202);
    const { job } = JSON.parse(runRes.body.toString("utf8")) as { job: MemoryJobSummary };
    const finished = await memory.channelB.waitForJob(job.id);
    expect(finished?.status).toBe("completed");

    const statusRes = await loopbackRequest(port, "/api/memory/channel-b/status");
    expect(statusRes.status).toBe(200);
    const status = JSON.parse(statusRes.body.toString("utf8")) as ChannelBStatusResponse;
    expect(status.recentJobs.some((j) => j.id === job.id && j.status === "completed")).toBe(true);

    // Invalid distillerMode must return 400 (never fail open)
    const badModeRes = await loopbackRequest(port, "/api/memory/channel-b/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceType: "markdown",
        content: mdContent,
        distillerMode: "offine",
      }),
    });
    expect(badModeRes.status).toBe(400);
  });
});

it("rejects missing, non-JSON and unknown embedding commands before starting a job", async () => {
  const { memory, port } = await startMemoryHttpServer();
  await memory.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "ready" },
  });
  expect(memory.getSettings().embedder.ready).toBe(true);
  for (const [type, body] of [
    ["", ""],
    ["text/plain", '{"mode":"rebuild"}'],
    ["application/json", "{"],
    ["application/json", "null"],
    ["application/json", "{}"],
    ["application/json", '{"mode":"rebuid"}'],
  ]) {
    const response = await loopbackRequest(port, "/api/memory/embedder/rebuild", {
      method: "POST",
      headers: { "content-type": type },
      body,
    });
    expect(response.status).toBe(400);
  }
  expect(memory.listJobs()).toEqual([]);
});

it("changes project binding independently of indexed text and clears supersession on PATCH restore", async () => {
  const { memory, port } = await startMemoryHttpServer();
  const card = memory.createCard({
    track: "behavior",
    content: "Install locally",
    protected: false,
  });
  memory.patchCard(card.id, { status: "archived", supersededBy: "merged" });
  const patch = async (body: unknown, status = 200) => {
    const response = await loopbackRequest(port, `/api/memory/cards/${card.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(status);
    return JSON.parse(response.body.toString("utf8")) as unknown;
  };
  expect(await patch({ status: "active", projectScope: " project-a " })).toMatchObject({
    status: "active",
    supersededBy: null,
    projectScope: "project-a",
    protected: true,
  });
  await patch({ projectScope: 42 }, 400);
  expect(memory.getCardDetail(card.id)?.projectScope).toBe("project-a");
  expect(await patch({ projectScope: null })).toMatchObject({ projectScope: null });
});
