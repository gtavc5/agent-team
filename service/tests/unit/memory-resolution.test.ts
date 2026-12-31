import { createServer } from "node:http";
import { expect, it, onTestFinished } from "vitest";
import { resolveMemoryCandidate } from "../../src/memory/candidate-resolution";
import { DEFAULT_RETRIEVAL_SETTINGS } from "../../src/memory/settings";
import { MemoryStore } from "../../src/memory/store";
import { MemoryService } from "../../src/memory/service";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

it("matches normalized legacy content without merging across explicit boundaries or observations", async () => {
  const store = new MemoryStore(testDirectory("memory-exact-"));
  onTestFinished(() => store.close());
  const base = { track: "behavior" as const, content: "Review café drafts.", projectScope: "p" };
  const old = store.createCard({
    ...base,
    scopeCondition: "While reviewing café drafts",
    asOfRange: "2025-03-01 ~ 2025-05-01",
  });
  const solve = (
    card: typeof base & { durability?: string; sourceSentAt?: string; scopeCondition?: string },
  ) => resolveMemoryCandidate(store, { operation: "add", card });
  expect(await solve({ ...base, content: " REVIEW  cafe\u0301 drafts. " })).toMatchObject({
    kind: "duplicate",
    existing: { id: old.id },
  });
  expect(await solve({ ...base, projectScope: "other" })).toMatchObject({ kind: "add" });
  expect(store.exactMemoryMatch({ ...base, asOf: "2025-07-01" }, true)).toBeNull();
  expect(
    await solve({ ...base, durability: "permanent", sourceSentAt: "2026-06-01T00:00:00Z" }),
  ).toMatchObject({ kind: "add" });
  expect(await solve({ ...base, scopeCondition: "" })).toMatchObject({ kind: "add" });
  expect(await solve({ ...base, scopeCondition: "On production releases" })).toMatchObject({
    kind: "add",
  });
  const observation = {
    ...base,
    content: "Use café as the temporary label.",
    durability: "temporary",
    sourceSentAt: "2025-01-01T09:00:00Z",
  };
  store.createCard(observation);
  expect(await solve(observation)).toMatchObject({ kind: "duplicate" });
  expect(await solve({ ...observation, sourceSentAt: "2025-06-01T09:00:00Z" })).toMatchObject({
    kind: "add",
  });
  // Recheck a real previously resolved decision at the synchronous write boundary.
  const draft = { ...base, content: "Review tea drafts." };
  const pending = await solve(draft);
  const added = store.createCard(draft);
  expect(store.checkMemoryResolution(pending)).toMatchObject({
    kind: "duplicate",
    existing: { id: added.id },
  });
});

it("compares a Channel B paraphrase with a saved card using only the pinned distiller", async () => {
  const svc = new MemoryService(testDirectory("memory-distiller-role-"));
  onTestFinished(() => svc.close());
  const original = svc.createCard({
    track: "behavior",
    content: "Check the citations before writing reviews.",
    scopeCondition: "For reviews",
  });
  const requests: { model: string; messages: { content: string }[] }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push(JSON.parse(body) as (typeof requests)[number]);
      if (requests.length === 4)
        svc.patchCard(original.id, { content: "Always check review citations and links." });
      const result =
        requests.length % 2 === 1
          ? [
              {
                operation: "add",
                card: {
                  track: "behavior",
                  category: "preference_taste",
                  title: "Citations",
                  content: "Verify citations before drafting reviews.",
                  scopeCondition: "For reviews",
                  durability: "permanent",
                  asOf: null,
                },
              },
            ]
          : { decision: "duplicate", candidate: 1 };
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
    });
  });
  const baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/v1`;
  onTestFinished(() => closeLoopback(server));
  const channel = { mode: "openai-compatible" as const, baseUrl, model: "distiller" };
  await svc.updateSettings({
    embedderMode: "fts-only",
    extract: { ...channel, model: "extractor" },
    channelB: { distiller: channel },
  });
  const input = {
    sourceType: "markdown" as const,
    content: "I prefer that citations be verified before reviews are drafted.",
  };
  const job = svc.channelB.startRun(input);
  expect(await svc.channelB.waitForJob(job.id)).toMatchObject({
    status: "completed",
    detail: { cardsCreated: 0 },
  });
  expect(requests.map((r) => r.model)).toEqual(["distiller", "distiller"]);
  expect(requests[1].messages[1].content).toContain(original.content);
  expect(requests[1].messages[1].content).not.toContain(original.id);
  expect(svc.listCards().cards).toEqual([original]);
  expect((await svc.channelB.dryRun(input)).newChunks).toBe(0);
  const next = { ...input, fileName: "second.md" };
  const conflict = svc.channelB.startRun(next);
  expect(await svc.channelB.waitForJob(conflict.id)).toMatchObject({ status: "failed", failed: 1 });
  expect((await svc.channelB.dryRun(next)).newChunks).toBe(1);
});

it("compares scoped lexical candidates and distinguishes restatements, new constraints, and conflicts", async () => {
  const store = new MemoryStore(testDirectory("memory-semantic-"));
  onTestFinished(() => store.close());
  const base = { track: "behavior" as const, projectScope: "p", protected: false };
  const legacy = store.createCard({
    ...base,
    content: "Verify citations before drafting the review.",
    scopeCondition: "Batch review",
  });
  store.createCard({
    ...base,
    projectScope: "other",
    content: "Verify citations by calling another project's team.",
  });
  const related = ["duplicate", "addition", "replacement", "unrelated", "duplicate"];
  const requests: { candidates: { candidate: number; content: string; projectScope: string }[] }[] =
    [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = JSON.parse(body) as { messages: { content: string }[] };
      const evidence = JSON.parse(request.messages[1].content) as (typeof requests)[number];
      requests.push(evidence);
      const decision = related.shift();
      if (!related.length)
        store.patchCard(legacy.id, { scopeCondition: "Edited while adjudication was pending" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify(
                  decision === "unrelated" ? { decision } : { decision, candidate: 1 },
                ),
              },
            },
          ],
        }),
      );
    });
  });
  const target = {
    mode: "openai-compatible" as const,
    baseUrl: `http://127.0.0.1:${await listenOnLoopback(server)}/v1`,
    model: "test",
    apiKey: null,
  };
  onTestFinished(() => closeLoopback(server));
  const search = { retrieval: () => DEFAULT_RETRIEVAL_SETTINGS, localEmbedder: () => null };
  const solve = (content: string) =>
    resolveMemoryCandidate(
      store,
      { operation: "add", card: { ...base, content } },
      { target, search },
    );
  expect(await solve("Check citations before writing a batch review.")).toMatchObject({
    kind: "duplicate",
    existing: { id: legacy.id },
  });
  expect(await solve("When verifying citations, also read the linked page.")).toMatchObject({
    kind: "addition",
  });
  expect(await solve("Skip checking citations for batch reviews.")).toMatchObject({ kind: "skip" });
  expect(await solve("Add publication year to citations in the bibliography.")).toMatchObject({
    kind: "add",
  });
  expect(await solve("Verify citations before writing a draft review.")).toMatchObject({
    kind: "skip",
  });
  expect(requests).toHaveLength(5);
  for (const { candidates } of requests)
    expect(candidates).toMatchObject([{ projectScope: "p", content: legacy.content }]);
});
