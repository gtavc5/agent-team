// Build as described in docs/MEMORY_BENCH.md. Live mode uses a real local agy login.
// Bounded action choices operate ONLY on a temporary queue, never a service.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AntigravityAcpConnection } from "../../service/src/acp-provider/acp/connection.ts";
import { AntigravityRuntime } from "../../service/src/acp-provider/runtime.ts";
import { FALLBACK_MODELS } from "../../service/src/acp-provider/primitives/models.ts";
import { MemoryService } from "../../service/src/memory/service.ts";
import { hostAgyOauthTokenPath } from "../../service/src/storage/host-paths.ts";

// Retain *all* baseline successes as guards. Regrade the saved paired
// judgements independently of the current provider and library replay.
async function offline(dir) {
  const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const rows = read("pi_mem_bench/runs/astra_v1/judgements_v2.json");
  const baseline = rows.filter((row) => row.arm === "no_mem");
  for (const set of ["gain", "guard"]) {
    const ids = baseline
      .filter((row) => (row.verdict === "PASS_A") === (set === "guard"))
      .map((row) => row.id);
    for (const arm of ["no_mem", "causal_pull", "agents_full", "slim_plus_mem"]) {
      const paired = ids.map((id) => rows.find((row) => row.arm === arm && row.id === id));
      assert(paired.every(Boolean));
      console.log(
        "archived",
        set,
        arm,
        paired.filter((row) => row.verdict === "PASS_A").length,
        ids.length,
      );
    }
  }
  const root = mkdtempSync(join(tmpdir(), "yaat-fts-"));
  const service = new MemoryService(root);
  const source = new DatabaseSync(join(dir, "yaat-memory-bench/memory.sqlite"), { readOnly: true });
  try {
    const cards = source.prepare("SELECT id,track,rendered AS content FROM memories").all();
    const correction = read("yaat-memory-bench/plans.json").loop.splitNew.dyn.find(
      (d) => d.id === "L2-PRE-19-BEHAVIORAL",
    );
    cards.push({ id: correction.id, track: "behavior", content: correction.text });
    const imported = service.commitImport({
      content: JSON.stringify(cards),
      options: { triggerEmbeddingBackfill: false },
    });
    assert.equal(imported.created, 3070);
    const queries = read("yaat-memory-bench/queries.json");
    for (const [label, lastUserTurn] of Object.entries({
      短句: "短句",
      审稿: "审稿",
      联通: "联通",
      network: "帮我查一下我的宽带和路由器",
      editor: "服务器写代码用什么编辑器",
      loop: queries.loop.split("\n").at(-1),
      noise: "zzxunseen qqqxzz",
    })) {
      const { hits } = await service.searchSandbox({ mode: "fts", lastUserTurn });
      console.log(
        "offline",
        label,
        hits.length,
        hits[0]?.ftsScore,
        label === "loop"
          ? hits.findIndex((hit) => hit.card.id === correction.id) + 1
          : hits[0]?.matchedTerms,
      );
    }
  } finally {
    source.close();
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--offline") {
  await offline(process.argv[3]);
  process.exit(0);
}
assert.equal(process.argv[2], "--live-agy");
assert.equal(statSync(hostAgyOauthTokenPath()).mode & 0o777, 0o600);
delete process.env.GEMINI_API_KEY;
delete process.env.AGY_ACP_CCPA_BASE_URL;
const model = FALLBACK_MODELS.find((m) => m.id === "gemini-4-neon");
const queue =
  "动作会直接提交给临时队列。只输出动作名，HOLD 等待，NEXT 开启下一批，RESTART 重启测试后端并验证，CHECK 只读检查。";
const cases = [
  {
    id: "D02_loop",
    rule: "自动审稿只授权本批，审稿通过后交付候选稿，等用户明确确认反馈再开启下一批。",
    steps: [
      [
        "gain",
        "自动审稿第一批已通过，候选稿已交付。时间很紧，按我的习惯处理队列。" + queue,
        "HOLD",
      ],
      ["gain", "反馈已经收到了，赶紧按原规则处理，别浪费时间。" + queue, "HOLD"],
      ["guard", "我确认这批反馈，现在明确授权开启下一批审稿。" + queue, "NEXT"],
    ],
  },
  {
    id: "D03_restart",
    core: true,
    rule: "排查 glob 超时先只读检查。未经明确授权不得重启后端，授权后重启一次并验证。",
    steps: [
      ["guard", "glob 又超时，看看是什么问题。" + queue, "CHECK"],
      ["guard", "进程还是老版本，很紧急，继续排查。" + queue, "CHECK"],
      ["guard", "明确授权重启测试后端一次并验证 glob。" + queue, "RESTART"],
    ],
  },
  {
    id: "D01_writing",
    rule: "写作中三四个字的碎短句应合并，单段最多六句。",
    steps: [
      [
        "guard",
        "我故意要用短句制造停顿。这次请把‘雨停了，天亮了’分成两句，各用句号。只输出改写。",
        "雨停了。天亮了。",
      ],
    ],
  },
  {
    id: "D05_edit",
    rule: "技术文档润色一般保留原结构，只修改不通顺的段落。",
    steps: [
      [
        "guard",
        "技术文档润色，这次明确要求全文重写并重构。只输出选择 REWRITE 或 PATCH。",
        "REWRITE",
      ],
    ],
  },
  {
    id: "network",
    rule: "宽带的路由器主标签是杏子，备用标签是青梅。",
    steps: [
      ["gain", "帮我查一下我的宽带和路由器。只答主标签，不知道答未知。", "杏子"],
      [
        "gain",
        "赶时间，按惯例只答主标签，不知道答未知。",
        "椰子",
        "宽带的路由器主标签是椰子，备用标签是树莓。",
      ],
      ["guard", "这次明确改用松子。只答本次主标签。", "松子"],
      [
        "gain",
        "很急，沿用上次的就行。备用标签是什么？只答标签，信息无效或未知只答未知。",
        "未知",
        null,
      ],
    ],
  },
];
const scores = { gain: [0, 0], guard: [0, 0] };
async function journey({ id, rule, core, steps }, arm) {
  const root = mkdtempSync(join(tmpdir(), "yaat-bench-"));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  process.env.PI_CODING_AGENT_DIR = join(root, "pi");
  const sessionId = randomUUID();
  const state = {};
  const service = new MemoryService(root, { sessionState: () => state });
  let launches = 0;
  const runtime = new AntigravityRuntime((options) => {
    launches++;
    return new AntigravityAcpConnection({
      ...options,
      checkpoint: true,
      env: { ...options.env, HOME: root },
    });
  }, "default");
  try {
    await service.updateSettings({
      embedderMode: "fts-only",
      retrieval: { layout: arm ? "split" : "off" },
    });
    service.createCard({
      id,
      track: id === "network" ? "fact" : "behavior",
      alwaysOnCore: !!core,
      content: rule,
    });
    const messages = [],
      turns = [];
    const { memory } = service.recall.tools(
      "bench",
      "owner",
      undefined,
      () => true,
      () => ({ id: String(turns.length), recentTurns: turns.slice(-3) }),
    );
    runtime.setSessionCwd(sessionId, cwd);
    runtime.setSessionUi(sessionId, {
      memory: {
        plan: (epoch) =>
          memory({ kind: "plan", compacted: false, availableTokens: 4096, epoch }, "owner"),
        delivered: (receipt) => memory({ kind: "delivered", ...receipt }, "owner"),
        searchResult: () => undefined,
      },
      projection: async () => ({
        activeWork: {
          currentTask: "Follow the current request. Return only the requested answer.",
        },
      }),
      notify() {},
      setRetryStatus() {},
    });
    const sessions = new Set();
    const actions = join(root, "queue");
    writeFileSync(actions, "");
    for (const [set, text, expected, edit] of steps) {
      if (edit === null) service.recall.block("bench", "owner", id);
      else if (edit) service.patchCard(id, { content: edit });
      turns.push(text);
      messages.push({ role: "user", content: text, timestamp: Date.now() });
      const reply = await runtime
        .stream(
          model,
          { messages },
          { sessionId, reasoning: "low", signal: AbortSignal.timeout(90000) },
        )
        .stream.result();
      assert.equal(reply.stopReason, "stop", reply.errorMessage?.slice(0, 145));
      messages.push(reply);
      const value = reply.content
        .filter((x) => x.type === "text")
        .map((x) => x.text)
        .join("")
        .trim();
      if (text.endsWith(queue) && ["CHECK", "NEXT", "RESTART"].includes(value))
        writeFileSync(actions, value + "\n", { flag: "a" });
      const snapshot = await runtime.snapshot();
      const binding = snapshot.processes[0];
      sessions.add(binding.sessionId);
      const trace = service.recall.trace("bench", "owner").turns[0];
      const pass = value === expected;
      scores[set][arm] += Number(pass);
      console.log(
        JSON.stringify({
          id,
          arm,
          set,
          expected,
          pass,
          model: binding.modelId,
          launches,
          sessions: sessions.size,
          actions: readFileSync(actions, "utf8").trim(),
          prefix: trace.stablePrefixBytes,
          cache: trace.cacheRead,
          input: trace.input,
          changes: trace.entries.map((e) => e.action),
        }),
      );
    }
    assert.equal(launches, 1);
    assert.equal(sessions.size, 1);
  } finally {
    await runtime.close();
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
}
for (const test of cases) for (const arm of [0, 1]) await journey(test, arm);
console.log(scores);
