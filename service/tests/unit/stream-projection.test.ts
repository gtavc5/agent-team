import { expect, it } from "vitest";
import type { StreamEvent, SubAgentInfo } from "../../src/session/types";
import { projectSubagentEvent } from "../../src/workspace/stream-projection";
import { summarizeMessage, toWireMessage, toWireStreamEvent } from "../../src/workspace/summary";
import type { Message } from "../../src/workspace/types";
import { splitEvents } from "../../../webview/src/chat/events";
import type { Message as ClientMessage } from "../../../webview/src/domain/client";
import { applyEventsToMessage } from "../../../webview/src/state/stream";

function reply(...events: StreamEvent[]): Message {
  return {
    id: "reply",
    kind: "agent",
    agentId: "a",
    content: "",
    timestamp: 1,
    status: "done",
    events,
  };
}

function child(kind: StreamEvent["kind"], fields: Partial<SubAgentInfo> = {}): StreamEvent {
  return { kind, content: "", subagent: { taskId: "child", description: "", ...fields } };
}

function projectLiveReply(stored: Message) {
  let live: ClientMessage = toWireMessage(stored);
  return {
    apply(event: StreamEvent) {
      const projected = projectSubagentEvent(stored, event)!;
      live = applyEventsToMessage(live, [toWireStreamEvent(projected, stored)]);
    },
    views: () => [live, summarizeMessage(stored)],
  };
}

it.each(["Start", ""])(
  "keeps start description %j or falls back to progress on live and reconnect",
  (description) => {
    const stored = reply(child("subagent_start", { description, status: "running" }));
    const stream = projectLiveReply(stored);
    stream.apply(
      child("subagent_progress", { description: "Progress", lastTool: "Bash", eventCount: 2 }),
    );
    stream.apply(
      child("subagent_enrichment", { lastTool: "Read", eventCount: 5, cancellable: true }),
    );
    for (const view of [stored, ...stream.views()]) {
      expect(view.events?.[0].subagent?.cancellable).toBe(true);
    }
    stream.apply(child("subagent_enrichment", { cancellable: false }));
    stream.apply(child("subagent_done", { status: "completed" }));

    for (const view of [stored, ...stream.views()]) {
      expect(view.events?.map((e) => e.kind)).toEqual(["subagent_start", "subagent_done"]);
      const expected = {
        description: description || "Progress",
        lastTool: "Read",
        eventCount: 5,
        cancellable: false,
        transcriptRevision: 3,
      };
      expect(view.events?.[0].subagent).toMatchObject(expected);
      expect(splitEvents(view.events!).subagents[0].subagent).toMatchObject(expected);
    }
  },
);

it.each(["running", "queued"] as const)(
  "keeps usage and clears only %s status on sparse done across live and reconnect",
  (status) => {
    const usage = { toolUses: 2, durationMs: 100 };
    const stored = reply(child("subagent_start", { status, usage }));
    const stream = projectLiveReply(stored);
    stream.apply(child("subagent_done"));
    for (const { events } of [stored, ...stream.views()]) {
      const [card] = splitEvents(events!).subagents;
      expect(card.kind).toBe("subagent_done");
      for (const row of [events![0], card]) {
        expect(row.subagent).toMatchObject({ usage });
        expect(row.subagent).not.toHaveProperty("status");
      }
    }

    stream.apply(child("subagent_done", { status: "completed" }));
    stream.apply(child("subagent_done"));
    for (const { events } of [stored, ...stream.views()]) {
      for (const row of [events![0], splitEvents(events!).subagents[0]]) {
        expect(row.subagent).toMatchObject({ status: "completed", usage });
      }
    }
  },
);

it.each(["queued", "completed"] as const)(
  "preserves usage when a nested %s start receives sparse done",
  (status) => {
    const usage = { toolUses: 2, durationMs: 100 };
    const root = reply({
      kind: "subagent_start",
      content: "",
      subagent: {
        taskId: "root",
        description: "Parent",
        events: [child("subagent_start", { status, usage })],
      },
    });
    projectSubagentEvent(root, {
      kind: "subagent_progress",
      content: "",
      subagent: { taskId: "root", description: "", _innerEvent: child("subagent_done") },
    });
    const trace = root.events![0].subagent!.events!;
    expect(trace.map((e) => e.kind)).toEqual(["subagent_start", "subagent_done"]);
    expect(trace[0].subagent).toMatchObject({ usage });
    if (status === "queued") expect(trace[0].subagent).not.toHaveProperty("status");
    else expect(trace[0].subagent?.status).toBe("completed");
  },
);

it("keeps unmatched events without a task id separate from older rows without one", () => {
  const start: StreamEvent = { kind: "subagent_start", content: "", contentOffset: 0 };
  const progress: StreamEvent = { kind: "subagent_progress", content: "" };
  const done: StreamEvent = { kind: "subagent_done", content: "" };
  const stored = reply(start, progress);
  expect(projectSubagentEvent(stored, done)).toBe(done);
  expect(stored.events).toStrictEqual([start, progress, done]);
  expect(applyEventsToMessage(toWireMessage(reply(start)), [done]).events).toStrictEqual([
    start,
    done,
  ]);
});
