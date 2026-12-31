import { createServer } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { MemoryService } from "../../src/memory/service";
import { cardContentHash } from "../../src/memory/render";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

function setup() {
  const state = {};
  const service = new MemoryService(testDirectory("memory-recall-"), { sessionState: () => state });
  onTestFinished(() => service.close());
  return service;
}

const plan = {
  kind: "plan" as const,
  lastUserTurn: "[Attached files]\nprivate-path\n[Quoted from A]: private quote",
  recentTurns: ["[From the project lead] private work"],
  compacted: false,
  availableTokens: 4096,
};

it("projects scoped Core usage with the same framing, omissions and overflow as live recall", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only" });
  const core = (id: string, content: string, projectScope?: string) =>
    service.createCard({
      id,
      content,
      projectScope,
      alwaysOnCore: true,
      track: "behavior",
    });
  core("global", "Global guidance");
  core("here", "Local guidance", "p");
  core("elsewhere", "Other guidance", "q");
  core("blocked", "Never show");
  core("receipts", 'source_ids: ["hidden"]');
  core("large", "X".repeat(451));
  service.recall.block("w", "a", "blocked");
  const trace = () => service.recall.trace("w", "a", "p");
  const tools = service.recall.tools(
    "w",
    "a",
    "p",
    () => true,
    () => undefined,
  );
  const { prefix } = (await tools.memory!(plan, "a"))!;
  expect(prefix).toContain("Global guidance");
  expect(prefix).toContain("Local guidance");
  expect(prefix).not.toMatch(/hidden|Other|Never|XXX/);
  const { core: cards, coreUsage } = trace();
  expect(
    cards
      .filter((card) => !coreUsage.overflowIds.includes(card.id))
      .map((card) => card.id)
      .sort(),
  ).toEqual(["global", "here"]);
  expect(coreUsage).toEqual({
    usedChars: prefix.length,
    budgetChars: 500,
    overflowIds: ["large"],
  });
  expect((await tools.memory!({ ...plan, availableTokens: 0 }, "a"))?.prefix).toBe("");
  expect(trace().coreUsage.usedChars).toBe(prefix.length);
  await service.updateSettings({ retrieval: { layout: "off" } });
  expect(trace().coreUsage).toMatchObject({ usedChars: 0, overflowIds: [] });
});

it("uses the completed vector view when the other times out, and re-ranks without resending unchanged prose", async () => {
  const service = setup();
  const queries: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { input } = JSON.parse(body) as { input: string[] };
      queries.push(...input);
      if (input[0] === "violet") return;
      res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => {
    server.closeAllConnections();
    return closeLoopback(server);
  });
  vi.stubEnv("YAAT_MEMORY_EMBED_API_KEY", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await service.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "test",
    },
  });
  const semantic = service.createCard({ track: "behavior", content: "Amethyst guidance" });
  service.createCard({ track: "behavior", content: "violet" });
  service.store.upsertEmbeddingsBatch([
    {
      memoryId: semantic.id,
      modelId: service.embedder.getActiveModelId()!,
      dimensions: 2,
      vector: Float32Array.of(1, 0),
      contentHash: cardContentHash(semantic),
    },
  ]);
  let query: { id: string; recentTurns: string[] } | undefined;
  const tools = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => query,
  );
  const recall = () => tools.memory!(plan, "a");
  expect((await recall())?.tail).toBe("");
  expect(queries).toEqual([]);
  query = { id: "first", recentTurns: ["color", "violet"] };
  const result = (await recall())!;
  expect(queries.sort()).toEqual(["color\nviolet", "violet"]);
  expect(result.tail).toContain(semantic.content);
  expect(result.tail).toContain("violet");
  await tools.memory!(
    {
      kind: "metrics",
      traceId: result.traceId,
      injected: true,
      stablePrefixBytes: null,
      requestBytes: null,
      cacheRead: null,
      uncachedInput: null,
    },
    "a",
  );
  expect(service.recall.trace("w", "a").turns[0].vectorFallback).toBe("timeout");
  service.recall.block("w", "a", semantic.id);
  expect((await recall())?.tail).not.toContain(semantic.content);
  expect(queries).toHaveLength(2);
  query = { id: "next", recentTurns: ["color"] };
  await recall();
  expect(queries).toHaveLength(3);
});

it("rechecks inherited blocks after vector I/O across Core, ranked results and explicit history", async () => {
  const service = setup();
  const server = createServer((req, res) => {
    req.resume();
    service.recall.block("w", "a", "source");
    res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  vi.stubEnv("YAAT_MEMORY_EMBED_API_KEY", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await service.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "test",
    },
  });
  const { db } = service.store;
  service.createCard({ id: "source", track: "behavior", content: "review source" });
  service.patchCard("source", { status: "archived" });
  const derivative = (id: string, source: string, alwaysOnCore: boolean) => {
    const card = service.createCard({
      id,
      track: "behavior",
      content: `review ${id}`,
      alwaysOnCore,
    });
    db.prepare("UPDATE memories SET origin='synthesized' WHERE id=?").run(id);
    db.prepare(
      "INSERT INTO memory_lineage(memory_id,source_id,relation,created_at) VALUES(?,?,'derived_from',?)",
    ).run(id, source, Date.now());
    return card;
  };
  derivative("pinned", "source", true);
  const next = derivative("ranked", "pinned", false);
  service.createCard({ id: "other", track: "behavior", content: "review unrelated" });
  service.store.upsertEmbeddingsBatch([
    {
      memoryId: next.id,
      modelId: service.embedder.getActiveModelId()!,
      dimensions: 2,
      vector: Float32Array.of(1, 0),
      contentHash: cardContentHash(next),
    },
  ]);
  const tools = service.recall.tools(
    "w",
    "a",
    undefined,
    () => true,
    () => ({ id: "one", recentTurns: ["review"] }),
  );
  const recall = () => tools.memory!(plan, "a");
  const result = (await recall())!;
  expect(result.prefix).toBe("");
  expect(result.tail).toContain("unrelated");
  expect(result.tail).not.toContain("ranked");
  expect(service.recall.trace("w", "a")).toMatchObject({ core: [], blockedIds: ["source"] });
  const search = tools.tools.find((t) => t.name === "memory_search")!;
  service.recall.block("w", "a", "source", false);
  const history = await search.handler({ query: "review", include_archive: true });
  expect(history).toContain("unrelated");
  expect(history).not.toMatch(/source|pinned|ranked/);
  service.recall.block("w", "a", "source", false);
  const restored = (await recall())!;
  expect(restored.prefix).toContain("pinned");
  expect(restored.tail).toContain("ranked");
});

it("marks superseded and archived observations obsolete only on explicit history searches", async () => {
  const svc = setup();
  await svc.updateSettings({ embedderMode: "fts-only" });
  for (const status of ["archived", "superseded"] as const) {
    const id = status === "archived" ? "a" : "b";
    svc.createCard({
      id,
      track: "fact",
      content: `Madrid server ${id}`,
      durability: "time_bound",
      sourceSentAt: "2025-01-25T10:00:00Z",
    });
    svc.patchCard(id, { status });
  }
  const search = svc.recall
    .tools("w", "a", undefined, () => true)
    .tools.find((t) => t.name === "memory_search")!;
  expect(await search.handler({ query: "Madrid" })).toBe("No matching memories.");
  const history = await search.handler({ query: "Madrid", include_archive: true });
  expect(history).toContain("[superseded #b v2] Obsolete");
  expect(history).toContain("[archived #a v2] Obsolete");
  expect(history).toContain("2025-01-25 · Temporary");
  expect(history).not.toContain("T10:00");
});

it("uses observation, then source, then creation date for fact recency, not protection edits", async () => {
  const service = setup();
  await service.updateSettings({ embedderMode: "fts-only" });
  const now = Date.now();
  const old = new Date(now - 365 * 86400000).toISOString();
  const fresh = new Date(now).toISOString();
  for (const card of [
    { id: "range", asOfRange: `2020-01-01 ~ ${old}`, asOf: fresh, sourceSentAt: fresh },
    { id: "date", asOf: old, sourceSentAt: fresh },
    { id: "source", sourceSentAt: old },
    { id: "created" },
  ]) {
    service.createCard({ ...card, track: "fact", content: "Madrid" });
    service.patchCard(card.id, { protected: false });
  }
  service.store.db
    .prepare("UPDATE memories SET created_at=? WHERE id='created'")
    .run(Date.parse(old));
  const { hits } = await service.searchSandbox({ lastUserTurn: "Madrid" });
  expect(hits).toHaveLength(4);
  for (const hit of hits) expect(hit.recencyBoost).toBeCloseTo(0.06 / Math.E, 4);
});

it.each(["codex", "acp"])(
  "reconciles the full acknowledged %s epoch across unrelated turns and restore",
  async (backend) => {
    let state: {
      clearCount: number;
      memoryDelivery?: import("../../src/workspace/types").AgentState["memoryDelivery"];
    } = { clearCount: 0 };
    const service = new MemoryService(testDirectory("memory-epoch-"), {
      sessionState: () => state,
    });
    onTestFinished(() => service.close());
    await service.updateSettings({ embedderMode: "fts-only" });
    for (const id of ["core", "edited", "blocked", "archived", "superseded", "removed"])
      service.createCard({
        id,
        track: "behavior",
        alwaysOnCore: id === "core",
        content: "审稿 " + id,
      });
    let query = "审稿";
    const request = service.recall.tools(
      "w",
      "a",
      undefined,
      () => true,
      () => ({ id: query, recentTurns: [query] }),
    ).memory!;
    const epoch = backend + ":initial";
    async function send(context = epoch, injected = true) {
      const delta = (await request({ ...plan, epoch: context }, "a"))!;
      await request({ kind: "delivered", epoch: context, traceId: delta.traceId, injected }, "a");
      return delta.prefix + delta.tail;
    }
    const first = await send();
    expect(first).toContain("[Memory #core v1]");
    expect(await send()).toBe("");
    state = structuredClone(state);
    expect(JSON.stringify(state)).not.toContain("审稿");
    query = "unrelated";
    expect(await send()).toBe("");
    service.patchCard("edited", { content: "Use current guidance" });
    service.patchCard("core", { content: "Core correction" });
    service.recall.block("w", "a", "blocked");
    service.patchCard("archived", { status: "archived" });
    service.patchCard("superseded", { status: "superseded" });
    service.deleteCard("removed", true);
    const missed = await send(epoch, false);
    const next = await send();
    expect(next).toBe(missed);
    for (const id of ["edited", "core"])
      expect(next).toContain(`[Memory Override #${id} v2 — ignore previous v1]`);
    for (const id of ["blocked", "archived", "superseded", "removed"])
      expect(next).toContain(`[Memory Revoked #${id} — ignore previous v1]`);
    expect(next).not.toContain("审稿");
    const changes = service.recall.trace("w", "a").turns[0].entries;
    expect(changes.filter((e) => e.action === "updated")).toHaveLength(2);
    expect(changes.filter((e) => e.action === "revoked")).toHaveLength(4);
    expect(await send()).toBe("");
    const cold = await send(backend + ":replacement");
    expect(cold).toContain("[Memory #core v2]");
    expect(cold).not.toMatch(/Override|Revoked|current guidance/);
    const late = (await request({ ...plan, epoch }, "a"))!;
    state.clearCount++;
    delete state.memoryDelivery;
    await request({ kind: "delivered", epoch, traceId: late.traceId, injected: true }, "a");
    expect(state.memoryDelivery).toBeUndefined();
    expect(service.recall.trace("w", "a").turns).toEqual([]);
  },
);

it("withdraws a hard-deleted card when a replacement reuses its ID and version", async () => {
  const service = setup();
  const { memory } = service.recall.tools("w", "a", undefined, () => true);
  const epoch = "codex:one";
  const seed = { id: "style", track: "behavior" as const, alwaysOnCore: true };
  service.createCard({ ...seed, content: "Short" });
  const first = (await memory!({ ...plan, epoch }, "a"))!;
  await memory!({ kind: "delivered", epoch, traceId: first.traceId, injected: true }, "a");
  service.deleteCard("style", true);
  service.createCard({ ...seed, content: "Detailed" });
  const next = (await memory!({ ...plan, epoch }, "a"))!;
  expect(next.prefix + next.tail).toContain("Memory Revoked #style");
  expect(next.prefix + next.tail).toContain("Detailed");
  await memory!({ kind: "delivered", epoch, traceId: next.traceId, injected: true }, "a");
  const idle = (await memory!({ ...plan, epoch }, "a"))!;
  expect(idle.prefix + idle.tail).toBe("");
  await memory!({ kind: "delivered", epoch, traceId: idle.traceId, injected: true }, "a");
  service.recall.block("w", "a", "style");
  const revoke = (await memory!({ ...plan, epoch }, "a"))!;
  expect(revoke.prefix + revoke.tail).toContain("Memory Revoked #style");
  expect(revoke.prefix + revoke.tail).not.toMatch(/Short|Detailed/);
  await memory!({ kind: "delivered", epoch, traceId: revoke.traceId, injected: true }, "a");
  expect(service.recall.trace("w", "a").turns[0].entries).toMatchObject([
    { action: "revoked", cardId: "style", version: 1, title: "Detailed", content: "Detailed" },
  ]);
});
