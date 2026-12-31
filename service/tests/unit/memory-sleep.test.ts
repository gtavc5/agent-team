import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { MemoryWsEvent } from "../../../shared/memory";
import { cardContentHash, renderCardForPrompt } from "../../src/memory/render";
import { commitImport } from "../../src/memory/importer";
import { searchMemories } from "../../src/memory/retrieval";
import { MemoryService } from "../../src/memory/service";
import { DEFAULT_RETRIEVAL_SETTINGS, saveMemorySettings } from "../../src/memory/settings";
import {
  OfflineSleepSynthesizer,
  SleepManager,
  validateBehaviorSynthesis,
  type SleepSynthesizer,
} from "../../src/memory/sleep";
import { MemoryStore, type VectorSlab } from "../../src/memory/store";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

function setup(
  synthesizer?: SleepSynthesizer,
  getRetrieval?: () => typeof DEFAULT_RETRIEVAL_SETTINGS,
) {
  const baseDir = testDirectory("memory-sleep-");
  const store = new MemoryStore(baseDir);
  const events: MemoryWsEvent[] = [];
  const manager = new SleepManager(store, {
    baseDir,
    getActiveModelId: () => null,
    synthesizer,
    getRetrieval,
    onEvent: (e) => events.push(e),
  });
  onTestFinished(async () => {
    await manager.close();
    store.close();
  });
  function fact(
    id: string,
    content: string,
    asOf: string,
    protectedCard = false,
    projectScope: string | null = null,
  ) {
    return store.createCard({
      id,
      track: "fact",
      content,
      asOf,
      protected: protectedCard,
      projectScope,
    });
  }
  function rule(id: string, protectedCard = false, projectScope: string | null = null) {
    return store.createCard({
      id,
      track: "behavior",
      content: "Never deploy without approval. Review logs before deployment.",
      scopeCondition: "Production",
      protected: protectedCard,
      projectScope,
    });
  }
  function lineage(id: string, source: string) {
    store.db
      .prepare(`INSERT INTO memory_lineage(memory_id,source_id,created_at) VALUES(?,?,1)`)
      .run(id, source);
  }
  return { baseDir, store, manager, events, fact, rule, lineage };
}

it("orders fact slots by effective date, isolates projects and restores exact snapshots, FTS and only added edges", async () => {
  const { store, manager, events, fact, lineage } = setup();
  fact("new", "Host OS: Linux", "2026-03-01");
  fact("old", "Host OS: macOS", "2026-01-01");
  const editor = fact("editor", "Editor: Vim", "2026-02-01");
  const other = fact("other", "Host OS: Windows", "2026-04-01", false, "another");
  lineage("old", "common");
  lineage("old", "receipt");
  lineage("new", "common");
  const original = store.listAllCards();
  const job = manager.startRun();
  await manager.waitForActiveRun();
  expect(events.flatMap((e) => (e.kind === "job_progress" ? [e.job.detail.stage] : []))).toEqual([
    "scanning",
    "fact_track",
    "behavior_clustering",
    "synthesizing",
    "committing",
    "completed",
  ]);
  expect(store.getCard("old")).toMatchObject({
    status: "superseded",
    supersededBy: "new",
    version: 2,
  });
  expect(store.getCard("editor")).toEqual(editor);
  expect(store.getCard("other")).toEqual(other);
  expect(store.getCardDetail("new")!.lineage.map((e) => [e.sourceId, e.relation])).toEqual([
    ["common", "derived_from"],
    ["old", "supersedes"],
    ["receipt", "derived_from"],
  ]);
  expect(manager.undoRun(job.id).undoneAt).toBeTypeOf("number");
  expect(store.listAllCards()).toEqual(original);
  expect(store.getCardDetail("new")!.lineage.map((e) => e.sourceId)).toEqual(["common"]);
  expect(
    store.db.prepare(`SELECT memory_id FROM memories_fts WHERE memories_fts MATCH 'macOS'`).all(),
  ).toEqual([{ memory_id: "old" }]);
  expect(() => manager.undoRun(job.id)).toThrow();
});

it("matches Chinese migrations without superseding unrelated facts", async () => {
  const { manager, fact } = setup();
  fact("a", "主用模型：Alpha", "2025-01-01");
  fact("b", "从 Alpha 迁移到 Beta", "2026-01-01");
  fact("c", "宿主机系统：Linux", "2024-01-01");
  expect((await manager.dryRun()).factDiffs).toMatchObject([{ supersededId: "a", winnerId: "b" }]);
});

it("keeps subject context when a replacement starts with a transition", async () => {
  const { store, manager } = setup();
  for (const [id, title, content, asOf] of [
    ["old", "主用模型", "Alpha", "2024-01-01"],
    ["new", "主用模型", "已切换到 Beta", "2025-01-01"],
    ["other", "宿主机", "Linux", "2024-01-01"],
  ])
    store.createCard({ id, title, content, asOf, track: "fact", protected: false });
  expect((await manager.dryRun()).factDiffs).toMatchObject([
    { supersededId: "old", winnerId: "new" },
  ]);
});

it("prefers the active embedding over lexical matches and restores the vector slab after undo", async () => {
  const { baseDir, store, rule } = setup();
  const cards = [rule("a"), rule("b"), rule("c")];
  store.upsertEmbeddingsBatch(
    cards.map((card) => ({
      memoryId: card.id,
      modelId: "active",
      dimensions: 2,
      vector: new Float32Array(card.id === "b" ? [0, 1] : [1, 0]),
      contentHash: cardContentHash(card),
    })),
  );
  const manager = new SleepManager(store, { baseDir, getActiveModelId: () => "active" });
  const job = manager.startRun();
  await manager.waitForActiveRun();
  expect(manager.getStatus().history[0].behaviorMerges.map((m) => m.sourceCardIds)).toEqual([
    ["a", "c"],
  ]);
  expect(store.getVectorSlab("active")?.ids).toEqual(["b"]);
  manager.undoRun(job.id);
  expect(store.getVectorSlab("active")?.ids.sort()).toEqual(["a", "b", "c"]);
  await manager.close();
});

it("excludes unindexed cards from both Sleep tracks when an embedding model is selected", async () => {
  const { baseDir, store, fact, rule, manager: lexical } = setup();
  const indexed = [
    rule("a"),
    rule("b"),
    fact("host-old", "Host OS: macOS", "2025-01-01"),
    fact("host-new", "Host OS: Linux", "2026-01-01"),
    fact("editor-new", "Editor: Vim", "2026-01-01"),
  ];
  const otherModel = [rule("c"), rule("d"), fact("editor-old", "Editor: Emacs", "2025-01-01")];
  for (const [modelId, cards] of [
    ["active", indexed],
    ["old", otherModel],
  ] as const)
    store.upsertEmbeddingsBatch(
      cards.map((card) => ({
        memoryId: card.id,
        modelId,
        dimensions: 1,
        vector: new Float32Array([1]),
        contentHash: cardContentHash(card),
      })),
    );
  let modelId = "active";
  const manager = new SleepManager(store, { baseDir, getActiveModelId: () => modelId });
  onTestFinished(() => manager.close());
  const preview = await manager.dryRun();
  expect(preview).toMatchObject({
    scannedBehaviors: 2,
    scannedFacts: 3,
    unindexedBehaviors: 2,
    unindexedFacts: 1,
    behaviorMerges: [{ sourceCardIds: ["a", "b"] }],
    factDiffs: [{ supersededId: "host-old", winnerId: "host-new" }],
  });
  expect(await lexical.dryRun()).toMatchObject({
    scannedBehaviors: 4,
    scannedFacts: 4,
    factsSuperseded: 2,
    behaviorCardsArchived: 4,
  });
  modelId = "empty";
  expect(await manager.dryRun()).toMatchObject({
    scannedBehaviors: 0,
    scannedFacts: 0,
    unindexedBehaviors: 4,
    unindexedFacts: 4,
    clustersFound: 0,
    factsSuperseded: 0,
  });
});

it("counts additional same-bucket Behavior pairs at lower preview thresholds", async () => {
  const { baseDir, store, rule } = setup();
  const pairs = [0.85, 0.76, 0.73, 0.71, 0.69];
  store.upsertEmbeddingsBatch(
    pairs.flatMap((cosine, i) => {
      const scope = `project-${i}`;
      return [rule(`a-${i}`, false, scope), rule(`b-${i}`, false, scope)].map((card, j) => ({
        memoryId: card.id,
        modelId: "active",
        dimensions: 2,
        vector: new Float32Array(j ? [cosine, Math.sqrt(1 - cosine ** 2)] : [1, 0]),
        contentHash: cardContentHash(card),
      }));
    }),
  );
  const manager = new SleepManager(store, { baseDir, getActiveModelId: () => "active" });
  onTestFinished(() => manager.close());
  expect(await manager.dryRun()).toMatchObject({
    clustersFound: 1,
    nearMiss: [
      { threshold: 0.75, pairs: 1 },
      { threshold: 0.72, pairs: 2 },
      { threshold: 0.7, pairs: 3 },
    ],
  });
  expect((await manager.dryRun({ cosineThreshold: 0.54 })).nearMiss).toEqual([
    { threshold: 0.51, pairs: 0 },
    { threshold: 0.5, pairs: 0 },
    { threshold: 0.5, pairs: 0 },
  ]);
  expect((await manager.dryRun({ cosineThreshold: 0.57 })).nearMiss?.[0].threshold).toBe(0.54);
  expect((await manager.dryRun({ tracks: "fact" })).nearMiss).toBeUndefined();
});

it("does not offer to apply a zero-change local preview", async () => {
  const { manager, rule } = setup();
  rule("a");
  const preview = await manager.dryRun();
  expect(preview.planId).toBeUndefined();
  expect(() => manager.startRun({ planId: preview.jobId })).toThrow(/expired/);
});

it("does not offer to apply a completed review that keeps all originals", async () => {
  const { manager, rule, store } = setup({
    synthesize: () => ({ keep: ["1", "2"], redundancies: [], syntheses: [] }),
  });
  rule("a");
  rule("b");
  const job = manager.startRun({ reviewOnly: true });
  await manager.waitForActiveRun();
  const draft = manager.getStatus().history.find(({ jobId }) => jobId === job.id)!;
  expect(draft).toMatchObject({
    status: "completed",
    clustersFound: 1,
    factsSuperseded: 0,
    behaviorCardsCreated: 0,
    behaviorCardsArchived: 0,
    conflictsQueued: 0,
    behaviorDiagnostics: [{ reason: "uncertain" }],
  });
  expect(draft.planId).toBeUndefined();
  expect(() => manager.startRun({ planId: job.id })).toThrow(/expired/);
  expect(store.listAllCards({ status: "active" })).toHaveLength(2);
});

it("requires consent for both tracks and reverses individual resolutions and the entire job", async () => {
  const { store, manager, fact, rule, lineage } = setup();
  fact("old", "GPU: A100", "2025-01-01", true);
  fact("new", "GPU: H100", "2026-01-01");
  fact("editor", "Editor: Vim", "2025-04-01", true);
  fact("replacement", "Editor: Code", "2026-04-01");
  rule("a", true);
  rule("b", true);
  rule("c");
  lineage("b", "receipt");
  const original = store.listAllCards();
  const job = manager.startRun();
  await manager.waitForActiveRun();
  expect(store.listAllCards()).toEqual(original);
  const { pendingConflicts } = manager.getStatus();
  expect(pendingConflicts).toHaveLength(3);
  const gpu = pendingConflicts.find((p) => p.protectedCardId === "old")!;
  expect(gpu).toMatchObject({
    protectedCardContent: "GPU: A100",
    proposedContent: "GPU: H100",
    status: "pending",
  });
  expect(gpu.reason).toContain("2025-01-01");
  expect(gpu.reason).toContain("2026-01-01");
  const behavior = pendingConflicts.find((p) => p.track === "behavior")!;
  expect(behavior.relatedCardIds).toEqual(["a", "b", "c"]);
  expect(behavior.proposedContent).toContain("Boundary:");
  expect(
    manager.resolveConflict(
      pendingConflicts.find((p) => p.protectedCardId === "editor")!.id,
      "reject",
    ).status,
  ).toBe("rejected");
  expect(manager.resolveConflict(gpu.id, "keep_both").status).toBe("kept_both");
  expect(store.listAllCards()).toEqual(original);
  expect(manager.undoConflictResolution(gpu.id).status).toBe("pending");
  manager.resolveConflict(gpu.id, "accept");
  expect(store.getCard("old")?.supersededBy).toBe("new");
  manager.undoConflictResolution(gpu.id);
  const target = behavior.proposedCardId!;
  manager.resolveConflict(behavior.id, "keep_both");
  expect(store.getCard(target)?.status).toBe("active");
  expect(store.getCard("a")?.status).toBe("active");
  manager.undoConflictResolution(behavior.id);
  expect(store.listAllCards()).toEqual(original);
  manager.resolveConflict(behavior.id, "accept");
  expect(store.getCardDetail(target)?.lineage.map((e) => e.sourceId)).toEqual([
    "a",
    "b",
    "c",
    "receipt",
  ]);
  for (const id of behavior.relatedCardIds)
    expect(store.getCard(id)).toMatchObject({ status: "archived", supersededBy: target });
  manager.undoConflictResolution(behavior.id);
  expect(store.listAllCards()).toEqual(original);
  manager.resolveConflict(gpu.id, "accept");
  manager.resolveConflict(behavior.id, "accept");
  expect(manager.getStatus().resolvedConflicts).toHaveLength(3);
  manager.undoRun(job.id);
  expect(store.listAllCards()).toEqual(original);
  expect(manager.getStatus().resolvedConflicts).toEqual([]);
});

it("previews without writes, bounds equal edges by ID, leaves singletons untouched and cancels before commit", async () => {
  const { store, manager, rule } = setup();
  for (const id of ["z", "b", "a", "x", "c"]) rule(id);
  rule("different", false, "project");
  const before = store.listAllCards();
  const changes = () => store.db.prepare("SELECT total_changes() AS n").get();
  const baseline = changes();
  const preview = await manager.dryRun({ maxClusterSize: 2 });
  expect(preview.behaviorMerges.map((m) => m.sourceCardIds)).toEqual([
    ["a", "b"],
    ["c", "x"],
  ]);
  expect(changes()).toEqual(baseline);
  expect(store.listJobs()).toEqual([]);
  expect(store.listAllCards()).toEqual(before);
  const job = manager.startRun();
  expect(manager.cancelRun(job.id)?.status).toBe("cancelled");
  await manager.waitForActiveRun();
  expect(store.getJob(job.id)?.status).toBe("cancelled");
  expect(store.listAllCards()).toEqual(before);
  expect(store.getStats().lineageEdges).toBe(0);
  expect(() => manager.undoRun(job.id)).toThrow();
});

it("rolls back the entire commit if a source becomes protected during synthesis", async () => {
  const { store, manager, fact, rule } = setup({
    synthesize(cards) {
      store.patchCard("b", { protected: true });
      return new OfflineSleepSynthesizer().synthesize(cards);
    },
  });
  fact("old", "GPU: A", "2025-01-01");
  fact("new", "GPU: B", "2026-01-01");
  rule("a");
  rule("b");
  const job = manager.startRun();
  await manager.waitForActiveRun();
  expect(store.getJob(job.id)?.status).toBe("failed");
  expect(store.getCard("old")?.status).toBe("active");
  expect(store.getStats()).toMatchObject({ activeCards: 4, lineageEdges: 0, protectedCards: 1 });
});

it("previews locally, reviews paid drafts once, and never applies malformed, rejected or failed remote synthesis", async () => {
  const { baseDir, manager, rule, lineage, events, store } = setup();
  const cards = ["a", "b"].map((id) =>
    store.createCard({
      id,
      track: "behavior",
      category: "lesson_antipattern",
      durability: "permanent",
      content: "Never deploy without approval. Review logs before deployment.",
      scopeCondition: "Production",
      asOf: "2026-01-01",
      sourceTz: "Asia/Tokyo",
      protected: false,
    }),
  );
  lineage("a", "private-receipt");
  const requests: { url?: string; method?: string; key?: string; body: string }[] = [];
  const draft = {
    title: "Remote review",
    content:
      "Trigger: Production\nBad B: Never deploy without approval.\nGood A: Review logs before deployment.\nWhy: Prevent outages\nBoundary: Production",
    scopeCondition: "Production",
  };
  const decide = (content = draft.content) => ({
    keep: [],
    redundancies: [],
    syntheses: [{ sources: ["1", "2"], title: draft.title, content }],
  });
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ url: req.url, method: req.method, key: req.headers.authorization, body });
      if (requests.length === 1) {
        res.writeHead(429, { "retry-after": "0" });
        res.end();
        return;
      }
      if (requests.length === 5 || requests.length === 9) res.statusCode = 401;
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  requests.length === 3 || requests.length === 7
                    ? "bad private JSON"
                    : requests.length === 4
                      ? JSON.stringify(
                          decide(
                            "Trigger: Always\nBad B: Bad\nGood A: Unrelated rule\nWhy: Reason\nBoundary: Production",
                          ),
                        )
                      : "```json\n" + JSON.stringify(decide()) + "\n```",
              },
            },
          ],
        }),
      );
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  saveMemorySettings(baseDir, {
    sleep: {
      synthesizer: {
        mode: "openai-compatible",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "test",
        apiKey: "loopback",
      },
    },
  });
  const preview = await manager.dryRun();
  expect(requests).toHaveLength(0);
  expect(preview.planId).toBeUndefined();
  expect(preview.candidates?.[0].sources.map((c) => c.content)).toEqual(
    cards.map((c) => c.content),
  );
  expect(() =>
    manager.startRun({ expectedTarget: { ...preview.target!, model: "other" } }),
  ).toThrow(/target changed/);
  expect(() => manager.startRun({ dryRun: true } as never)).toThrow();
  const review = manager.startRun({ reviewOnly: true, expectedTarget: preview.target });
  await manager.waitForActiveRun();
  const summary = manager.getStatus().history.find((s) => s.jobId === review.id)!;
  expect(summary).toMatchObject({
    dryRun: true,
    planId: review.id,
    status: "completed",
    target: preview.target,
    candidates: preview.candidates,
  });
  expect(events).toContainEqual({
    kind: "job_progress",
    job: expect.objectContaining({
      total: 1,
      processed: 1,
      detail: expect.objectContaining({ stage: "synthesizing" }) as unknown,
    }) as unknown,
  });
  expect(store.listAllCards()).toHaveLength(2);
  const merge = summary.behaviorMerges[0];
  expect(merge).toMatchObject(draft);
  expect(requests[0]).toMatchObject({
    url: "/v1/chat/completions",
    method: "POST",
    key: "Bearer loopback",
  });
  expect(requests[0].body).not.toContain("private-receipt");
  const request = JSON.parse(requests[0].body) as { messages: { content: string }[] };
  expect(JSON.parse(request.messages[1].content)).toMatchObject([
    {
      alias: "1",
      category: "lesson_antipattern",
      durability: "permanent",
      asOf: "2026-01-01",
      sourceTz: "Asia/Tokyo",
    },
    {
      alias: "2",
      category: "lesson_antipattern",
      durability: "permanent",
      asOf: "2026-01-01",
      sourceTz: "Asia/Tokyo",
    },
  ]);
  expect(requests[0].body).not.toContain("temperature");
  const { settings, ...status } = manager.getStatus();
  expect(settings.synthesizer.apiKey).toBe("loopback");
  expect(JSON.stringify(status)).not.toContain("loopback");
  expect(validateBehaviorSynthesis({ ...merge, lineageSources: ["a"] }, cards)).toBe(false);
  expect(
    validateBehaviorSynthesis(
      { ...merge, content: draft.content.replace("Prevent outages", "") },
      cards,
    ),
  ).toBe(false);
  for (let i = 0; i < 2; i++) {
    const job = manager.startRun();
    await manager.waitForActiveRun();
    expect(store.getJob(job.id)).toMatchObject({ status: "completed", total: 1, processed: 1 });
    expect(
      manager.getStatus().history.find((s) => s.jobId === job.id)?.behaviorDiagnostics,
    ).toEqual([{ sourceCardIds: ["a", "b"], reason: "invalid_draft" }]);
    expect(store.listAllCards({ status: "active" })).toHaveLength(2);
  }
  const fatal = manager.startRun();
  await manager.waitForActiveRun();
  expect(store.getJob(fatal.id)).toMatchObject({
    status: "failed",
    failed: 1,
    total: 1,
    processed: 0,
  });
  expect(store.getJob(fatal.id)?.error).toMatch(/401/);
  expect(requests).toHaveLength(5);
  expect(JSON.stringify(events)).not.toContain("private");
  manager.startRun({ planId: summary.planId });
  await manager.waitForActiveRun();
  expect(requests).toHaveLength(5);
  expect(store.getCard(merge.synthesizedId)).toMatchObject(draft);
  expect(() => manager.startRun({ planId: summary.planId })).toThrow(/expired/);

  // An invalid second draft leaves the earlier draft reviewable without writing cards.
  for (const scope of ["one", "two"]) {
    rule(`${scope}-1`, false, scope);
    rule(`${scope}-2`, false, scope);
  }
  const partial = manager.startRun({ reviewOnly: true });
  await manager.waitForActiveRun();
  const history = manager.getStatus().history.find((s) => s.jobId === partial.id);
  expect(history).toMatchObject({
    status: "completed",
    scannedBehaviors: 5,
    clustersFound: 2,
    planId: partial.id,
    behaviorCardsArchived: 2,
    behaviorCardsCreated: 1,
    behaviorDiagnostics: [{ sourceCardIds: ["two-1", "two-2"], reason: "invalid_draft" }],
  });
  expect(store.listAllCards({ status: "active" })).toHaveLength(5);
  const stopped = manager.startRun();
  await manager.waitForActiveRun();
  expect(store.getJob(stopped.id)).toMatchObject({ status: "failed", total: 2, processed: 1 });
  expect(manager.getStatus().history.find((s) => s.jobId === stopped.id)?.planId).toBeUndefined();
  expect(store.listAllCards({ status: "active" })).toHaveLength(5);
});

it("applies only the exact current preview; uncommitted drafts are not pending conflicts", async () => {
  const { manager, rule, store } = setup();
  rule("a", true);
  rule("b");
  const preview = await manager.dryRun();
  store.patchCard("b", {
    content: "Never deploy without approval. Review logs before deployment!",
  });
  expect(() => manager.startRun({ planId: preview.planId })).toThrow(/changed/);
  manager.startRun({ reviewOnly: true });
  await manager.waitForActiveRun();
  expect(manager.getStatus().pendingConflicts).toEqual([]);
  const draft = manager.getStatus().history[0];
  expect(draft.conflictsQueued).toBe(1);
  manager.startRun({ planId: draft.planId });
  await manager.waitForActiveRun();
  expect(manager.getStatus().pendingConflicts[0].proposedCardId).toBe(
    draft.conflictProposals[0].proposedCardId,
  );
  await expect(manager.dryRun({}, { signal: AbortSignal.abort() })).rejects.toThrow();
});

it("rejects changes in clustering settings, embedding identity or effective budget even just before commit", async () => {
  const { baseDir, store, rule } = setup();
  let modelId = "one",
    budgetChars = 2400;
  store.upsertEmbeddingsBatch(
    [rule("a"), rule("b")].map((card) => ({
      memoryId: card.id,
      modelId,
      dimensions: 1,
      vector: new Float32Array([1]),
      contentHash: cardContentHash(card),
    })),
  );
  const manager = new SleepManager(store, {
    baseDir,
    getActiveModelId: () => modelId,
    getRetrieval: () => ({ ...DEFAULT_RETRIEVAL_SETTINGS, budgetChars }),
  });
  const { planId } = await manager.dryRun();
  const review = manager.startRun({ reviewOnly: true });
  await manager.waitForActiveRun();
  const offered = () => manager.getStatus().history.find((s) => s.jobId === review.id)?.planId;
  expect(offered()).toBe(review.id);
  modelId = "two";
  expect(offered()).toBeUndefined();
  expect(() => manager.startRun({ planId })).toThrow(/settings changed/);
  modelId = "one";
  budgetChars = 2200;
  expect(() => manager.startRun({ planId })).toThrow(/settings changed/);
  budgetChars = 2400;
  const apply = manager.startRun({ planId });
  saveMemorySettings(baseDir, { sleep: { maxClusterSize: 3 } });
  await manager.waitForActiveRun();
  expect(store.getJob(apply.id)?.status).toBe("failed");
  expect(store.listAllCards({ status: "active" })).toHaveLength(2);
  await manager.close();
});

it("consults pending and rejected source versions before synthesis and rechecks effective approval budgets", async () => {
  let calls = 0,
    budgetChars = 2400;
  const { manager, rule, store } = setup(
    {
      synthesize(cards) {
        calls++;
        return new OfflineSleepSynthesizer().synthesize(cards);
      },
    },
    () => ({ ...DEFAULT_RETRIEVAL_SETTINGS, budgetChars }),
  );
  rule("a", true);
  rule("b");
  const run = async () => {
    manager.startRun();
    await manager.waitForActiveRun();
  };
  await run();
  await run();
  const proposal = manager.getStatus().pendingConflicts[0];
  budgetChars = 90;
  expect(() => manager.resolveConflict(proposal.id, "accept")).toThrow(/budget/);
  manager.resolveConflict(proposal.id, "reject");
  await run();
  expect(calls).toBe(1);
  store.patchCard("a", { protected: false });
  expect(await manager.dryRun()).toMatchObject({ clustersFound: 1, behaviorCardsCreated: 0 });
  budgetChars = 2400;
  const preview = await manager.dryRun();
  manager.startRun({ planId: preview.planId });
  await manager.waitForActiveRun();
  expect(store.getCard(preview.behaviorMerges[0].synthesizedId)?.status).toBe("active");
  expect(calls).toBe(1);
});

it("does not retire pinned facts or coexisting server values, and honors category-slot migrations", async () => {
  const { manager, store, fact } = setup();
  fact("s1", "Server: staging", "2025-01-01");
  fact("s2", "Server: production", "2026-01-01");
  store.createCard({
    track: "fact",
    content: "Host OS: macOS",
    protected: false,
    asOf: "2025-01-01",
    alwaysOnCore: true,
  });
  fact("os", "Host OS: Linux", "2026-01-01");
  for (const [id, content, asOf] of [
    ["old", "Database: Alpha", "2025-01-01"],
    ["new", "Database: switched to Beta", "2026-01-01"],
  ])
    store.createCard({ id, track: "fact", category: "Database", content, asOf, protected: false });
  expect((await manager.dryRun({ cosineThreshold: 0 })).factDiffs).toMatchObject([
    { supersededId: "old", winnerId: "new" },
  ]);
});

it("checks other Core deliveries again when approving a protected draft", async () => {
  const { manager, store } = setup();
  for (const id of ["a", "b"])
    store.createCard({
      id,
      track: "behavior",
      content: "Always use short examples.",
      // The draft must fit both prompt formats before adding the third card.
      scopeCondition: "Reviews",
      alwaysOnCore: true,
      protected: true,
    });
  manager.startRun();
  await manager.waitForActiveRun();
  const proposal = manager.getStatus().pendingConflicts[0];
  expect(proposal).toBeDefined();
  store.createCard({ track: "fact", content: "Z".repeat(230), alwaysOnCore: true });
  expect(() => manager.resolveConflict(proposal.id, "accept")).toThrow(/budget/);
  expect(store.getCard("a")?.status).toBe("active");
});

it("can cancel a paid review during synthesis without writing or publishing proposals", async () => {
  const { manager, baseDir, rule, store } = setup();
  rule("a", true);
  rule("b");
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const server = createServer((req) => {
    req.resume();
    ready();
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const target = {
    mode: "openai-compatible" as const,
    baseUrl: `http://127.0.0.1:${port}`,
    model: "first",
  };
  saveMemorySettings(baseDir, { sleep: { synthesizer: target } });
  const job = manager.startRun({ reviewOnly: true, expectedTarget: target });
  saveMemorySettings(baseDir, { sleep: { synthesizer: { mode: "offline" } } });
  await started;
  expect(manager.getStatus().activeJob).toMatchObject({
    total: 1,
    processed: 0,
    detail: { target, stage: "synthesizing" },
  });
  manager.cancelRun(job.id);
  await manager.waitForActiveRun();
  expect(store.getJob(job.id)).toMatchObject({ status: "cancelled", detail: { target } });
  expect(manager.getStatus().pendingConflicts).toEqual([]);
  expect(store.listAllCards({ status: "active" })).toHaveLength(2);
});

it("flattens nested source IDs on a synthesized replacement", async () => {
  const { manager, store, rule, lineage } = setup();
  rule("a");
  rule("b");
  rule("ancestor", false, "another");
  lineage("a", "ancestor");
  lineage("ancestor", "receipt");
  manager.startRun();
  await manager.waitForActiveRun();
  const active = store.listAllCards({ status: "active" }).find((c) => c.origin === "synthesized")!;
  const edges = store.getCardDetail(active.id)!.lineage;
  expect(edges.map((e) => e.sourceId)).toEqual(["a", "ancestor", "b", "receipt"]);
  expect(edges.every((e) => e.relation === "derived_from")).toBe(true);
});

const fixture = "/Users/amagi/.yaat/projects/proj-1795450732131-n7li/fixtures/memory-bench/layer2";
it.skipIf(!existsSync(fixture))(
  "consolidates all 4,044 real L1 vectors locally without losing vertical craft or provenance",
  async () => {
    const { store, manager } = setup();
    const rows = readFileSync(join(fixture, "full_run/merged_l1_all.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            l1_id: string;
            content: string;
            scope_condition: string;
            category: string;
            as_of: string;
          },
      );
    expect(rows).toHaveLength(4044);
    const ids = rows.map((r) => r.l1_id);
    const raw = readFileSync(join(fixture, "alma_sleep/merged_l1_bge_m3.npy"));
    const offset = 10 + raw.readUInt16LE(8);
    expect(raw.toString("ascii", 10, offset)).toContain(
      "'descr': '<f4', 'fortran_order': False, 'shape': (4044, 1024)",
    );
    const vectors = new Float32Array(raw.buffer, raw.byteOffset + offset, ids.length * 1024);
    const slab: VectorSlab = {
      modelId: "bge-m3",
      dimensions: 1024,
      ids,
      vectors,
      indexById: new Map(ids.map((id, i) => [id, i])),
    };
    function vector(id: string) {
      const start = slab.indexById.get(id)! * 1024;
      return vectors.subarray(start, start + 1024);
    }
    for (const id of ids) {
      const v = vector(id);
      const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
      for (let i = 0; i < v.length; i++) v[i] /= norm;
    }
    function cosine(a: string, b: string) {
      const v = vector(b);
      return vector(a).reduce((sum, x, i) => sum + x * v[i], 0);
    }
    expect(cosine("L1-0258", "L1-2299")).toBeCloseTo(0.7875, 4);
    expect(cosine("L1-0258", "L1-0261")).toBeCloseTo(0.7844, 4);
    expect(
      Math.max(...ids.filter((id) => id !== "L1-0114").map((id) => cosine("L1-0114", id))),
    ).toBeLessThan(0.78);
    // Load the fixture in one transaction, without 4,044 individual fsyncs and FTS delete scans.
    store.db.exec("BEGIN IMMEDIATE");
    const insert = store.db
      .prepare(`INSERT INTO memories(id,track,content,scope_condition,category,as_of,created_at,updated_at,origin)
      VALUES(?,'behavior',?,?,?,?,1,1,'imported')`);
    for (const row of rows)
      insert.run(row.l1_id, row.content, row.scope_condition, row.category, row.as_of);
    store.db.exec(
      `INSERT INTO memories_fts(memory_id,search_text) SELECT id,content || char(10) || scope_condition FROM memories; COMMIT`,
    );
    const singleton = store.getCard("L1-0114");
    const original = store.getCard("L1-0111")!;
    const job = manager.startRun(
      { tracks: "behavior", cosineThreshold: 0.78, maxClusterSize: 20 },
      { externalVectors: slab },
    );
    await manager.waitForActiveRun();
    const run = manager.getStatus().history[0];
    expect(run.error).toBeNull();
    expect(run.scannedBehaviors).toBe(4044);
    expect(store.getCard("L1-0114")).toEqual(singleton);

    // Every automatic synthesized behavior card MUST fit within the default recall budget
    // (including the 59-char `[Relevant memory...]` header), never archiving usable rules behind oversized replacements.
    const relevantHeaderLen = "[Relevant memory. Current instructions take precedence.]\n".length;
    for (const merge of run.behaviorMerges) {
      const card = store.getCard(merge.synthesizedId);
      expect(card?.status).toBe("active");
      expect(renderCardForPrompt(card!).length + relevantHeaderLen).toBeLessThanOrEqual(
        DEFAULT_RETRIEVAL_SETTINGS.budgetChars,
      );
    }

    // L1-0006 recall gate: querying first 180 chars of L1-0006 must still find L1-0006
    // (either untouched or via its budget-fitting replacement) under default budgetChars=2400.
    const l10006 = rows.find((r) => r.l1_id === "L1-0006")!;
    const q0006 = l10006.content.slice(0, 180);
    const after0006 = await searchMemories(store, null, DEFAULT_RETRIEVAL_SETTINGS, {
      lastUserTurn: q0006,
      mode: "fts",
    });
    expect(
      after0006.hits.some(
        (h) =>
          h.card.id === "L1-0006" ||
          store.getCardDetail(h.card.id)?.lineage.some((edge) => edge.sourceId === "L1-0006"),
      ),
    ).toBe(true);
    function checkCluster(expected: string[]) {
      const merge = run.behaviorMerges.find((m) => m.sourceCardIds.includes(expected[0]))!;
      expect(merge.sourceCardIds).toEqual(expected);
      const active = store.getCardDetail(merge.synthesizedId)!;
      expect(active).toMatchObject({
        status: "active",
        origin: "synthesized",
        protected: false,
        content: merge.content,
      });
      expect(active.lineage.map((e) => e.sourceId)).toEqual(expected);
      const sources = expected.map((id) => store.getCard(id)!);
      expect(sources.every((c) => c.status === "archived" && c.supersededBy === active.id)).toBe(
        true,
      );
      expect(validateBehaviorSynthesis(merge, sources)).toBe(true);
      expect(merge.reviewGatePassed).toBe(true);
      return active;
    }
    const workflow = checkCluster(["L1-0258", "L1-0261", "L1-0268", "L1-2299", "L1-2359"]);
    for (const term of [
      "Trigger:",
      "Bad B:",
      "Good A:",
      "Why:",
      "Boundary:",
      "过度设计",
      "先跑起来",
      "只读 scout",
    ])
      expect(workflow.content).toContain(term);
    // This craft rule has one real neighbor above threshold, not zero.
    expect(cosine("L1-0111", "L1-0122")).toBeGreaterThan(0.78);
    const craft = checkCluster(["L1-0111", "L1-0122"]);
    expect(craft.content).toContain(original.content);
    expect(craft.content).toContain("短句");
    manager.undoRun(job.id);
    expect(store.getCard(original.id)).toEqual(original);
    expect(store.getCard(craft.id)).toBeNull();
  },
  120000,
);

it("discloses all protected cards in a multi-protected cluster and supports undoing reject", async () => {
  const { store, manager } = setup();
  const p1 = store.createCard({
    track: "behavior",
    title: "Protected rule A",
    content: "Always keep workflow minimal before adding extra layers.",
    protected: true,
  });
  const p2 = store.createCard({
    track: "behavior",
    title: "Protected rule B",
    content: "Always keep workflow minimal and iterate from logs.",
    protected: true,
  });
  const u1 = store.createCard({
    track: "behavior",
    title: "Unprotected rule C",
    content: "Keep workflow minimal and ship first.",
    protected: false,
  });
  const ids = [p1.id, p2.id, u1.id];
  const slab: VectorSlab = {
    modelId: "test",
    dimensions: 2,
    ids,
    vectors: new Float32Array([1, 0, 1, 0, 1, 0]),
    indexById: new Map(ids.map((id, idx) => [id, idx])),
  };
  manager.startRun({ tracks: "behavior" }, { externalVectors: slab });
  await manager.waitForActiveRun();

  const status = manager.getStatus();
  expect(status.pendingConflicts).toHaveLength(1);
  const proposal = status.pendingConflicts[0];
  expect(proposal.protectedCards?.map((c) => c.id).sort()).toEqual([p1.id, p2.id].sort());
  expect(proposal.reason).toContain("2 protected cards");

  // Reject -> Undo -> returns cleanly to pending
  const rejected = manager.resolveConflict(proposal.id, "reject");
  expect(rejected.status).toBe("rejected");
  expect(rejected.canUndoResolution).toBe(true);

  const undone = manager.undoConflictResolution(proposal.id);
  expect(undone.status).toBe("pending");
  expect(undone.canUndoResolution).toBe(false);
  expect(store.getCard(p1.id)?.status).toBe("active");
  expect(store.getCard(p2.id)?.status).toBe("active");
});

it("preserves additive facts, distinct scope conditions, and numeric epoch ordering", async () => {
  const { store, manager } = setup();
  // Additive multi-valued slot with numeric versions + identical vectors: both must stay active
  const pkg1 = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Installed package",
    content: "Installed package: python3.11",
    asOf: "2026-06-01",
    protected: false,
  });
  const pkg2 = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Installed package",
    content: "Installed package: python3.12",
    asOf: "2026-07-01",
    protected: false,
  });

  // Cross-scope migration: distinct scopeCondition must NOT supersede
  const workEd = store.createCard({
    track: "fact",
    category: "user_profile",
    title: "Editor",
    content: "Editor: Vim",
    scopeCondition: "project work",
    asOf: "2026-06-01",
    protected: false,
  });
  const personalEd = store.createCard({
    track: "fact",
    category: "user_profile",
    title: "Editor",
    content: "Editor: moved from Vim to Emacs",
    scopeCondition: "personal work",
    asOf: "2026-08-01",
    protected: false,
  });

  // Numeric epoch ms timestamps imported newer-first must still supersede older, not newer
  const newerHost = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Primary host",
    content: "Primary host: guan-linux",
    sourceSentAt: String(Date.parse("2026-12-20T00:00:00.000Z")),
    protected: false,
  });
  const olderHost = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Primary host",
    content: "Primary host: old-box",
    sourceSentAt: String(Date.parse("2026-03-01T00:00:00.000Z")),
    protected: false,
  });

  const factIds = [pkg1.id, pkg2.id];
  const sameVecSlab: VectorSlab = {
    modelId: "test",
    dimensions: 2,
    ids: factIds,
    vectors: new Float32Array([1, 0, 1, 0]),
    indexById: new Map(factIds.map((id, idx) => [id, idx])),
  };
  manager.startRun({ tracks: "fact" }, { externalVectors: sameVecSlab });
  await manager.waitForActiveRun();

  expect(store.getCard(pkg1.id)?.status).toBe("active");
  expect(store.getCard(pkg2.id)?.status).toBe("active");
  expect(store.getCard(workEd.id)?.status).toBe("active");
  expect(store.getCard(personalEd.id)?.status).toBe("active");
  expect(store.getCard(newerHost.id)?.status).toBe("active");
  expect(store.getCard(olderHost.id)?.status).toBe("superseded");
  expect(store.getCard(olderHost.id)?.supersededBy).toBe(newerHost.id);
});

it("isolates always-on Core rules from non-Core merges and enforces the 500-char Core prompt budget", async () => {
  const baseDir = testDirectory("memory-sleep-core-");
  saveMemorySettings(baseDir, { embedderMode: "fts-only" });
  const sessionState: { memoryBlockedIds?: string[] } = { memoryBlockedIds: [] };
  const service = new MemoryService(baseDir, {
    sessionState: () => sessionState,
  });
  onTestFinished(async () => {
    await service.close();
  });

  const coreRule = service.store.createCard({
    track: "behavior",
    title: "Concise delivery",
    content:
      "Keep replies concise, direct, and grounded in verified file paths and concrete test evidence. Avoid fluff, redundant preambles, or unrequested status menus when delivering completed engineering work.",
    scopeCondition: "All engineering replies",
    alwaysOnCore: true,
    protected: false,
  });
  const nearDupNonCore = service.store.createCard({
    track: "behavior",
    title: "Concise delivery variant",
    content:
      "Keep replies concise, direct, and grounded in verified file paths and concrete test evidence. Additionally expand on every historical trade-off and architectural rationale with full examples and step-by-step migration checklists whenever reviewing multi-file diffs or discussing alternative designs in detail.",
    scopeCondition: "Design reviews",
    alwaysOnCore: false,
    protected: false,
  });
  const ids = [coreRule.id, nearDupNonCore.id];
  const slab: VectorSlab = {
    modelId: "test",
    dimensions: 2,
    ids,
    vectors: new Float32Array([1, 0, 1, 0]),
    indexById: new Map(ids.map((id, i) => [id, i])),
  };

  const tools = service.recall.tools("ws-1", "agent-1", undefined, () => true);
  const plan = () =>
    tools.memory!({ kind: "plan", compacted: false, availableTokens: 4000 }, "agent-1");
  const beforePlan = await plan();
  expect(beforePlan?.prefix).toContain(coreRule.content);

  service.sleep.startRun({ tracks: "behavior" }, { externalVectors: slab });
  await service.sleep.waitForActiveRun();

  // Core rule must NOT merge with non-Core near-duplicate and must remain in Pi Core prefix.
  expect(service.store.getCard(coreRule.id)?.status).toBe("active");
  expect(service.store.getCard(coreRule.id)?.alwaysOnCore).toBe(true);
  expect(service.store.getCard(nearDupNonCore.id)?.status).toBe("active");
  expect(service.store.getCard(nearDupNonCore.id)?.alwaysOnCore).toBe(false);

  const afterPlan = await plan();
  expect(afterPlan?.prefix).toContain(coreRule.content);

  // Two Core rules whose combined synthesis exceeds 500 chars must ALSO remain active & unmerged.
  const secondCoreRule = service.store.createCard({
    track: "behavior",
    title: "Verify before claim",
    content:
      "Never claim a fix, benchmark, or root cause is verified without running real code or inspecting primary recordings. Label hypotheses clearly and report exact unchecked gaps honestly.",
    scopeCondition: "All engineering replies",
    alwaysOnCore: true,
    protected: false,
  });
  const coreIds = [coreRule.id, secondCoreRule.id];
  const coreSlab: VectorSlab = {
    modelId: "test",
    dimensions: 2,
    ids: coreIds,
    vectors: new Float32Array([1, 0, 1, 0]),
    indexById: new Map(coreIds.map((id, i) => [id, i])),
  };
  service.sleep.startRun({ tracks: "behavior" }, { externalVectors: coreSlab });
  await service.sleep.waitForActiveRun();
  expect(service.store.getCard(coreRule.id)?.status).toBe("active");
  expect(service.store.getCard(secondCoreRule.id)?.status).toBe("active");
});

it("never lets a Core merge evict another active protected Core rule from the shared 500-char Core prefix", async () => {
  const baseDir = testDirectory("memory-sleep-core-evict-");
  saveMemorySettings(baseDir, { embedderMode: "fts-only" });
  const sessionState: { memoryBlockedIds?: string[] } = { memoryBlockedIds: [] };
  const service = new MemoryService(baseDir, {
    sessionState: () => sessionState,
  });
  onTestFinished(async () => {
    await service.close();
  });

  // 235-char protected Core rule (analogous to PRE-02) + two short unprotected near-duplicate Core behaviors
  const pre02 = service.store.createCard({
    id: "L2-PRE-02",
    track: "behavior",
    title: "Anti-overengineering core",
    content:
      "Never overengineer exploratory workflows before running a minimal working version. State concrete trade-offs directly, verify claims against real code or logs, and never fabricate sign-off or skip active failing contracts.",
    alwaysOnCore: true,
    protected: true,
  });
  const c1 = service.store.createCard({
    track: "behavior",
    title: "Concise reviews",
    content: "Always use short examples in reviews.",
    scopeCondition: "Code reviews",
    alwaysOnCore: true,
    protected: false,
  });
  const c2 = service.store.createCard({
    track: "behavior",
    title: "Concise reviews",
    content: "Always use short examples in reviews!",
    scopeCondition: "Code reviews",
    alwaysOnCore: true,
    protected: false,
  });

  const tools = service.recall.tools("ws-1", "agent-1", undefined, () => true);
  const plan = () =>
    tools.memory!({ kind: "plan", compacted: false, availableTokens: 10000 }, "agent-1");
  const beforePlan = await plan();
  expect(beforePlan?.prefix).toContain(pre02.content);
  expect(beforePlan?.prefix).toContain(c1.content);
  expect(beforePlan?.prefix).toContain(c2.content);

  // Even without external vectors (cosine ~0.975 offline bigram similarity), Sleep must NOT merge c1+c2
  // into a 343-char replacement that would push combined Core > 500 chars and silently evict PRE-02!
  service.sleep.startRun({ tracks: "behavior" });
  await service.sleep.waitForActiveRun();

  const afterPlan = await plan();
  expect(afterPlan?.prefix).toContain(pre02.content);
  expect(afterPlan?.prefix).toContain(c1.content);
  expect(service.store.getCard(pre02.id)?.status).toBe("active");
  expect(service.store.getCard(c1.id)?.status).toBe("active");
  expect(service.store.getCard(c2.id)?.status).toBe("active");
});

it("keeps a project Core rule deliverable on cold Codex and ACP after global Sleep", async () => {
  const state = {};
  const baseDir = testDirectory("sleep-framing-");
  saveMemorySettings(baseDir, { embedderMode: "fts-only" });
  const service = new MemoryService(baseDir, { sessionState: () => state });
  onTestFinished(() => service.close());
  // Pi can fit the combined draft. The two native version headers push it over 500.
  const policy = service.createCard({
    id: "project-rule",
    track: "behavior",
    projectScope: "project",
    protected: true,
    alwaysOnCore: true,
    content: "Check assumptions before acting. ".repeat(7),
  });
  for (const [index, punctuation] of ["。", "！"].entries())
    service.createCard({
      id: "rule" + index,
      track: "behavior",
      protected: false,
      alwaysOnCore: true,
      title: "稿件交付",
      scopeCondition: "审稿",
      asOf: "2026-12-01",
      content: "审稿前先核对原文引用，确认后再进入下一轮" + punctuation,
    });
  const { memory } = service.recall.tools("ws", "owner", "project", () => true);
  async function checkCore() {
    const plan = { kind: "plan" as const, compacted: false, availableTokens: 4096 };
    for (const request of [plan, { kind: "core" as const }, { ...plan, epoch: "acp:cold" }]) {
      const prompt = (await memory!(request, "owner"))!.prefix;
      expect.soft(prompt).toContain(policy.content);
      expect.soft(prompt).toContain("审稿前先核对原文引用");
    }
    expect
      .soft(service.recall.trace("ws", "owner", "project", true).coreUsage.overflowIds)
      .toEqual([]);
  }
  await checkCore();
  service.sleep.startRun({ tracks: "behavior" });
  await service.sleep.waitForActiveRun();
  await checkCore();
  expect(service.store.getCard("rule0")?.status).toBe("active");
  // The pair remains eligible when the unrelated policy no longer occupies Core.
  service.patchCard(policy.id, { alwaysOnCore: false });
  service.sleep.startRun({ tracks: "behavior" });
  await service.sleep.waitForActiveRun();
  expect(service.store.getCard("rule0")?.status).toBe("archived");
  expect(service.recall.trace("ws", "owner", "project", true).coreUsage.overflowIds).toEqual([]);
});

it("resolves Markdown as_of/date in asOfRange (and unambiguous ranges) without reversing dates", async () => {
  const { store, manager } = setup();
  // Import March FIRST, January SECOND via Markdown (importer stores single date in asOfRange)
  commitImport(store, {
    content:
      "## Host OS\ntrack: fact\ncategory: environment_infra\nas_of: 2026-03-01\nHost OS: Linux",
    options: { format: "markdown" },
  });
  commitImport(store, {
    content:
      "## Host OS\ntrack: fact\ncategory: environment_infra\ndate: 2026-01-01\nHost OS: macOS",
    options: { format: "markdown" },
  });

  const all = store.listAllCards({ status: "active", track: "fact" });
  const march = all.find((c) => c.content.includes("Linux"))!;
  const jan = all.find((c) => c.content.includes("macOS"))!;
  expect(march.asOf).toBeNull();
  expect(march.asOfRange).toBe("2026-03-01");
  expect(jan.asOfRange).toBe("2026-01-01");

  // Preview must supersede January with March (never reversed!)
  const preview = await manager.dryRun({ tracks: "fact" });
  expect(preview.factsSuperseded).toBe(1);
  expect(preview.factDiffs[0]).toMatchObject({
    supersededId: jan.id,
    winnerId: march.id,
    supersededAsOf: "2026-01-01",
    winnerAsOf: "2026-03-01",
  });

  // Commit + verify
  const job = manager.startRun({ tracks: "fact" });
  await manager.waitForActiveRun();
  expect(store.getCard(march.id)?.status).toBe("active");
  expect(store.getCard(jan.id)?.status).toBe("superseded");
  expect(store.getCard(jan.id)?.supersededBy).toBe(march.id);

  // Undo restores January cleanly
  manager.undoRun(job.id);
  expect(store.getCard(jan.id)?.status).toBe("active");
  expect(store.getCard(jan.id)?.supersededBy).toBeNull();

  // Ambiguously overlapping range (2026-01-01 ~ 2026-06-01 vs 2026-03-01) must NOT blindly supersede
  const span = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Primary browser",
    content: "Primary browser: Firefox",
    asOfRange: "2026-01-01 ~ 2026-06-01",
    protected: false,
  });
  const mid = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Primary browser",
    content: "Primary browser: Chrome",
    asOfRange: "2026-03-01",
    protected: false,
  });
  // Partially overlapping explicit ranges (2026-01-01 ~ 2026-04-01 vs 2026-03-01 ~ 2026-06-01) must NOT supersede
  const r1 = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Primary terminal",
    content: "Primary terminal: iTerm2",
    asOfRange: "2026-01-01 ~ 2026-04-01",
    protected: false,
  });
  const r2 = store.createCard({
    track: "fact",
    category: "environment_infra",
    title: "Primary terminal",
    content: "Primary terminal: Ghostty",
    asOfRange: "2026-03-01 ~ 2026-06-01",
    protected: false,
  });
  const overlapDry = await manager.dryRun({ tracks: "fact" });
  expect(
    overlapDry.factDiffs.some(
      (d) =>
        d.supersededId === span.id ||
        d.supersededId === mid.id ||
        d.supersededId === r1.id ||
        d.supersededId === r2.id,
    ),
  ).toBe(false);
});

it("applies two subset syntheses and strict redundancy from a single review, and undoes every change", async () => {
  const makeDraft = (sources: string[], subject: string, rules: string, scope: string) => ({
    sources,
    title: subject,
    content: `Trigger: ${subject}\nBad B: Skip checks.\nGood A: ${rules}\nWhy: Catch issues early.\nBoundary: ${scope}`,
  });
  let calls = 0;
  const { store, manager, lineage } = setup({
    synthesize() {
      calls++;
      return {
        keep: ["5", "7"],
        redundancies: [{ source: "6", target: "5" }],
        syntheses: [
          makeDraft(["1", "2"], "Deployment", "Check approval. Review logs.", "Production"),
          makeDraft(["3", "4"], "Review", "Read the patch. Check tests.", "Code review"),
        ],
      };
    },
  });
  for (const [id, content, scopeCondition] of [
    ["a", "Check approval.", "Production"],
    ["b", "Review logs.", "Production"],
    ["c", "Read the patch.", "Code review"],
    ["d", "Check tests.", "Code review"],
    ["e", "Use short examples.", "Documentation"],
    ["f", "Use short examples.", "Documentation"],
    ["g", "Don't give estimates without evidence.", "Planning"],
  ])
    store.createCard({ id, track: "behavior", content, scopeCondition, protected: id === "f" });
  lineage("f", "receipt-f");
  const before = store.listAllCards();
  const review = manager.startRun({ cosineThreshold: 0, reviewOnly: true });
  await manager.waitForActiveRun();
  const reviewed = manager.getStatus().history.find(({ jobId }) => jobId === review.id)!;
  expect(reviewed.behaviorMerges.map((m) => m.sourceCardIds)).toEqual([
    ["a", "b"],
    ["c", "d"],
  ]);
  expect(reviewed.conflictProposals).toMatchObject([
    { kind: "behavior_redundancy", proposedCardId: "e", protectedCardId: "f" },
  ]);
  expect(store.listAllCards()).toEqual(before);
  const applied = manager.startRun({ planId: reviewed.planId });
  await manager.waitForActiveRun();
  expect(calls).toBe(1);
  expect(store.getCard("g")).toEqual(before.find((c) => c.id === "g"));
  expect(store.getCard("f")?.status).toBe("active");
  for (const merge of reviewed.behaviorMerges) {
    expect(store.getCard(merge.synthesizedId)).toMatchObject({
      status: "active",
      scopeCondition: merge.scopeCondition,
    });
    expect(store.getCardDetail(merge.synthesizedId)?.lineage.map((e) => e.sourceId)).toEqual(
      merge.sourceCardIds,
    );
  }
  const proposal = manager.getStatus().pendingConflicts[0];
  manager.resolveConflict(proposal.id, "accept");
  expect(store.getCard("f")).toMatchObject({ status: "archived", supersededBy: "e" });
  expect(store.getCardDetail("e")?.lineage.map((e) => e.sourceId)).toEqual(["f", "receipt-f"]);
  manager.undoConflictResolution(proposal.id);
  expect(store.getCardDetail("e")?.lineage).toEqual([]);
  manager.resolveConflict(proposal.id, "accept");
  manager.undoRun(applied.id);
  expect(store.listAllCards()).toEqual(before);
});

it("keeps the whole cluster on unsure, incomplete, overlapping, or unsafe alias dispositions", async () => {
  const { store, manager } = setup({
    synthesize(sources) {
      const { projectScope } = sources[0].card;
      const decisions = {
        keep: { keep: ["1", "2", "3"], redundancies: [], syntheses: [] },
        incomplete: { keep: ["1"], redundancies: [{ source: "2", target: "1" }], syntheses: [] },
        dangling: {
          keep: ["1"],
          redundancies: [
            { source: "2", target: "3" },
            { source: "3", target: "1" },
          ],
          syntheses: [],
        },
        overlapping: {
          keep: ["1", "3"],
          redundancies: [
            { source: "2", target: "1" },
            { source: "2", target: "3" },
          ],
          syntheses: [],
        },
        boundary: {
          keep: ["1"],
          redundancies: [
            { source: "2", target: "1" },
            { source: "3", target: "1" },
          ],
          syntheses: [],
        },
        valid: { keep: ["1", "3"], redundancies: [{ source: "2", target: "1" }], syntheses: [] },
      };
      return decisions[projectScope as keyof typeof decisions];
    },
  });
  for (const scope of ["keep", "incomplete", "dangling", "overlapping", "boundary", "valid"]) {
    for (const [n, condition] of ["production", "production", "sandbox"].entries()) {
      store.createCard({
        id: `${scope}-${n}`,
        track: "behavior",
        content: "Never skip verification.",
        scopeCondition: condition,
        projectScope: scope,
        protected: false,
      });
    }
  }
  const before = store.listAllCards();
  const job = manager.startRun({ cosineThreshold: 0 });
  await manager.waitForActiveRun();
  const summary = manager.getStatus().history.find(({ jobId }) => jobId === job.id)!;
  expect(
    summary.behaviorDiagnostics
      ?.map(({ sourceCardIds: [first], reason }) => [first, reason])
      .sort(),
  ).toEqual([
    ["boundary-0", "invalid_draft"],
    ["dangling-0", "invalid_draft"],
    ["incomplete-0", "invalid_draft"],
    ["keep-0", "uncertain"],
    ["overlapping-0", "invalid_draft"],
  ]);
  expect(summary.behaviorRedundancies).toEqual([
    { archivedId: "valid-1", survivingId: "valid-0", archivedTitle: "", survivingTitle: "" },
  ]);
  expect(store.listAllCards({ status: "archived" }).map((c) => c.id)).toEqual(["valid-1"]);
  manager.undoRun(job.id);
  expect(store.listAllCards()).toEqual(before);
});

it("does not use import order or unconfirmed plans to replace Facts, but joins equivalent topic scopes", async () => {
  const { store, manager } = setup();
  for (const [id, content, scopeCondition, asOf] of [
    ["prior", "Host OS: macOS", "About operating system on the host", "2025-01-01"],
    ["current", "Host OS: switched from macOS to Linux", "Host OS", "2026-01-01"],
    ["plan", "Host OS: plans to switch from Linux to Windows", "Host OS", "2026-03-01"],
    ["undated", "Host OS: switched from Linux to FreeBSD", "Host OS", null],
    ["staging", "Host OS: macOS", "Staging only", "2025-01-01"],
    ["scope-prefix", "Host OS: (staging) switched from Linux to FreeBSD", "Host OS", "2026-03-01"],
    ["editor", "Primary editor: Emacs", "", "2025-01-01"],
    ["editor-addition", "Primary editor: also switched to Vim", "", "2026-01-01"],
    ["same-day", "Host OS: Fedora", "Host OS", "2026-01-01"],
    ["unfinished", "Host OS: migrating from Linux to FreeBSD", "Host OS", "2026-04-01"],
    ["primary-work", "Primary editor: Vim for work", "", "2025-01-01"],
    ["primary-home", "Primary editor: Emacs for home", "", "2026-01-01"],
    ["day-browser", "Primary browser: Firefox", "", "2026-01-01"],
    ["tick-browser", "Primary browser: Chrome", "", "2026-01-01T18:00:00Z"],
  ])
    store.createCard({
      id: id!,
      track: "fact",
      content: content!,
      scopeCondition: scopeCondition!,
      asOf,
      protected: false,
    });
  expect((await manager.dryRun({ tracks: "fact" })).factDiffs).toMatchObject([
    { supersededId: "prior", winnerId: "current", winnerAsOf: "2026-01-01" },
  ]);
});

it("uses related subjects to discover explicit transfers across topic labels, never to replace a multi-fact observation", async () => {
  const { store, manager } = setup();
  for (const [id, content, scopeCondition, asOf] of [
    ["prior", "Notes app: Notion", "Notes app", "2025-02-01"],
    ["current", "Knowledge base: moved from Notion to Alaya", "Knowledge base", "2026-02-01"],
    ["separate", "Notes app: Notion", "For company projects", "2025-02-01"],
    ["hardware", "Primary laptop: Linux. Backups run nightly.", "", "2025-02-01"],
    ["other", "Primary laptop: macOS", "", "2026-02-01"],
  ])
    store.createCard({
      id,
      title: "Note storage",
      track: "fact",
      content,
      scopeCondition,
      asOf,
      protected: false,
    });
  const ids = ["prior", "current", "separate", "hardware", "other"];
  const slab: VectorSlab = {
    modelId: "test",
    dimensions: 1,
    ids,
    vectors: new Float32Array(ids.length).fill(1),
    indexById: new Map(ids.map((id, i) => [id, i])),
  };
  expect(
    (await manager.dryRun({ tracks: "fact" }, { externalVectors: slab })).factDiffs,
  ).toMatchObject([{ supersededId: "prior", winnerId: "current" }]);
});

it("passes dated Behavior metadata and does not merge between durability or temporary observation windows", async () => {
  const seen: string[][] = [];
  const { store, manager } = setup({
    synthesize(sources) {
      seen.push(
        sources.map(({ card }) => `${card.id}:${card.category}:${card.durability}:${card.asOf}`),
      );
      return new OfflineSleepSynthesizer().synthesize(sources);
    },
  });
  for (const [id, durability, asOf] of [
    ["a", "permanent", null],
    ["b", "permanent", null],
    ["c", "temporary", "2026-01-01"],
    ["d", "temporary", "2026-01-01"],
    ["e", "temporary", "2026-02-01"],
    ["f", "temporary", null],
    ["g", "temporary", null],
  ])
    store.createCard({
      id: id!,
      track: "behavior",
      content: "Record the rollout evidence.",
      category: "lesson_antipattern",
      durability: durability!,
      asOf,
      protected: false,
    });
  const job = manager.startRun({ cosineThreshold: 0 });
  await manager.waitForActiveRun();
  expect(seen).toEqual([
    ["a:lesson_antipattern:permanent:null", "b:lesson_antipattern:permanent:null"],
    ["c:lesson_antipattern:temporary:2026-01-01", "d:lesson_antipattern:temporary:2026-01-01"],
  ]);
  expect(
    manager.getStatus().history.find(({ jobId }) => jobId === job.id)?.behaviorMerges,
  ).toMatchObject([
    { sourceCardIds: ["a", "b"], durability: "permanent", asOfRange: null },
    { sourceCardIds: ["c", "d"], durability: "temporary", asOfRange: "2026-01-01" },
  ]);
  expect(store.listAllCards({ status: "active" }).map((c) => c.id)).toEqual(
    expect.arrayContaining(["e", "f", "g"]),
  );
});
