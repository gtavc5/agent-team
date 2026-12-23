import { useT } from "../ui/i18n/chat";
import { useEffect, useState } from "react";
import { type Message, type StreamEvent } from "../domain/client";
import { toolNameOf } from "../state/stream";
import { formatDuration } from "../ui/format";
import { hasOutstandingSubagents } from "./events";

import { chipLabelFor, isRunningTool } from "./toolPresentation";
function elapsedSeconds(now: number, since: number): number {
  return Math.max(0, Math.floor((now - since) / 1000));
}

function nextSecondAt(now: number, since: number): number {
  return since + (elapsedSeconds(now, since) + 1) * 1000;
}

// Schedule against the phase's start, not the previous phase's tick cadence.
function useRenderAt(at: number) {
  const [ticks, tick] = useState(0);
  // Re-arm even at the same deadline if the wall clock moved backward.
  useEffect(() => {
    if (!Number.isFinite(at)) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(0, at - Date.now()));
    return () => clearTimeout(timer);
  }, [at, ticks]);
}

export function useElapsed(since: number | undefined): number {
  const now = Date.now();
  useRenderAt(since == null ? Infinity : nextSecondAt(now, since));
  return since == null ? 0 : elapsedSeconds(now, since);
}

const CALL_SHOWN_AFTER_S = 3;

// A tool call still running or a subagent still working: the turn is not
// waiting on the model.
function workInFlight(events: StreamEvent[]): boolean {
  return events.some(isRunningTool) || hasOutstandingSubagents(events);
}

const WAIT_SHOWN_AFTER_S = 60;

export function TurnFooter({
  msg,
  activity,
  detailEvents,
  compacting,
}: {
  compacting?: boolean;
  msg: Message;
  activity?: string | null;
  detailEvents: StreamEvent[];
}) {
  const tr = useT();
  const now = Date.now();
  const thinkingLive = msg.liveThinkingSince != null;
  let call: StreamEvent | undefined;
  let waitElapsed: number | null = null;
  let tickAt = Infinity;
  if (!activity && !thinkingLive) {
    for (let i = detailEvents.length - 1; i >= 0; i--) {
      const e = detailEvents[i];
      if (!isRunningTool(e) || e.startedAt == null) continue;
      const showAt = e.startedAt + CALL_SHOWN_AFTER_S * 1000;
      if (showAt <= now) {
        call = e;
        break;
      }
      tickAt = Math.min(tickAt, showAt);
    }
    if (call?.startedAt != null) {
      tickAt = Math.min(tickAt, nextSecondAt(now, call.startedAt));
    } else if (
      !compacting &&
      msg.waitingSince != null &&
      !workInFlight(detailEvents) &&
      !detailEvents.some((e) => e.kind === "retry")
    ) {
      const elapsed = elapsedSeconds(now, msg.waitingSince);
      if (elapsed >= WAIT_SHOWN_AFTER_S) {
        waitElapsed = elapsed;
        tickAt = Math.min(tickAt, nextSecondAt(now, msg.waitingSince));
      } else {
        tickAt = Math.min(tickAt, msg.waitingSince + WAIT_SHOWN_AFTER_S * 1000);
      }
    }
  }
  useRenderAt(tickAt);

  if (!activity && !call && waitElapsed == null) return null;

  return (
    <div className="turn-footer">
      {activity ? (
        <span className="turn-activity">
          <span className="clip">{activity}</span>
        </span>
      ) : call ? (
        <span className="turn-activity">
          <span className="clip">{chipLabelFor(toolNameOf(call) ?? tr("toolFallback"))}</span>{" "}
          <span className="turn-activity-time">
            {formatDuration(elapsedSeconds(now, call.startedAt!) * 1000)}
          </span>
        </span>
      ) : (
        tr("quietEvents", { seconds: waitElapsed ?? 0 })
      )}
    </div>
  );
}
