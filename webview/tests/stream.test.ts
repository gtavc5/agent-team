// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  applyEventsToMessage,
  applyStreamBatch,
  mergeLatestPage,
  downgradedMessageIds,
  toolNameOf,
  toolSummary,
} from "../src/state/stream";
import { Message, StreamEvent } from "../src/domain/client";
import {
  INACTIVE_TRANSCRIPT_BUDGET,
  inactiveTranscriptBytes,
  retainInactiveTranscripts,
} from "../src/state/transcriptRetention";
import { splitEvents } from "../src/chat/events";
import { message, streamEvent as ev, subagentEvent, workspace } from "./helpers/fixtures";

const msg = (over: Partial<Message> = {}) =>
  message("m1", { timestamp: 0, status: "streaming", events: [], ...over });

const settled = (id: string, timestamp: number, fields: Partial<Message> = {}) =>
  msg({ id, timestamp, status: "done", ...fields });

const traceSummary = (taskId: string, eventCount: number, transcriptRevision: number) =>
  subagentEvent("subagent_enrichment", taskId, {
    eventCount,
    transcriptRevision,
    lastTool: "Read",
  });

describe("applyEventsToMessage", () => {
  it("folds sparse lifecycle metadata identically for live and timeline cards", () => {
    const start = subagentEvent("subagent_start", "child", {
      description: "Audit",
      agentType: "Explore",
      status: "running",
      eventCount: 5,
    });
    const progress = subagentEvent("subagent_progress", "child", {
      model: "opus",
      effort: "high",
      eventCount: 9,
      lastTool: "Read",
    });
    const done = subagentEvent("subagent_done", "child", { status: "completed", eventCount: 0 });
    const timed = { ...done, subagent: { ...done.subagent!, durationMs: 6000 } };
    expect(applyEventsToMessage(msg(), [start, timed, done]).events?.[0].subagent?.durationMs).toBe(
      6000,
    );
    const loaded = [start, progress];
    const live = applyEventsToMessage(msg({ events: loaded }), [done]);
    const expected = {
      taskId: "child",
      description: "Audit",
      agentType: "Explore",
      model: "opus",
      effort: "high",
      lastTool: "Read",
      eventCount: 0,
      status: "completed",
    };
    expect(live.events!.map((e) => e.kind)).toEqual(["subagent_start", "subagent_done"]);
    expect(live.events![0].subagent).toMatchObject(expected);
    expect(splitEvents([...loaded, done]).subagents[0].subagent).toMatchObject(expected);
    expect(start.subagent).toMatchObject({ status: "running", eventCount: 5 });
    expect(start.subagent).not.toHaveProperty("model");
  });

  it("attaches a failed result to its matching tool call and retains an unmatched result", () => {
    const out = applyEventsToMessage(msg({ events: [ev("tool_use", { toolUseId: "t1" })] }), [
      ev("tool_result", {
        toolUseId: "t1",
        content: "No such session",
        isMarkdown: true,
        isError: true,
      }),
      ev("tool_result", { toolUseId: "missing", content: "orphan" }),
    ]);
    expect(out.events).toMatchObject([
      {
        kind: "tool_use",
        toolUseId: "t1",
        toolResult: "No such session",
        toolResultIsMarkdown: true,
        toolResultIsError: true,
      },
      { kind: "tool_result", content: "orphan" },
    ]);
  });

  it("keeps one retry event per message, preserving its position", () => {
    const first = applyEventsToMessage(msg(), [
      ev("retry", { content: "retry 1/10", contentOffset: 3 }),
      ev("notice", { content: "fyi" }),
    ]);
    const second = applyEventsToMessage(first, [ev("retry", { content: "retry 2/10" })]);
    expect(second.events!.map((e) => [e.kind, e.content, e.contentOffset])).toEqual([
      ["retry", "retry 2/10", 3],
      ["notice", "fyi", undefined],
    ]);
  });

  it("clears retry on recovery and applies batched retry and progress in wire order", () => {
    const retry = ev("retry", { content: "Retry 1", contentOffset: 0 });
    const next = ev("retry", { content: "Retry 2", contentOffset: 2 });
    const run = (...events: StreamEvent[]) => applyEventsToMessage(msg(), events).events;
    expect(run(retry, ev("retry"))).toEqual([]);
    expect(run(retry, ev("error", { content: "failed" }))).toMatchObject([{ kind: "error" }]);
    expect(run(retry, ev("text_delta", { content: "ok" }), next)).toEqual([next]);
    expect(run(retry, ev("thinking_delta", { content: "thinking" }))).toEqual([]);
  });

  it("applies absolute progress and revision without attaching a trace or mutating the original card", () => {
    const start = subagentEvent("subagent_start", "task", {
      description: "Audit",
      status: "running",
      eventCount: 1,
    });
    const input = msg({ events: [start] });
    const out = applyEventsToMessage(input, [
      traceSummary("task", 50, 7),
      traceSummary("task", 2, 6),
    ]);
    expect(start.subagent!.eventCount).toBe(1);
    expect(out.events).toHaveLength(1);
    expect(out.events![0].subagent).toMatchObject({
      eventCount: 50,
      transcriptRevision: 7,
      lastTool: "Read",
    });
    expect(out.events![0].subagent).not.toHaveProperty("events");
  });

  it("returns the same message object when nothing applies", () => {
    const m = msg();
    expect(applyEventsToMessage(m, [])).toBe(m);
    // A batch of deltas that change nothing must not defeat memo either.
    expect(applyEventsToMessage(m, [ev("text_delta", { content: "" })])).toBe(m);
  });
});

describe("applyStreamBatch", () => {
  it("applies per-message deltas in order and scopes late child events by workspace and owner", () => {
    const card = subagentEvent("subagent_start", "child", { status: "running" });
    const owner = settled("owner", 0, { events: [card] });
    const reply = msg({ events: [card] });
    const ws = { id: "A", messages: [owner, reply] };
    const other = { id: "B", messages: [owner] };
    const [live, untouched] = applyStreamBatch(
      [ws, other],
      [
        { wsId: "A", messageId: reply.id, event: ev("text_delta", { content: "a" }) },
        {
          wsId: "A",
          messageId: owner.id,
          event: subagentEvent("subagent_done", "child", { status: "completed" }),
        },
        { wsId: "A", messageId: reply.id, event: ev("text_delta", { content: "b" }) },
      ],
    );
    expect(live.messages[0].status).toBe("done");
    expect(splitEvents(live.messages[0].events!).subagents[0].subagent?.status).toBe("completed");
    expect(live.messages[1].content).toBe("ab");
    expect(live.messages[1].events).toEqual([card]);
    expect(card.subagent!.status).toBe("running");
    expect(untouched).toBe(other);
    expect(untouched.messages[0]).toBe(owner);
  });
});

it.each([
  [ev("tool_use", { toolName: "Bash", content: "**Read**\n```bash\nls\n```" }), "Bash", ""],
  [ev("tool_use", { content: "**Read** `a.ts`" }), "Read", "a.ts"],
  [ev("tool_use"), null, ""],
])("extracts tool name and inline summary from %j", (event, name, summary) => {
  expect(toolNameOf(event)).toBe(name);
  expect(toolSummary(event)).toBe(summary);
});

describe("mergeLatestPage", () => {
  it("takes an authoritative late error without unloading a matching expanded result", () => {
    const call = ev("tool_use", { toolUseId: "t1", toolResult: "ok" });
    const expanded = settled("m1", 1, { events: [call] });
    const summary = (result: Partial<StreamEvent>) =>
      settled("m1", 1, {
        detail: "summary",
        events: [ev("tool_use", { toolUseId: "t1", ...result })],
      });
    expect(mergeLatestPage([expanded], [summary({ resultLength: 2 })])).toEqual([expanded]);
    const failed = summary({ toolResult: "No session", resultLength: 10, toolResultIsError: true });
    expect(mergeLatestPage([expanded], [failed])).toEqual([failed]);
  });

  it("preserves older and tied history, replaces the live row and removes stale queue entries", () => {
    const done = settled("m1", 1, { content: "finished while away" });
    const out = mergeLatestPage(
      [
        settled("old", 0),
        settled("tie", 1),
        msg({ id: "m1", timestamp: 1 }),
        msg({ id: "gone", timestamp: 2, status: "queued" }),
      ],
      [done, msg({ id: "m3", timestamp: 3 })],
    );
    expect(out.map((m) => m.id)).toEqual(["old", "tie", "m1", "m3"]);
    expect(out[2]).toMatchObject({ status: "done", content: "finished while away" });
  });
  it("keeps full bodies the user already expanded when nothing changed", () => {
    const full = [ev("thinking", { content: "long body" })];
    const cur = settled("m1", 1, { events: full });
    const summary = settled("m1", 1, {
      events: [ev("thinking", { contentLength: 9 })],
      detail: "summary",
    });
    const out = mergeLatestPage([cur], [summary]);
    expect(out[0].events).toBe(full);
    expect(out[0].detail).toBeUndefined();
  });

  it("an empty newest page means the workspace has no messages", () => {
    expect(mergeLatestPage([msg()], [])).toEqual([]);
  });

  it("keeps a live thinking block across a resync while both sides still stream", () => {
    const cur = msg({ liveThinking: "so far", liveThinkingSince: 1_000 });
    const next = msg({ detail: "summary", liveThinkingSince: 1_000 });
    expect(mergeLatestPage([cur], [next])[0]).toMatchObject({
      liveThinking: "so far",
      liveThinkingSince: 1_000,
    });
    const afterPause = { ...next, liveThinkingSince: undefined, waitingSince: 2_000 };
    expect(mergeLatestPage([cur], [afterPause])[0]).toEqual(afterPause);
    const newBlock = { ...next, liveThinkingSince: 3_000 };
    expect(mergeLatestPage([cur], [newBlock])[0]).toEqual(newBlock);
    expect(
      applyEventsToMessage(newBlock, [ev("thinking_delta", { content: "tail", startedAt: 3_000 })]),
    ).toMatchObject({ liveThinking: "tail", liveThinkingSince: 3_000 });
    const done = msg({ status: "done" });
    expect(mergeLatestPage([cur], [done])[0].liveThinking).toBeUndefined();
  });

  it("discards a non-overlapping tail instead of creating a history gap", () => {
    const incoming = [settled("m6", 6), settled("m7", 7)];
    expect(mergeLatestPage([settled("m3", 3), incoming[1]], incoming)).toEqual(incoming);
  });

  it("takes the snapshot's terminal child card on its already settled owner", () => {
    const card = (status: "running" | "completed") =>
      subagentEvent("subagent_start", "child", { status, eventCount: 1 });
    const owner = settled("m1", 1, { events: [card("running")] });
    const incoming = { ...owner, detail: "summary" as const, events: [card("completed")] };
    const merged = mergeLatestPage([owner], [incoming]);
    expect(merged).toEqual([incoming]);
    expect(downgradedMessageIds([owner], merged)).toEqual([owner.id]);
  });
  it("replaces a trace summary on reconnect even when only the revision changed", () => {
    const at = (revision: number) =>
      msg({
        status: "done",
        events: [
          subagentEvent("subagent_start", "T", {
            description: "Audit",
            eventCount: 25,
            transcriptRevision: revision,
          }),
        ],
      });
    const newer = { ...at(2), detail: "summary" as const };
    expect(mergeLatestPage([at(1)], [newer])[0]).toEqual(newer);
  });
});

it(
  "charges UTF-8 inactive prefixes by read order without splitting the protected suffix",
  { tags: ["history-stress"] },
  () => {
    expect(INACTIVE_TRANSCRIPT_BUDGET).toBe(1_048_576);
    const half = "界".repeat(180_000);
    const floor = [
      settled("tie", 1),
      settled("prompt", 1, { kind: "user" }),
      settled("queued", 2, { kind: "user", status: "queued", queuedFor: "a", steering: true }),
      settled("live", 3, { status: "streaming", replyTo: "prompt" }),
      settled("last", 4, { content: half.repeat(2) }),
    ];
    const ws = (id: string, messages: Message[]) =>
      workspace(id, {
        project: "p",
        hostId: "h",
        cwd: "/",
        createdAt: 0,
        messages,
        messagesLoaded: true,
      });
    const prefix = [settled("older-note", -1), settled("prefix", 0, { content: half })];
    const older = {
      ...ws("older", [...prefix, ...floor]),
      loadingOlder: true,
      queued: true,
    };
    const recent = ws("recent", [
      settled("nested", 0, { events: [ev("thinking", { content: half })] }),
    ]);
    const active = ws("active", [settled("large", 0, { content: half.repeat(2) })]);
    const order = [active.id, older.id, recent.id];
    const stored = [recent, active, older]; // Deliberately not in read order.
    const bytes = (rows: Message[]) => Buffer.byteLength(JSON.stringify(rows), "utf8");
    expect(inactiveTranscriptBytes(stored, active.id)).toBe(bytes(recent.messages) + bytes(prefix));
    expect(retainInactiveTranscripts([recent, active], active.id, order)).toEqual([recent, active]);
    expect(retainInactiveTranscripts(stored, active.id, order)).toEqual([
      recent,
      active,
      { ...older, messages: floor, hasMore: true, loadingOlder: false },
    ]);
  },
);

describe("thinking tokens", () => {
  it("land on the latest thinking block, and are not listed", () => {
    const m = msg({
      timestamp: 1,
      events: [
        { kind: "thinking", content: "Hm", durationMs: 900 },
        { kind: "tool_use", content: "Read /a", toolUseId: "t1" },
      ],
    });
    const next = applyEventsToMessage(m, [{ kind: "thinking_tokens", content: "", tokens: 42 }]);
    expect(next.events!.map((e) => [e.kind, e.tokens])).toEqual([
      ["thinking", 42],
      ["tool_use", undefined],
    ]);
  });
});

describe("live thinking", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const think = (content: string) => ev("thinking_delta", { content });

  it("resumes a missed start, keeps its timer through child progress, and restarts the next block", () => {
    vi.setSystemTime(1_000);
    const bg = subagentEvent("subagent_start", "bg", { status: "running" });
    const open = applyEventsToMessage(msg({ events: [bg] }), [think("First half. ")]);
    vi.setSystemTime(5_000);
    const resumed = applyEventsToMessage(open, [traceSummary("bg", 1, 1), think("Second half.")]);
    expect(resumed).toMatchObject({
      liveThinking: "First half. Second half.",
      liveThinkingSince: 1_000,
    });
    expect(resumed.events?.map((e) => e.kind)).toEqual(["subagent_start"]);
    expect(applyEventsToMessage(resumed, [think("")])).toMatchObject({
      liveThinking: "",
      liveThinkingSince: 5_000,
    });
  });

  it("ends a thinking block with only the returned final event, if any", () => {
    const open = applyEventsToMessage(msg(), [think("plan")]);
    const finished = ev("thinking", { content: "plan", durationMs: 1200 });
    for (const [end, events] of [
      [finished, [finished]],
      [ev("thinking_delta", { durationMs: 900 }), []],
    ] as const) {
      const out = applyEventsToMessage(open, [end]);
      expect(out.liveThinkingSince).toBeUndefined();
      expect(out.liveThinking).toBeUndefined();
      expect(out.events).toEqual(events);
    }
  });
  it("ends on reply text or a tool but keeps the next block in the same batch", () => {
    const text = ev("text_delta", { content: "b" });
    const read = ev("tool_use", { toolUseId: "t" });
    for (const end of [text, read]) {
      expect(applyEventsToMessage(msg(), [think("a"), end]).liveThinking).toBeUndefined();
    }
    expect(applyEventsToMessage(msg(), [text, read, think("next")])).toMatchObject({
      content: "b",
      liveThinking: "next",
      events: [read],
    });
  });

  it("sets context after compaction, preserves it on abort and honors a clear", () => {
    const estimate = { window: 1_048_576, tokens: 40_000, estimated: true } as const;
    const compacted = applyEventsToMessage(msg(), [ev("compact", { context: estimate })]);
    const aborted = applyEventsToMessage(compacted, [ev("compact")]);
    expect(compacted.context).toEqual(estimate);
    expect(aborted.context).toEqual(estimate);
    expect(applyEventsToMessage(aborted, [ev("compact", { context: null })]).context).toBeNull();
  });
});
