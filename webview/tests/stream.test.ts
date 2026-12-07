// @vitest-environment node
import { LIVE_THINKING_MAX_CHARS } from "../../shared/stream-events";
import { StreamProjection } from "../../shared/stream-projection";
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

describe("stream projection", () => {
  it("copies the events array only once without mutating prior rows or their subagent data", () => {
    const start = subagentEvent("subagent_start", "child", { status: "running" });
    Object.freeze(start.subagent);
    Object.freeze(start);
    const events = Object.freeze([start]);
    const projection = new StreamProjection({ content: "", events });
    expect(projection.events).toBe(events);

    projection.fold(subagentEvent("subagent_done", "child", { status: "completed" }));
    const draft = projection.events;
    expect(draft).not.toBe(events);
    projection.fold(traceSummary("child", 1, 1));
    expect(projection.events).toBe(draft);
    expect(projection.changes()?.events).toBe(draft);
    expect(draft[0].subagent).toMatchObject({ status: "completed", eventCount: 1 });
    expect(events).toStrictEqual([subagentEvent("subagent_start", "child", { status: "running" })]);
  });

  it("updates retries in place at the original offset and adds a fresh banner after output", () => {
    const retry = ev("retry", { content: "Retry 1", contentOffset: 3 });
    const update = ev("retry", { content: "Retry 2", contentOffset: 9 });
    const waiting = applyEventsToMessage(msg({ events: [retry] }), [update]);
    expect(waiting.events).toEqual([{ ...update, contentOffset: 3 }]);

    const next = ev("retry", { content: "Retry 3", contentOffset: 5 });
    const out = applyEventsToMessage(waiting, [ev("text_delta", { content: "ok" }), next]);
    expect(out).toMatchObject({ content: "ok", events: [next] });
  });

  it("attaches tool results to their calls and keeps an unmatched result", () => {
    const call = ev("tool_use", { toolUseId: "t" });
    const orphan = ev("tool_result", { toolUseId: "missing", content: "orphan" });
    const out = applyEventsToMessage(msg({ events: [call] }), [
      ev("tool_result", { toolUseId: "t", isError: true, isMarkdown: true, durationMs: 10 }),
      ev("tool_result", { toolUseId: "t", content: "updated" }),
      orphan,
    ]);
    expect(out.events).toEqual([
      {
        ...call,
        toolResult: "updated",
        toolResultIsError: true,
        toolResultIsMarkdown: true,
        durationMs: 10,
      },
      orphan,
    ]);
  });

  it("applies a thinking token count only to the latest thinking block", () => {
    const older = ev("thinking");
    const latest = ev("thinking", { durationMs: 900 });
    const out = applyEventsToMessage(msg({ events: [older, latest] }), [
      ev("thinking_tokens", { tokens: 42 }),
    ]);
    expect(out.events).toEqual([older, { ...latest, tokens: 42 }]);
  });

  it("merges sparse lifecycle fields without losing reported zero counts", () => {
    const start = subagentEvent("subagent_start", "child", {
      description: "Audit",
      agentType: "Explore",
    });
    const progress = subagentEvent("subagent_progress", "child", {
      model: "opus",
      effort: "high",
      eventCount: 9,
      durationMs: 6000,
    });
    const done = subagentEvent("subagent_done", "child", { status: "completed", eventCount: 0 });
    const events = [start, progress, done];
    const out = applyEventsToMessage(msg(), events);
    const expected = {
      description: "Audit",
      agentType: "Explore",
      status: "completed",
      model: "opus",
      effort: "high",
      durationMs: 6000,
      eventCount: 0,
    };
    expect(out.events?.map((e) => e.kind)).toEqual(["subagent_start", "subagent_done"]);
    expect(out.events?.[0].subagent).toMatchObject(expected);
    expect(splitEvents(events).subagents[0].subagent).toMatchObject(expected);
  });

  it("ignores older enrichment revisions", () => {
    const start = subagentEvent("subagent_start", "child", { status: "running" });
    const out = applyEventsToMessage(msg({ events: [start] }), [
      traceSummary("child", 50, 7),
      traceSummary("child", 2, 6),
    ]);
    expect(out.events?.[0].subagent).toStrictEqual({
      ...start.subagent,
      eventCount: 50,
      transcriptRevision: 7,
      lastTool: "Read",
    });
  });

  it("retains the original message and array when nothing applies and scans delta batches once", () => {
    const m = msg({
      events: [
        ev("thinking", { tokens: 42 }),
        ev("tool_use", { toolUseId: "t", toolResult: "A" }),
        subagentEvent("subagent_start", "child", { transcriptRevision: 7 }),
      ],
    });
    const noops = [
      ev("text_delta"),
      ev("thinking_tokens", { tokens: 99 }),
      traceSummary("child", 2, 6),
      traceSummary("missing", 50, 8),
    ];
    expect(applyEventsToMessage(m, [])).toBe(m);
    expect(applyEventsToMessage(m, noops)).toBe(m);
    expect(applyEventsToMessage(m, [ev("retry", { content: "retrying" }), ev("retry")])).toBe(m);
    expect(
      applyEventsToMessage(m, [
        ev("tool_result", { toolUseId: "t", content: "B" }),
        ev("tool_result", { toolUseId: "t", content: "A" }),
      ]),
    ).toBe(m);
    const findSpy = vi.spyOn(m.events!, "findIndex");
    const deltas = Array.from({ length: 64 }, () => ev("text_delta", { content: "x" }));
    const streamed = applyEventsToMessage(m, deltas);
    expect(streamed.events).toBe(m.events);
    expect(findSpy).toHaveBeenCalledTimes(1);
    findSpy.mockRestore();
  });

  it("clears retry on terminal, empty-retry or thinking frames and folds compact context", () => {
    const retry = ev("retry", { content: "Retry", contentOffset: 0 });
    for (const kind of ["retry", "error", "result", "thinking_delta"]) {
      const frame = ev(kind);
      const out = applyEventsToMessage(msg({ events: [retry] }), [frame]);
      expect(out.events).toEqual(kind === "error" || kind === "result" ? [frame] : []);
    }
    const mixed = applyEventsToMessage(msg(), [
      ev("text_delta", { content: "a" }),
      retry,
      ev("text_delta", { content: "b" }),
    ]);
    expect(mixed).toMatchObject({ content: "ab", events: [] });
    const estimate = { window: 1_048_576, tokens: 40_000, estimated: true } as const;
    const compact = (context?: Message["context"]) => ev("compact", { context });
    expect(applyEventsToMessage(msg(), [compact(estimate), compact()]).context).toBe(estimate);
    expect(applyEventsToMessage(msg(), [compact(estimate), compact(null)]).context).toBeNull();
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
    // Server snapshot with liveThinking supersedes a stale client prefix collected before disconnect.
    const fresher = msg({
      detail: "summary",
      liveThinking: "so far\n[Antigravity tool: read_file]",
      liveThinkingSince: 1_000,
    });
    expect(mergeLatestPage([cur], [fresher])[0]).toMatchObject({
      liveThinking: "so far\n[Antigravity tool: read_file]",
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

  it("bounds liveThinking identically across continuous streaming and snapshot reconnect", () => {
    const first = ev("thinking_delta", {
      content: "x".repeat(LIVE_THINKING_MAX_CHARS + 50),
      startedAt: 1_000,
    });
    const second = ev("thinking_delta", {
      content: "\n[Antigravity tool: bash]",
      startedAt: 1_000,
    });
    const continuous = applyEventsToMessage(msg(), [first, second]);
    expect(continuous.liveThinking!.length).toBeLessThanOrEqual(LIVE_THINKING_MAX_CHARS);
    expect(continuous.liveThinking!.startsWith("…")).toBe(true);
    expect(continuous.liveThinking!.endsWith("\n[Antigravity tool: bash]")).toBe(true);

    // Reconnect mid-stream from the server snapshot after `first`, then receive `second` live.
    const mid = applyEventsToMessage(msg(), [first]);
    const snapshot = msg({
      detail: "summary",
      liveThinking: mid.liveThinking,
      liveThinkingSince: 1_000,
    });
    const reconnected = applyEventsToMessage(mergeLatestPage([], [snapshot])[0], [second]);
    expect(reconnected.liveThinking).toBe(continuous.liveThinking);
    expect(reconnected.liveThinkingSince).toBe(continuous.liveThinkingSince);
  });
});
