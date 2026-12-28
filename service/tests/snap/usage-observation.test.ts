import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replayWithUsage as fixture } from "./usage-replay";
import { CodexObservation } from "../../src/session/codex-observation";
import type { RpcMessage } from "../../src/session/codex-rpc";
import type { UsageObservation } from "../../../shared/usage";
import { queryUsage } from "../usage-fixtures";
import { recordUsage } from "../../src/usage/ledger";
import type { readRecording } from "./harness";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

function tokenFrameIndices(rec: ReturnType<typeof readRecording>) {
  return rec.entries.flatMap((entry, index) =>
    "frame" in entry && (entry.frame as RpcMessage).method === "thread/tokenUsage/updated"
      ? [index]
      : [],
  );
}

it("records only terminal Pi responses, with catalog price and native identities", async () => {
  const { usage, result } = await fixture("pi", "tools-bash-edit");
  const sessionId = result.sessions[0].sessionId;
  expect(new Set(usage.map((row) => row.id)).size).toBe(5);
  expect(usage.map((row) => row.toolCalls?.[0]?.name)).toEqual([
    "bash",
    "read",
    "edit",
    "grep",
    undefined,
  ]);
  expect(usage[2]).toMatchObject({
    id: JSON.stringify(["pi", sessionId, "openai-codex", "id-6"]),
    price: { kind: "api-equivalent", usd: 0.0031680000000000007 },
    toolCalls: [{ id: "id-5", name: "edit" }],
  });
  expect((await fixture("pi", "basic-turn")).usage[0].price).toEqual({
    kind: "api-equivalent",
    usd: 0.004776,
  });
});

it("records each native Codex thread's last sample once, only after native ownership proof", async () => {
  const { usage, result } = await fixture("codex", "tools", (rec) => {
    const indices = tokenFrameIndices(rec);
    // Repeat a recorded root update and deliver a recorded child update before its ownership proof.
    rec.entries.splice(indices[0] + 1, 0, rec.entries[indices[0]], rec.entries[indices[4]]);
  });
  const root = result.sessions[0].sessionId;
  const parent = usage.filter((row) => row.sessionId === root);
  const child = usage.filter((row) => row.sessionId !== root);
  expect(parent).toHaveLength(9);
  expect(child).toHaveLength(6);
  expect(child[0]).toMatchObject({
    sessionId: "01a19c28-846b-7ad0-a7f4-e25b752f34b5",
    model: null,
    channel: "openai_https",
    input: 6989,
    output: 30,
  });
});

it("records Codex 0.177.3 subagent model and channel without clobbering on completion", async () => {
  const childId = "00000000-0000-4000-8000-000000000004";
  const { usage } = await fixture("codex", "session-lifecycle", (rec) => {
    const sampleIdx = rec.entries.findIndex(
      (e) =>
        "frame" in e &&
        (e.frame as RpcMessage).method === "thread/tokenUsage/updated" &&
        ((e.frame as RpcMessage).params as { threadId?: string })?.threadId === childId,
    );
    const doneIdx = rec.entries.findIndex(
      (e) =>
        "frame" in e &&
        (e.frame as RpcMessage).method === "item/completed" &&
        ((e.frame as RpcMessage).params as { item?: { type?: string; kind?: string } })?.item
          ?.type === "subAgentActivity" &&
        ((e.frame as RpcMessage).params as { item?: { kind?: string } })?.item?.kind ===
          "completed",
    );
    const clone = structuredClone(rec.entries[sampleIdx]) as { t: number; frame: RpcMessage };
    const tu = (clone.frame.params as { tokenUsage: { total: { totalTokens: number } } })
      .tokenUsage;
    tu.total.totalTokens += 250;
    rec.entries.splice(doneIdx + 1, 0, { ...clone, t: rec.entries[doneIdx].t + 1 });
  });
  const childRows = usage.filter((row) => row.sessionId === childId);
  expect(childRows).toHaveLength(3);
  for (const row of childRows) {
    expect(row).toMatchObject({ sessionId: childId, model: "gpt-6.3-astra", channel: "openai" });
  }
});

it("tracks distinct-model and nested Codex subagents without fabricating absent models", () => {
  const recorded: UsageObservation[] = [];
  const obs = new CodexObservation(
    { cwd: "/tmp" },
    { recordUsage: (row) => recorded.push(row) },
    () => true,
  );
  const [root, child, grandKnown, grandUnknown] = ["1", "2", "3", "4"].map(
    (d) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`,
  );
  const sub = (
    parent: string,
    agentThreadId: string,
    kind: "started" | "completed",
    model: string | null,
  ) =>
    obs.observeUsage(
      "item/started",
      { threadId: parent },
      parent,
      {
        id: `${parent}-${kind}`,
        type: "subAgentActivity",
        kind,
        agentThreadId,
        agentPath: "/r/a",
        model,
      },
      true,
      1000,
      undefined,
    );
  const sample = (threadId: string, turnId: string, total: number) => {
    const counts = {
      totalTokens: total,
      inputTokens: total - 10,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 10,
      reasoningOutputTokens: 0,
    };
    obs.observeUsage(
      "thread/tokenUsage/updated",
      { threadId, turnId, tokenUsage: { total: counts, last: counts, modelContextWindow: 258400 } },
      threadId,
      undefined,
      false,
      2000,
      undefined,
    );
  };

  obs.openThread({ threadId: root, model: "gpt-6.3-astra", modelProvider: "openai" }, null);
  sub(root, child, "started", "gpt-6-luna");
  sub(child, grandKnown, "started", "gpt-6.3-astra");
  sub(child, grandUnknown, "started", null);
  sub(root, child, "completed", null);
  sample(child, "t1", 100);
  sample(grandKnown, "t2", 200);
  sample(grandUnknown, "t3", 300);

  expect(recorded).toEqual([
    expect.objectContaining({ sessionId: child, model: "gpt-6-luna", channel: "openai" }),
    expect.objectContaining({ sessionId: grandKnown, model: "gpt-6.3-astra", channel: "openai" }),
    expect.objectContaining({ sessionId: grandUnknown, model: null, channel: "openai" }),
  ]);
});

it("keeps stable Codex usage identity across restore", async () => {
  const { usage, result } = await fixture("codex", "session-lifecycle");
  expect(result.sessions).toHaveLength(2);
  // Codex re-emits the prior turn's tokenUsage checkpoint upon thread/resume after restart.
  const counts = new Map<string, number>();
  for (const row of usage) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  const redeliveredId = [...counts.entries()].find(([, count]) => count > 1)?.[0];
  expect(redeliveredId).toBeDefined();
  const pair = usage.filter((row) => row.id === redeliveredId);
  expect(pair).toHaveLength(2);
  expect(pair[1]).toMatchObject({
    id: pair[0].id,
    source: pair[0].source,
    sessionId: pair[0].sessionId,
    turnId: pair[0].turnId,
    input: pair[0].input,
    cacheRead: pair[0].cacheRead,
    cacheWrite: pair[0].cacheWrite,
    output: pair[0].output,
  });

  const baseDir = mkdtempSync(join(tmpdir(), "yaat-codex-usage-"));
  try {
    for (const row of usage) recordUsage(baseDir, row);
    const stored = queryUsage(baseDir);
    expect(stored).toHaveLength(counts.size);
    expect(stored.filter((row) => row.id === redeliveredId)).toEqual([pair[0]]);
  } finally {
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});
