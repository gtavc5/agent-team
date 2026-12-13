import { replyWorkflowPresentation } from "../../../shared/reply-workflow";
import { isBackgroundToolActivity } from "../../../shared/stream-events";
import { type StreamEvent } from "../domain/client";

import type { TimelineEvent } from "./events";

type Segment = { text: string; events: TimelineEvent[] };

export function messageSegments(body: string, detailEvents: StreamEvent[], streaming: boolean) {
  // Interleaved segments, using contentOffset to split msg.content. One
  // layout whatever has arrived so far: switching shapes when the first text
  // lands would remount the step boxes and fold whatever the reader opened.
  const segments: Segment[] = [];
  const { scripts, prose } = replyWorkflowPresentation(body, detailEvents, streaming);
  // A thinking block that starts now lands at the current end of the text:
  // with the last events if no text followed them.
  let joinsLastEvents = false;
  if (detailEvents.length === 0 && body) {
    segments.push({ text: prose(), events: [] });
  } else if (detailEvents.length > 0) {
    // Events without an offset (older logs, error events) belong after all
    // the text rather than nowhere; subagent lifecycle events always sit
    // with their subagent_start so a task never splits across segments.
    const startOffsets = new Map<string, number>();
    for (const e of detailEvents) {
      if (e.kind === "subagent_start" && e.subagent?.taskId && e.contentOffset != null) {
        startOffsets.set(e.subagent.taskId, e.contentOffset);
      }
    }
    // Older logs carry no offsets at all: those events all happened before
    // the answer, so they go first, not after it. Within newer logs an event
    // without one (errors, some notices) sits with the event before it.
    const resolved = new Map<StreamEvent, number>();
    let last = 0;
    for (const e of detailEvents) {
      const taskId = e.subagent?.taskId;
      last = e.contentOffset ?? last;
      resolved.set(e, (taskId ? startOffsets.get(taskId) : undefined) ?? last);
    }
    // ACP reports background tool activity as thinking while the same Markdown block streams.
    // Keep it with the next step boundary (or the tail), preserving event order and Markdown.
    let boundary = body.length;
    for (let i = detailEvents.length - 1; i >= 0; i--) {
      const event = detailEvents[i];
      const offset = resolved.get(event)!;
      if (offset > 0 && isBackgroundToolActivity(event))
        resolved.set(event, Math.max(offset, boundary));
      else if (!(
        event.subagent?.taskId &&
        startOffsets.has(event.subagent.taskId) &&
        event.kind !== "subagent_start"
      ))
        boundary = offset;
    }
    const offsetOf = (e: StreamEvent): number => resolved.get(e) ?? 0;
    const uniqueOffsets = [...new Set(detailEvents.map(offsetOf))].sort((a, b) => a - b);

    let prevOff = 0;
    for (const off of uniqueOffsets) {
      const text = prose(prevOff, off).trim();
      const evtsAtOff = detailEvents
        .filter((e) => offsetOf(e) === off)
        .map((e) => {
          const workflowScript = scripts.get(e);
          return workflowScript ? { ...e, workflowScript } : e;
        });
      segments.push({ text, events: evtsAtOff });
      prevOff = off;
    }
    const trailing = prose(prevOff).trim();
    if (trailing || streaming) {
      segments.push({ text: trailing, events: [] });
    }
    joinsLastEvents = body.length === prevOff;
  }

  let tailAt = -1;
  if (streaming) {
    if (segments.length === 0) segments.push({ text: "", events: [] });
    tailAt = joinsLastEvents ? segments.length - 2 : segments.length - 1;
  }
  return { segments, tailAt, prose: prose() };
}
