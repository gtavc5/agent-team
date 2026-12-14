// @vitest-environment node
import { it, expect, vi } from "vitest";
import type { ServerWsMessage } from "../../shared/ws-protocol";
import { buildFrames, cancelDemoSubagent, DEMO_WS_ID } from "../src/dev/replayFixture";
import { startReplay } from "../src/dev/replay";
import type { StreamEvent } from "../src/domain/client";

it("keeps Demo stream events attached to announced messages and preceding tool or child starts", () => {
  const frames = buildFrames();
  const created = frames.findIndex((f) => f.type === "workspace_created");
  expect(frames[created]?.workspace).toMatchObject({ id: DEMO_WS_ID });
  const streams = frames.filter((f) => f.type === "stream_event");
  expect(streams.length).toBeGreaterThan(0);
  const ids = new Set(streams.map((f) => f.messageId as string));
  let nestedStarts = 0;
  const statuses = new Set<string>();
  for (const id of ids) {
    const announced = frames.findIndex(
      (f) => f.type === "new_message" && (f.message as { id: string }).id === id,
    );
    const first = frames.findIndex((f) => f.type === "stream_event" && f.messageId === id);
    expect(announced).toBeGreaterThan(created);
    expect(announced).toBeLessThan(first);
    const events = streams.filter((f) => f.messageId === id).map((f) => f.event as StreamEvent);
    const tools = new Set<string>();
    const tasks = new Map<string, string>();
    for (const outer of events) {
      const inner = (outer.subagent as { _innerEvent?: StreamEvent } | undefined)?._innerEvent;
      if (inner?.kind === "subagent_start") nestedStarts++;
      for (const { kind, toolUseId, subagent } of inner ? [outer, inner] : [outer]) {
        if (kind === "tool_use" && toolUseId) tools.add(toolUseId);
        if (kind === "tool_result" && toolUseId) expect(tools.has(toolUseId), toolUseId).toBe(true);
        if (!subagent?.taskId) continue;
        const { taskId, status } = subagent;
        if (kind === "subagent_start") tasks.set(taskId, "running");
        if (kind === "subagent_progress" || kind === "subagent_done") {
          expect(tasks.has(taskId), `${kind} ${taskId}`).toBe(true);
          if (kind === "subagent_done" && status) tasks.set(taskId, status);
        }
      }
    }
    for (const status of tasks.values()) statuses.add(status);
    const final = frames.find((f) => f.type === "message_done" && f.messageId === id);
    if (!final) continue; // The Demo intentionally shows in-flight turns as well.
    const content = final.content as string;
    const text = events
      .filter((e) => e.kind === "text_delta")
      .map((e) => e.content)
      .join("");
    expect(content.startsWith(text), `${id} final text`).toBe(true);
    for (const { contentOffset } of events) {
      if (contentOffset != null) expect(contentOffset).toBeLessThanOrEqual(content.length);
    }
  }
  expect(statuses).toEqual(new Set(["running", "completed", "failed", "stopped"]));
  expect(nestedStarts).toBeGreaterThan(0);
});

it("cancels the chosen Demo task with a stopped stream event", () => {
  const dispatch = vi.fn<(frame: ServerWsMessage) => void>();
  cancelDemoSubagent(dispatch, "demo-sa-run");
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0][0]).toMatchObject({
    type: "stream_event",
    workspaceId: DEMO_WS_ID,
    event: { kind: "subagent_done", subagent: { taskId: "demo-sa-run", status: "stopped" } },
  });
});

it("replays server logs with skipped unhandled frames and completes every announced message", async () => {
  const log = [
    { timestamp: 1, messageId: "m1", event: { kind: "text_delta", content: "hi" } },
    { timestamp: 2, agentId: "a", unhandled: { type: "system", subtype: "x" } },
    { timestamp: 3, messageId: "m1", event: { kind: "text_delta", content: " there" } },
    { timestamp: 4, messageId: "m2", event: { kind: "text_delta", content: "next" } },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
  vi.stubGlobal("window", { location: { search: "" } });
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(log)));
  const frames: ServerWsMessage[] = [];
  try {
    await startReplay((f) => frames.push(f));
    const announced = frames.filter((f) => f.type === "new_message");
    expect(announced.map((f) => f.message.id)).toEqual(["m1", "m2"]);
    expect(frames.filter((f) => f.type === "stream_event").map((f) => f.event)).toMatchObject([
      { content: "hi" },
      { content: " there" },
      { content: "next" },
    ]);
    expect(
      frames.filter((f) => f.type === "message_done").map((f) => [f.messageId, f.content]),
    ).toEqual([
      ["m1", "hi there"],
      ["m2", "next"],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
