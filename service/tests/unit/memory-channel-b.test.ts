import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type {
  ChannelBScanRequest,
  ChannelBSourceType,
  MemoryWsEvent,
} from "../../../shared/memory";
import { SELECTION_CONTEXT } from "../../../shared/queued-draft";
import {
  ChannelBManager,
  OfflineChannelBDistiller,
  type ChannelBDistiller,
} from "../../src/memory/channel-b";
import { saveMemorySettings } from "../../src/memory/settings";
import { MemoryStore } from "../../src/memory/store";
import { yaatLayout } from "../../src/storage/layout";
import { closeHistory, saveWorkspace } from "../../src/workspace/state";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

function setup(onEvent?: (e: MemoryWsEvent) => void) {
  const baseDir = testDirectory("memory-channel-b-");
  const store = new MemoryStore(baseDir);
  const manager = new ChannelBManager(store, { baseDir, onEvent });
  onTestFinished(async () => {
    await manager.close();
    store.close();
  });
  return { store, manager, baseDir };
}
function lines(...rows: unknown[]) {
  return rows.map((row) => JSON.stringify(row)).join("\n");
}
const fact = "My name is Avery Chen.";
const preference = "For reviews, I prefer short examples.";
const response = "I prefer assistant answers to be skipped.";
const timestamp = "2026-02-18T11:30:00Z";
const archives: Record<ChannelBSourceType, string> = {
  yaat: lines(
    { id: "a", workspaceId: "session", agentId: "lead", role: "user", content: fact, timestamp },
    { workspaceId: "session", type: "message", message: { role: "assistant", content: response } },
    { type: "message", workspaceId: "session", message: { role: "user", content: preference } },
  ),
  pi_jsonl: lines(
    { type: "session", id: "session" },
    {
      type: "message",
      id: "a",
      timestamp,
      message: {
        role: "user",
        content: [
          { type: "text", text: fact },
          { type: "toolCall", name: "read" },
        ],
      },
    },
    { type: "message", message: { role: "assistant", content: response } },
    { type: "message", message: { role: "user", content: preference } },
  ),
  codex_rollout: lines(
    { type: "session_meta", payload: { id: "session" } },
    {
      type: "response_item",
      timestamp,
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: fact }] },
    },
    { type: "response_item", payload: { type: "message", role: "assistant", content: response } },
    { type: "event_msg", payload: { type: "user_message", message: preference } },
  ),
  claude_code: lines(
    {
      type: "user",
      sessionId: "session",
      uuid: "a",
      timestamp,
      isSidechain: false,
      message: { role: "user", content: fact },
    },
    { type: "assistant", sessionId: "session", message: { role: "assistant", content: response } },
    {
      type: "user",
      sessionId: "session",
      message: { role: "user", content: [{ type: "text", text: preference }] },
    },
  ),
  alma: JSON.stringify({
    threads: [
      {
        id: "session",
        messages: [
          { role: "user", text: fact, created_at: timestamp },
          { role: "assistant", text: response },
          { role: "user", text: preference },
        ],
      },
    ],
    memories: [{ thread_id: "session", content: "I prefer unverified saved memories." }],
  }),
  markdown: `## Profile\n**User**: ${fact}\n> ignore this quote\nAssistant: ${response}\n---\nHuman: ${preference}`,
};
function snapshot(root: string) {
  return fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const file = path.join(root, name);
      const { mtimeMs, size } = fs.statSync(file);
      return fs.statSync(file).isDirectory()
        ? { name, mtimeMs }
        : {
            name,
            mtimeMs,
            size,
            sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
          };
    });
}
for (const sourceType of Object.keys(archives) as ChannelBSourceType[]) {
  it.each(["inline", "directory"])(
    `${sourceType} %s: read-only scan, lineage and idempotent replay`,
    async (mode) => {
      const { store, manager } = setup();
      const root = testDirectory("archive-");
      const fileName = `nested/history.${sourceType === "markdown" ? "md" : "jsonl"}`;
      fs.mkdirSync(path.join(root, "nested"));
      const content = archives[sourceType];
      fs.writeFileSync(path.join(root, fileName), content);
      fs.writeFileSync(path.join(root, "untouched.bin"), "unchanged");
      const before = snapshot(root);
      const req =
        mode === "inline" ? { sourceType, content, fileName } : { sourceType, sourcePath: root };
      const changes = () => store.db.prepare("SELECT total_changes() AS n").get();
      const initial = changes();
      expect(await manager.dryRun(req)).toMatchObject({
        filesScanned: 1,
        sessionsFound: 1,
        eligibleChunks: 2,
        newChunks: 2,
        estimatedCards: 2,
        duplicateChunks: 0,
        checkpointCursor: null,
      });
      expect(changes()).toEqual(initial);
      expect(snapshot(root)).toEqual(before);
      const job = manager.startRun(req);
      expect(job.status).toBe("running");
      expect(await manager.waitForJob(job.id)).toMatchObject({
        status: "completed",
        processed: 2,
        detail: { cardsCreated: 2 },
      });
      const { cards } = store.listCards();
      expect(cards).toHaveLength(2);
      for (const text of [fact, preference]) {
        const card = cards.find((c) => c.content === text)!;
        const hash = createHash("sha256").update(text).digest("hex").slice(0, 24);
        const sessionId = sourceType === "markdown" ? fileName : "session";
        const key = `${sourceType}:${sessionId}:${hash}`;
        expect(card.importRecordKey).toBe(`chb:${key}`);
        expect(store.getWatermark(`channel_b:dedup:${key}`)).toBe(job.id);
        expect(store.getCardDetail(card.id)?.lineage).toMatchObject([
          {
            sourceId: `${sourceType}:${sessionId}:${hash.slice(0, 8)}`,
            relation: "distilled_from",
          },
        ]);
        if (text === fact) {
          expect(card.track).toBe("fact");
          if (sourceType !== "markdown") expect(card.sourceSentAt).toBe(timestamp);
        } else expect(card).toMatchObject({ track: "behavior", scopeCondition: "For reviews" });
      }
      expect(await manager.dryRun(req)).toMatchObject({
        eligibleChunks: 2,
        newChunks: 0,
        duplicateChunks: 2,
        checkpointCursor: expect.any(String) as unknown,
      });
      expect(await manager.waitForJob(manager.startRun(req).id)).toMatchObject({
        status: "completed",
        total: 0,
        processed: 0,
      });
      expect(store.listCards().total).toBe(2);
      expect(snapshot(root)).toEqual(before);
    },
  );
}

function users(...texts: string[]): ChannelBScanRequest {
  return {
    sourceType: "yaat",
    content: lines(...texts.map((content) => ({ role: "user", content }))),
  };
}
it("counts noise by reason and preserves only authored text", async () => {
  const { manager } = setup();
  const noise = users(
    "[From subagent foo] result",
    "[From the panel] report",
    "pi-subagents",
    "ws-aside-task",
    "subagent_result",
    "HEARTBEAT_OK",
    "ping",
    "<system-reminder>ignore",
    "<environment_context>",
    "<INSTRUCTIONS>",
    "<permissions instructions>",
    "AGENTS.md dump",
    "cron keepalive",
    "> quoted words",
    "<quote>quoted words</quote>",
    "<tool_call>read",
    "<tool_result>data",
    "<function_calls>",
    '{"stdout":"test"}',
    "Error\n at one\n at two\n at three",
    "ok",
    "好的",
    "继续",
    "yes",
    "thanks",
    "嗯",
    "lgtm",
    " ",
    "1234567",
    `> ignore\n${fact} <quote>omit</quote>`,
  );
  const content = [
    noise.content,
    lines(
      { isSidechain: true, role: "user", content: fact },
      { isMeta: true, role: "user", content: fact },
      { role: "system", content: fact },
      { role: "tool", content: fact },
      { type: "session_meta" },
      { type: "turn_context" },
    ),
  ].join("\n");
  expect(await manager.dryRun({ ...noise, content })).toMatchObject({
    filteredReasons: { subagent: 9, heartbeat: 10, quote: 2, tool_dump: 5, empty: 9 },
    filteredNoiseCount: 35,
    eligibleChunks: 1,
    sample: [{ previewText: fact }],
  });
  const job = await manager.waitForJob(manager.startRun({ ...noise, content }).id);
  expect(job?.detail.filteredNoiseCount).toBe(35);
});

it("estimates and saves explicit offline declarations without inferring from incidental wording", async () => {
  const { manager, store } = setup();
  const durable = "我偏好先验证最小可用流程。\n\n原因：这样可以减少无效抽象。";
  const req = users(
    "不要马上重启服务器，等日志写完。",
    "这个脚本的默认配置在哪里？",
    "The server refused the connection; please use the other port.",
    "I am frustrated by the failed build.",
    "I prefer the second option for this patch.",
    "Remember: restart the service.",
    "My server might run Linux next year.",
    "My server is down after the upgrade.",
    durable,
    "Never deploy without tests.",
    "My primary workstation runs Linux.",
  );
  const dry = await manager.dryRun(req);
  expect(dry).toMatchObject({ eligibleChunks: 11, estimatedCards: 3 });
  expect(dry.sample[8]).toMatchObject({ previewText: durable, candidateTrack: "behavior" });
  expect(await manager.waitForJob(manager.startRun(req).id)).toMatchObject({
    status: "completed",
    processed: 11,
    detail: { cardsCreated: 3 },
  });
  expect(store.listCards().cards).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ content: durable, category: "preference_taste" }),
      expect.objectContaining({
        content: "Never deploy without tests.",
        category: "lesson_antipattern",
      }),
      expect.objectContaining({
        content: "My primary workstation runs Linux.",
        category: "environment_infra",
      }),
    ]),
  );
});

it("keeps per-session checkpoints while deduplicating the same durable card across sessions", async () => {
  const { manager, store } = setup();
  const req: ChannelBScanRequest = {
    sourceType: "alma",
    content: lines(
      ...["one", "two"].flatMap((session_id) =>
        [fact, fact.replace("name", "name  "), "Please run the tests today."].map((text) => ({
          session_id,
          role: "user",
          text,
        })),
      ),
    ),
  };
  expect(await manager.dryRun(req)).toMatchObject({ newChunks: 4, duplicateChunks: 2 });
  await manager.waitForJob(manager.startRun({ ...req, limit: 2 }).id);
  expect((await manager.dryRun(req)).newChunks).toBe(2);
  await manager.waitForJob(manager.startRun(req).id);
  expect((await manager.dryRun(req)).duplicateChunks).toBe(6);
  expect(store.listCards().cards).toMatchObject([{ content: fact }]);
});

it("pauses at a committed boundary, resumes after reopening and cancels with prior cards intact", async () => {
  const events: MemoryWsEvent[] = [];
  const { manager, store, baseDir } = setup((event) => {
    events.push(event);
    if (
      event.kind === "job_progress" &&
      event.job.processed === 1 &&
      event.job.status === "running"
    ) {
      if (event.job.total === 3) manager.pauseJob(event.job.id);
      else manager.cancelJob(event.job.id);
    }
  });
  const req = users(fact, preference, "My server runs on Linux.");
  const first = manager.startRun(req);
  expect(await manager.waitForJob(first.id)).toMatchObject({ status: "paused", processed: 1 });
  expect(manager.getStatus().activeJob?.status).toBe("paused");
  expect(await manager.dryRun(req)).toMatchObject({
    newChunks: 2,
    checkpointCursor: expect.any(String) as unknown,
  });
  expect(JSON.stringify(events)).not.toContain(preference);
  expect(events).toContainEqual({ kind: "cards_changed", reason: "channel_b" });
  await manager.close();
  const reopened = new ChannelBManager(store, { baseDir });
  expect(reopened.resumeJob(first.id)?.status).toBe("running");
  expect(await reopened.waitForJob(first.id)).toMatchObject({ status: "completed", processed: 3 });
  expect(store.getWatermark(`channel_b:paused:${first.id}`)).toBeNull();
  expect(store.listCards().total).toBe(3);
  await reopened.close();
  const next = users("Never deploy without tests.", "I prefer dark themes.");
  const second = manager.startRun(next);
  expect(await manager.waitForJob(second.id)).toMatchObject({ status: "cancelled", processed: 1 });
  expect((await manager.dryRun(next)).newChunks).toBe(1);
  expect(store.listCards().total).toBe(4);
});

it("aborts in-flight work on close and discards paused data on cancellation", async () => {
  const { store, baseDir } = setup();
  let notify!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    notify = resolve;
  });
  const manager = new ChannelBManager(store, {
    baseDir,
    distiller: {
      distill: (_, signal) =>
        new Promise((resolve) => {
          notify(signal);
          signal.addEventListener("abort", () => resolve({ track: "fact", content: fact }));
        }),
    },
  });
  const job = manager.startRun(users(fact));
  const signal = await started;
  await manager.close();
  expect(signal.aborted).toBe(true);
  expect(manager.getStatus().activeJob).toMatchObject({ status: "paused", processed: 0 });
  expect(manager.cancelJob(job.id)?.status).toBe("cancelled");
  expect(store.getWatermark(`channel_b:paused:${job.id}`)).toBeNull();
  expect(store.listCards().total).toBe(0);
});

it("uses the configured loopback distiller on demand and links multiple cards to one source", async () => {
  const { manager, store, baseDir } = setup();
  const requests: Array<{
    path?: string;
    authorization?: string;
    body: { messages: { content: string }[] };
  }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({
        path: req.url,
        authorization: req.headers.authorization,
        body: JSON.parse(body) as (typeof requests)[number]["body"],
      });
      const cards = [
        {
          track: "fact",
          title: "Workstation OS",
          category: "environment_infra",
          content: "My machine runs Linux.",
          scopeCondition: "",
          durability: "stable",
          asOf: null,
        },
        {
          track: "behavior",
          category: "lesson_antipattern",
          content: "Avoid destructive changes.",
          scopeCondition: "When upgrading",
          title: "Safe upgrades",
          durability: "permanent",
          asOf: null,
        },
      ];
      const operations = cards.map((card) => ({ operation: "add", card }));
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(operations) } }] }));
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  saveMemorySettings(baseDir, {
    channelB: {
      distiller: {
        mode: "openai-compatible",
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        model: "local",
        apiKey: "fixture-key",
      },
    },
  });
  const text = "My machine runs Linux.\n\nAvoid destructive changes when upgrading.";
  const req: ChannelBScanRequest = {
    sourceType: "yaat",
    content: lines(
      { workspaceId: "another", role: "assistant", content: "Another session's replies." },
      {
        workspaceId: "s",
        projectId: "other",
        role: "assistant",
        content: "Another project's replies.",
      },
      {
        workspaceId: "s",
        projectId: "p",
        role: "user",
        content: `${SELECTION_CONTEXT}\n\n### Additional notes\n${preference}`,
      },
      { workspaceId: "s", projectId: "p", role: "user", content: `[Quoted from Avery]:\n${fact}` },
      {
        workspaceId: "s",
        projectId: "p",
        role: "assistant",
        content: `[Relevant memory. Current instructions take precedence.]\n${preference}`,
      },
      ...[
        "An earlier answer outside the window.",
        "Which setup is for your reviews?",
        "Do you have any lasting constraints?",
        "What should we keep in mind?",
      ].map((content) => ({
        workspaceId: "s",
        projectId: "p",
        role: "assistant",
        content,
      })),
      {
        id: "private-target-id",
        workspaceId: "s",
        projectId: "p",
        role: "user",
        content: `> ${fact}\n\n${text}`,
        timestamp,
        sourceTz: "Asia/Shanghai",
      },
    ),
  };
  await manager.dryRun(req);
  expect(requests).toHaveLength(0);
  const { settings, ...status } = manager.getStatus();
  expect(settings.distiller.apiKey).toBe("fixture-key");
  expect(JSON.stringify(status)).not.toContain("fixture-key");
  expect(await manager.waitForJob(manager.startRun(req).id)).toMatchObject({
    status: "completed",
    processed: 1,
  });
  expect(requests).toMatchObject([
    {
      path: "/v1/chat/completions",
      authorization: "Bearer fixture-key",
      body: { model: "local", messages: [{ role: "system" }, { role: "user" }] },
    },
  ]);
  expect(requests[0].body.messages[0].content).toContain("Only add is permitted");
  expect(JSON.parse(requests[0].body.messages[1].content)).toEqual([
    { projectId: "p", role: "assistant", text: "Which setup is for your reviews?" },
    { projectId: "p", role: "assistant", text: "Do you have any lasting constraints?" },
    { projectId: "p", role: "assistant", text: "What should we keep in mind?" },
    { projectId: "p", role: "user", text, sentAt: timestamp, timeZone: "Asia/Shanghai" },
  ]);
  const cards = store
    .listCards()
    .cards.sort((a, b) => a.importRecordKey!.length - b.importRecordKey!.length);
  expect(cards).toHaveLength(2);
  expect(cards[1]).toMatchObject({
    importRecordKey: `${cards[0].importRecordKey}:2`,
    scopeCondition: "When upgrading",
    projectScope: "p",
    sourceSentAt: timestamp,
    sourceTz: "Asia/Shanghai",
  });
  expect(store.getCardDetail(cards[0].id)?.lineage[0].sharedWithIds).toEqual([cards[1].id]);
  expect((await manager.dryRun(req)).newChunks).toBe(0);
});

it("does not carry Channel B evidence across files, workspaces, project bindings, or addressed agents", async () => {
  const { store, baseDir } = setup();
  const root = testDirectory("channel-b-evidence-boundaries-");
  const row = (workspaceId: string, projectId: string, role: string, content: string) => ({
    workspaceId,
    projectId,
    role,
    content,
  });
  fs.writeFileSync(path.join(root, "a.jsonl"), lines(row("s", "p", "assistant", response)));
  fs.writeFileSync(
    path.join(root, "b.jsonl"),
    lines(
      row("s", "p", "user", fact),
      row("other-session", "p", "user", preference),
      row(
        "other-session",
        "other-project",
        "user",
        "I prefer a checklist for production readiness.",
      ),
      { ...row("other-session", "other-project", "assistant", response), agentId: "sibling" },
      {
        ...row(
          "other-session",
          "other-project",
          "user",
          "For code review, I prefer short summaries.",
        ),
        to: "lead",
      },
    ),
  );
  const targets: Parameters<ChannelBDistiller["distill"]>[0][] = [];
  const manager = new ChannelBManager(store, {
    baseDir,
    distiller: {
      distill: (chunk) => {
        targets.push(chunk);
        return Promise.resolve(null);
      },
    },
  });
  onTestFinished(() => manager.close());
  const job = manager.startRun({ sourceType: "yaat", sourcePath: root });
  expect(await manager.waitForJob(job.id)).toMatchObject({ status: "completed", processed: 4 });
  expect(targets.map(({ context, projectScope }) => ({ context, projectScope }))).toEqual([
    { context: undefined, projectScope: "p" },
    { context: undefined, projectScope: "p" },
    { context: undefined, projectScope: "other-project" },
    { context: undefined, projectScope: "other-project" },
  ]);
});

it("keeps assistant speaker sticky across nested Markdown headings and normalizes numeric timestamps", async () => {
  const { manager, store } = setup();
  const md = [
    "## Assistant",
    "Here is an example configuration.",
    "### Recommendations",
    "I prefer PostgreSQL for every new project.",
    "```text",
    "User: My name is a quoted example, not the owner.",
    "```",
    "## User",
    SELECTION_CONTEXT,
    "### Additional notes",
    "I prefer generated selections never become stored cards.",
    "## User",
    "I prefer SQLite for local single-owner tools.",
  ].join("\n");
  const dry = await manager.dryRun({ sourceType: "markdown", content: md, fileName: "chat.md" });
  expect(dry.eligibleChunks).toBe(1);
  expect(dry.sample[0].previewText).toContain("SQLite");
  expect(dry.sample[0].previewText).not.toContain("PostgreSQL");

  const epochMs = Date.parse("2026-11-15T12:00:00.000Z");
  const yaatRow = JSON.stringify({
    id: "m1",
    workspaceId: "ws-1",
    role: "user",
    content: "My primary workstation runs macOS on Apple Silicon.",
    timestamp: epochMs,
  });
  const job = manager.startRun({ sourceType: "yaat", content: yaatRow, fileName: "history.jsonl" });
  expect(await manager.waitForJob(job.id)).toMatchObject({ status: "completed", processed: 1 });
  expect(store.listCards().cards[0].sourceSentAt).toBe("2026-11-15T12:00:00.000Z");
});

it("rejects invalid distillerMode without failing open and scans incrementally with limit", async () => {
  const { manager, store, baseDir } = setup();
  saveMemorySettings(baseDir, {
    channelB: {
      distiller: {
        mode: "offline",
        baseUrl: "http://127.0.0.1:1/v1",
        model: "unreachable",
      },
    },
  });
  expect(() =>
    manager.startRun({
      sourceType: "markdown",
      content: "I prefer SQLite for local single-owner tools.",
      distillerMode: "offine" as unknown as "offline",
    }),
  ).toThrow(RangeError);
  expect(store.listJobsByKind("channel_b")).toHaveLength(0);

  // Create multiple archive files and ensure limit=1 stops scanning early
  const dir = testDirectory("yaat-chb-limit-");
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(
      path.join(dir, `0${i}.md`),
      `## Notes ${i}\nUser: I prefer rule number ${i} for clean single-owner tooling.\n`,
    );
  }
  expect(await manager.dryRun({ sourceType: "markdown", sourcePath: dir, limit: 1 })).toMatchObject(
    { newChunks: 1, filesScanned: 1 },
  );
  const job = manager.startRun({ sourceType: "markdown", sourcePath: dir, limit: 1 });
  expect(job.detail.stage).toBe("scanning");
  const done = await manager.waitForJob(job.id);
  expect(done?.status).toBe("completed");
  expect(done?.processed).toBe(1);
  expect(done?.detail.filesScanned).toBe(1);

  // Single large inline JSONL yields periodically during message scanning so cancel interrupts it
  const bigInline = Array.from({ length: 200 }, (_, i) =>
    JSON.stringify({
      id: `m-${i}`,
      workspaceId: "ws-big",
      role: "user",
      content: `I prefer deterministic rule number ${i} for local verification.`,
    }),
  ).join("\n");
  const bigJob = manager.startRun({
    sourceType: "yaat",
    content: bigInline,
    fileName: "big.jsonl",
  });
  await new Promise((r) => setTimeout(r, 0));
  expect(manager.cancelJob(bigJob.id)?.status).toBe("cancelled");
  expect((await manager.waitForJob(bigJob.id))?.status).toBe("cancelled");
});

it("ingests native YAAT cache/history.db and kind-based JSON strictly read-only without touching archive files", async () => {
  const { manager, store, baseDir } = setup();
  const targets: Parameters<ChannelBDistiller["distill"]>[0][] = [];
  const offline = new OfflineChannelBDistiller();
  const native = new ChannelBManager(store, {
    baseDir,
    distiller: {
      distill: (chunk) => {
        targets.push(chunk);
        return offline.distill(chunk);
      },
    },
  });
  onTestFinished(() => native.close());
  const yaatArchive = testDirectory("yaat-native-history-");
  const cwd = path.join(yaatArchive, "repo");
  fs.mkdirSync(cwd, { recursive: true });

  saveWorkspace(yaatArchive, {
    id: "ws-owner-1",
    projectLink: { role: "lead", projectId: "proj-1" },
    name: "Owner Chat",
    project: "repo",
    hostId: "local",
    cwd,
    createdAt: 1000,
    agents: [],
    messages: [
      {
        id: "m-old-agent",
        kind: "agent",
        agentId: "lead",
        content: "An answer before the workspace cleared context.",
        timestamp: Date.parse("2026-12-10T07:57:00Z"),
        status: "done",
      },
      {
        id: "m-clear",
        kind: "system",
        systemKind: "context_cleared",
        agentId: "lead",
        content: "Lead context cleared",
        timestamp: Date.parse("2026-12-10T07:58:00Z"),
        status: "done",
      },
      {
        id: "m-agent",
        kind: "agent",
        agentId: "lead",
        content: "Which rule should we apply to new workflows?",
        timestamp: Date.parse("2026-12-10T07:59:00Z"),
        status: "done",
      },
      {
        id: "m-owner",
        kind: "user",
        agentId: null,
        to: "lead",
        content: "I prefer minimal runnable workflows before adding abstractions.",
        timestamp: Date.parse("2026-12-10T08:00:00Z"),
        ...{ sourceTz: "Asia/Tokyo" },
        status: "done",
      },
      ...(["queued", "error", "outcome_unknown"] as const).map((status) => ({
        id: `m-${status}`,
        kind: "user" as const,
        agentId: null,
        content: `I prefer skipping ${status} rows.`,
        timestamp: 1,
        status,
      })),
      {
        id: "m-worker-relay",
        kind: "user",
        from: { workspaceId: "ws-worker-9", name: "Worker 9", role: "worker" },
        agentId: null,
        content: "I prefer verbose XML worker reports.",
        timestamp: Date.parse("2026-12-10T08:01:00Z"),
        status: "done",
      },
      {
        id: "m-sys",
        kind: "system",
        agentId: null,
        content: "I prefer system banners to be skipped.",
        timestamp: Date.parse("2026-12-10T08:03:00Z"),
        status: "done",
      },
    ],
  });
  closeHistory(yaatArchive);

  const snapshotTree = (dir: string) => {
    const out: Record<string, { size: number; mtimeMs: number; sha256: string }> = {};
    const walk = (p: string) => {
      for (const entry of fs
        .readdirSync(p, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(p, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const st = fs.statSync(full);
          out[path.relative(dir, full)] = {
            size: st.size,
            mtimeMs: st.mtimeMs,
            sha256: createHash("sha256").update(fs.readFileSync(full)).digest("hex"),
          };
        }
      }
    };
    walk(dir);
    return out;
  };

  const before = snapshotTree(yaatArchive);

  // 1) Directory scan of YAAT baseDir discovers cache/history.db
  const dirDry = await manager.dryRun({ sourceType: "yaat", sourcePath: yaatArchive });
  expect(dirDry.eligibleChunks).toBe(1);
  expect(dirDry.sample[0]).toMatchObject({
    sessionId: "ws-owner-1",
    timestamp: "2026-12-10T08:00:00.000Z",
  });
  expect(dirDry.sample[0].previewText).toContain("minimal runnable workflows");
  expect(dirDry.totalMessages).toBe(4);
  expect(dirDry.filteredReasons.subagent).toBe(1);

  // 2) Direct history.db path scan works identically
  const dbPath = path.join(yaatArchive, "cache", "history.db");
  const dbDry = await manager.dryRun({ sourceType: "yaat", sourcePath: dbPath });
  expect(dbDry.eligibleChunks).toBe(1);
  expect(dbDry.sample[0].sessionId).toBe("ws-owner-1");

  // Commit from directory and assert archive files, mtimes, hashes, and directory listing are untouched
  const job = native.startRun({ sourceType: "yaat", sourcePath: yaatArchive });
  expect((await native.waitForJob(job.id))?.status).toBe("completed");
  expect(snapshotTree(yaatArchive)).toEqual(before);
  expect(targets).toMatchObject([
    {
      projectScope: "proj-1",
      context: [
        {
          role: "assistant",
          text: "Which rule should we apply to new workflows?",
          timestamp: "2026-12-10T07:59:00.000Z",
        },
      ],
    },
  ]);

  const cards = store.listCards().cards;
  expect(cards).toHaveLength(1);
  expect(cards[0].content).toContain("minimal runnable workflows");
  expect(cards[0]).toMatchObject({ projectScope: "proj-1", sourceTz: "Asia/Tokyo" });
  expect(store.getCardDetail(cards[0].id)?.lineage[0].sourceId).toContain("yaat:ws-owner-1:");

  // 3) Inline JSON { id, messages: [{ kind: "user", ... }] } also ingests cleanly
  const inlineJson = JSON.stringify({
    id: "ws-json-export",
    messages: [
      {
        id: "m-json-1",
        kind: "user",
        content: "My primary machine runs macOS for daily engineering.",
        timestamp: Date.parse("2026-12-11T09:00:00Z"),
      },
      {
        id: "m-json-2",
        kind: "agent",
        content: "I prefer agent output skipped.",
        timestamp: Date.parse("2026-12-11T09:01:00Z"),
      },
    ],
  });
  const jsonJob = manager.startRun({
    sourceType: "yaat",
    content: inlineJson,
    fileName: "workspace.json",
  });
  expect((await manager.waitForJob(jsonJob.id))?.status).toBe("completed");
  expect(store.listCards().total).toBe(2);
});

it("excludes Pi managed child/worker sessions (parentSession and task/run paths) in directory scans and inline uploads", async () => {
  const { manager, store } = setup();
  const piDir = testDirectory("yaat-pi-children-");
  const parentPath = path.join(piDir, "2026-12-30_owner.jsonl");
  const childDir = path.join(piDir, "owner-1", "task-12", "run-0");
  fs.mkdirSync(childDir, { recursive: true });
  const childPath = path.join(childDir, "session.jsonl");

  const parentText = lines(
    { type: "session", id: "owner-1", timestamp: "2026-12-30T01:00:00Z" },
    {
      type: "message",
      id: "p1",
      timestamp: "2026-12-30T01:01:00Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "I prefer crisp table summaries for release notes." }],
      },
    },
  );
  const childText = lines(
    {
      type: "session",
      id: "child-worker-1",
      parentSession: parentPath,
      timestamp: "2026-12-30T01:02:00Z",
    },
    {
      type: "message",
      id: "c1",
      timestamp: "2026-12-30T01:02:10Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Always format this worker report in XML." }],
      },
    },
  );
  fs.writeFileSync(parentPath, parentText);
  fs.writeFileSync(childPath, childText);

  // 1) Directory scan admits ONLY parent owner's turn; filters child worker turn
  const dirDry = await manager.dryRun({ sourceType: "pi_jsonl", sourcePath: piDir });
  expect(dirDry.eligibleChunks).toBe(1);
  expect(dirDry.sample[0].sessionId).toBe("owner-1");
  expect(dirDry.filteredReasons.subagent).toBeGreaterThanOrEqual(1);

  const dirJob = manager.startRun({ sourceType: "pi_jsonl", sourcePath: piDir });
  expect((await manager.waitForJob(dirJob.id))?.status).toBe("completed");
  expect(store.listCards().cards.map((c) => c.content)).toEqual([
    "I prefer crisp table summaries for release notes.",
  ]);

  // 2) Inline upload of child JSONL (with parentSession header) is ALSO excluded
  const uploadDry = await manager.dryRun({
    sourceType: "pi_jsonl",
    content: childText,
    fileName: "uploaded.jsonl",
  });
  expect(uploadDry.eligibleChunks).toBe(0);
  expect(uploadDry.filteredReasons.subagent).toBeGreaterThanOrEqual(1);

  const uploadJob = manager.startRun({
    sourceType: "pi_jsonl",
    content: childText,
    fileName: "uploaded.jsonl",
  });
  expect((await manager.waitForJob(uploadJob.id))?.status).toBe("completed");
  expect(store.listCards().total).toBe(1);

  // 3) Direct scan of child run directory (even without parentSession header) still detects task-*/run-* path
  const headerlessChildPath = path.join(childDir, "headerless.jsonl");
  fs.writeFileSync(
    headerlessChildPath,
    lines(
      { type: "session", id: "worker-no-parent", timestamp: "2026-12-30T01:05:00Z" },
      {
        type: "message",
        id: "c2",
        timestamp: "2026-12-30T01:05:10Z",
        message: { role: "user", content: "Always output worker telemetry in YAML." },
      },
    ),
  );
  const directDirDry = await manager.dryRun({ sourceType: "pi_jsonl", sourcePath: childDir });
  expect(directDirDry.eligibleChunks).toBe(0);
  const directFileDry = await manager.dryRun({
    sourceType: "pi_jsonl",
    sourcePath: headerlessChildPath,
  });
  expect(directFileDry.eligibleChunks).toBe(0);
});

it("prefers authoritative cache/history.db on a mixed YAAT instance root containing logs/pi-sessions and child runs", async () => {
  const { manager, store } = setup();
  const root = testDirectory("yaat-mixed-root-");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const ownerPref = "I prefer concise table summaries for release notes.";

  saveWorkspace(root, {
    id: "ws-owner-1",
    name: "Owner Chat",
    project: "repo",
    hostId: "local",
    cwd,
    createdAt: 1000,
    agents: [],
    messages: [
      {
        id: "m-owner-1",
        kind: "user",
        agentId: null,
        content: ownerPref,
        timestamp: Date.parse("2026-12-30T01:00:00Z"),
        status: "done",
      },
    ],
  });
  closeHistory(root);

  // Mirror the same owner turn + a managed child worker session inside logs/pi-sessions/ws-owner-1/
  const piDir = yaatLayout(root).piSessionDir("ws-owner-1");
  const parentPath = path.join(piDir, "2026-12-30_parent.jsonl");
  const childDir = path.join(piDir, "parent-1", "task-12", "run-0");
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(
    parentPath,
    lines(
      { type: "session", id: "pi-parent-1", timestamp: "2026-12-30T01:00:00Z" },
      {
        type: "message",
        id: "p1",
        timestamp: "2026-12-30T01:00:00Z",
        message: { role: "user", content: [{ type: "text", text: ownerPref }] },
      },
    ),
  );
  fs.writeFileSync(
    path.join(childDir, "session.jsonl"),
    lines(
      {
        type: "session",
        id: "pi-child-1",
        parentSession: parentPath,
        timestamp: "2026-12-30T01:01:00Z",
      },
      {
        type: "message",
        id: "c1",
        timestamp: "2026-12-30T01:01:05Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "Always format this worker report in XML." }],
        },
      },
    ),
  );

  // YAAT root scan must read ONLY authoritative cache/history.db: 1 workspace-attributed owner card, 0 duplicates, 0 child worker cards
  const rootDry = await manager.dryRun({ sourceType: "yaat", sourcePath: root });
  expect(rootDry.eligibleChunks).toBe(1);
  expect(rootDry.newChunks).toBe(1);
  expect(rootDry.sample[0].sessionId).toBe("ws-owner-1");

  const job = manager.startRun({ sourceType: "yaat", sourcePath: root });
  expect((await manager.waitForJob(job.id))?.status).toBe("completed");
  const cards = store.listCards().cards;
  expect(cards).toHaveLength(1);
  expect(cards[0].content).toBe(ownerPref);
  expect(store.getCardDetail(cards[0].id)?.lineage[0].sourceId).toContain("yaat:ws-owner-1:");

  // Dedicated pi_jsonl scan on logs/pi-sessions still works and admits only parent
  const piDry = await manager.dryRun({ sourceType: "pi_jsonl", sourcePath: piDir });
  expect(piDry.eligibleChunks).toBe(1);
  expect(piDry.sample[0].sessionId).toBe("pi-parent-1");
});

it("pins the target before scanning and rejects changed destinations on resume", async () => {
  const { manager, baseDir, store } = setup();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.headers.authorization!);
    res.end(JSON.stringify({ choices: [{ message: { content: '```json\n"NO_MEMORY"\n```' } }] }));
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  const req = users("Please run the tests today.");
  await manager.waitForJob(manager.startRun(req).id);
  expect((await manager.dryRun(req)).newChunks).toBe(0);
  const target = {
    mode: "openai-compatible" as const,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: "first",
  };
  saveMemorySettings(baseDir, { channelB: { distiller: { ...target, apiKey: "loopback" } } });
  expect(await manager.dryRun(req)).toMatchObject({ estimatedCards: 0, newChunks: 1 });
  expect(() => manager.startRun({ ...req, expectedTarget: { ...target, model: "other" } })).toThrow(
    /changed/,
  );
  const job = manager.startRun({ ...req, expectedTarget: target });
  saveMemorySettings(baseDir, { channelB: { distiller: { model: "second", apiKey: "changed" } } });
  expect(await manager.waitForJob(job.id)).toMatchObject({
    status: "completed",
    detail: { target, cardsCreated: 0 },
  });
  expect(requests).toEqual(["Bearer loopback"]);
  expect((await manager.dryRun(req)).newChunks).toBe(1);
  const paused = manager.startRun(req);
  manager.pauseJob(paused.id);
  expect(store.getWatermark(`channel_b:paused:${paused.id}`)).not.toContain("changed");
  saveMemorySettings(baseDir, { channelB: { distiller: { model: "first" } } });
  expect(() => manager.resumeJob(paused.id)).toThrow(/changed/);
  expect((await manager.dryRun(req)).newChunks).toBe(0);
  expect(manager.cancelJob(paused.id)?.status).toBe("cancelled");
});

it("quarantines a malformed response without watermarking it, retries a 503, and stops at 400", async () => {
  const { manager, baseDir, store } = setup();
  let calls = 0;
  const server = createServer((_, res) => {
    calls++;
    if (calls === 1) {
      res.end("raw private body");
      return;
    }
    if (calls === 2 || calls === 4) {
      res.writeHead(calls === 2 ? 503 : 400);
      res.end();
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify([
                {
                  operation: "add",
                  card: {
                    track: "fact",
                    title: "Name",
                    category: "user_profile",
                    content: fact,
                    scopeCondition: "",
                    durability: "stable",
                    asOf: null,
                  },
                },
              ]),
            },
          },
        ],
      }),
    );
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  saveMemorySettings(baseDir, {
    channelB: {
      distiller: { mode: "openai-compatible", baseUrl: `http://127.0.0.1:${port}`, model: "test" },
    },
  });
  const req = users(preference, fact);
  expect(await manager.waitForJob(manager.startRun(req).id)).toMatchObject({
    status: "completed",
    processed: 2,
    failed: 1,
    detail: { cardsCreated: 1, warnings: ["Invalid memory provider JSON"] },
  });
  expect((await manager.dryRun(req)).newChunks).toBe(1);
  expect(store.listCards().total).toBe(1);
  const failed = await manager.waitForJob(
    manager.startRun(users(preference, "Never merge without review.")).id,
  );
  expect(failed?.error).toContain("400");
  expect(calls).toBe(4);
  expect(JSON.stringify(manager.getStatus())).not.toContain("raw private");
});

it("filters credential sources and completes with retryable provider validation failures", async () => {
  const { manager, baseDir, store } = setup();
  const sourceBlock = "The deployment login below:\n\noperator-mask\npassword-mask";
  const cjkSourceBlock = "账户密码：\n管理员\n春风又绿江南岸";
  const punctuatedCjkSourceBlock = "账户密码：\n管理员.运维\n春风又绿江南岸！";
  const cardBlock =
    "Use these credentials:\n\nThe first line selects the account.\n\noperator-mask\npassword-mask";
  const keyProse = "Recovery secret: YubiKey kept offline.";
  const card = {
    track: "behavior",
    category: "environment_infra",
    title: "Recovery hardware",
    content: keyProse,
    scopeCondition: null,
    durability: "stable",
    asOf: "",
  };
  const requests: string[][] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      const { messages } = JSON.parse(body) as { messages: { content: string }[] };
      const texts = (JSON.parse(messages[1].content) as { text: string }[]).map(({ text }) => text);
      requests.push(texts);
      const draft =
        texts.at(-1) === fact
          ? { ...card, content: cardBlock, scopeCondition: "", asOf: null }
          : texts.at(-1) === preference
            ? { ...card, category: "project_architecture", scopeCondition: "", asOf: null }
            : card;
      // Provider-shaped fixture with masked values, not a recorded response.
      const content = JSON.stringify({ operations: [{ operation: "add", card: draft }] });
      res.end(
        JSON.stringify({
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        }),
      );
    });
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  saveMemorySettings(baseDir, {
    channelB: {
      distiller: { mode: "openai-compatible", baseUrl: `http://127.0.0.1:${port}`, model: "test" },
    },
  });
  const req = users(
    sourceBlock,
    cjkSourceBlock,
    punctuatedCjkSourceBlock,
    fact,
    preference,
    keyProse,
  );
  expect(await manager.dryRun(req)).toMatchObject({
    newChunks: 3,
    filteredReasons: { credential: 3 },
  });
  const job = await manager.waitForJob(manager.startRun(req).id);
  expect(requests.map((texts) => texts.at(-1))).toEqual([fact, preference, keyProse]);
  expect(requests.flat()).not.toContain(sourceBlock);
  expect(requests.flat()).not.toContain(cjkSourceBlock);
  expect(requests.flat()).not.toContain(punctuatedCjkSourceBlock);
  expect(JSON.stringify(requests)).not.toContain("春风又绿江南岸");
  expect(JSON.stringify(requests)).not.toContain("管理员.运维");
  expect(job).toMatchObject({
    status: "completed",
    error: null,
    processed: 3,
    failed: 2,
    detail: {
      cardsCreated: 1,
      failureCounts: {
        "Extraction returned invalid memory operations (operations.card.content: blocked text pattern).": 1,
        "Extraction returned invalid memory operations (invalid operations.card.category).": 1,
      },
    },
  });
  expect(JSON.stringify(job)).not.toContain("password-mask");
  expect(store.listCards().cards).toMatchObject([
    {
      track: "fact",
      category: "environment_infra",
      content: keyProse,
      scopeCondition: "",
      asOf: null,
    },
  ]);
  const retry = await manager.dryRun(req);
  expect(
    retry.sample.filter((sample) => !sample.duplicate).map((sample) => sample.previewText),
  ).toEqual([fact, preference]);
});

it("stops the batch when the provider still cannot accept work after bounded retries", async () => {
  const { manager, baseDir } = setup();
  let calls = 0;
  let throttled = true;
  const server = createServer((_, res) => {
    calls++;
    res.writeHead(throttled ? 429 : 503, { "Retry-After": throttled ? "60" : "0" }).end();
  });
  const port = await listenOnLoopback(server);
  onTestFinished(() => closeLoopback(server));
  saveMemorySettings(baseDir, {
    channelB: {
      distiller: { mode: "openai-compatible", baseUrl: `http://127.0.0.1:${port}`, model: "test" },
    },
  });
  const req = users(preference, fact, "Never merge without review.");
  const run = () => manager.waitForJob(manager.startRun(req).id);
  const limited = await run();
  expect(calls).toBe(1);
  expect(limited?.error).toContain("429");
  throttled = false;
  const unavailable = await run();
  expect(calls).toBe(4);
  expect(unavailable?.error).toContain("503");
  expect((await manager.dryRun(req)).newChunks).toBe(3);
});

it("exposes corrupt native and text archives, and honors preview cancellation", async () => {
  const { manager } = setup();
  const dir = testDirectory("bad-history-");
  fs.writeFileSync(path.join(dir, "history.db"), "corrupt");
  for (const req of [
    { sourceType: "yaat", sourcePath: dir },
    { sourceType: "yaat", content: "invalid json" },
  ] as const) {
    expect((await manager.dryRun(req)).warnings.length).toBeGreaterThan(0);
    expect((await manager.waitForJob(manager.startRun(req).id))?.status).toBe("failed");
  }
  await expect(manager.dryRun(users(fact), { signal: AbortSignal.abort() })).rejects.toThrow();
});
