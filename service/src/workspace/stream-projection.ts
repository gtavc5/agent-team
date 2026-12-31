import { appendLiveThinking } from "../../../shared/stream-events";
import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import {
  clearsRetry,
  executionFields,
  finishSubagentInfo,
  isTerminalSubagent,
  RETRY_PROGRESS_KINDS,
  StreamProjection,
  subagentEventFor,
  subagentSummaryFor,
  toolCallFor,
} from "../../../shared/stream-projection";
import { sessionCapabilities } from "../session/handle";
import type { StreamEvent, SubAgentInfo } from "../session/types";
import type { AgentEntry, Message } from "./types";

// Persisted events from older versions may lack fields the renderer
// indexes (content). Only detached tasks tracked by the session survive a restart.
export function normalizeEvents(events: StreamEvent[], activeTasks?: ReadonlySet<string>): void {
  for (const ev of events) {
    if (typeof ev.content !== "string") ev.content = "";
    delete ev.liveOutput;
    const sa = ev.subagent;
    if (!sa) continue;
    delete sa.liveText;
    if (
      !activeTasks?.has(sa.taskId) &&
      (isOutstandingSubagentStatus(sa.status) ||
        (ev.kind === "subagent_start" && sa.status == null))
    ) {
      sa.status = "stopped";
      // A running Pi card can carry a handoff summary and elapsed time even
      // when the process that held its controls did not survive the restart.
      if (sa.cancellable && sa.taskId.startsWith("pi:")) {
        sa.cancellable = false;
        sa.summary = "Stopped on restart.";
        delete sa.durationMs;
        if (sa.usage) delete sa.usage.durationMs;
      }
    }
    if (sa.events) normalizeEvents(sa.events, activeTasks);
  }
}

export function clearRetry(msg: Message, event: StreamEvent): boolean {
  if (!clearsRetry(event)) return false;
  const projection = new StreamProjection(msg);
  if (!projection.clearRetry()) return false;
  Object.assign(msg, projection.changes());
  return true;
}

function enrichSubagent(projection: StreamProjection<StreamEvent>, patch: SubAgentInfo) {
  const matches = projection.events.filter(subagentSummaryFor(patch.taskId));
  if (!matches.length) return;
  const owner = matches.find((e) => e.kind === "subagent_start") ?? matches[0];
  const transcriptRevision =
    1 + Math.max(...matches.map((e) => e.subagent!.transcriptRevision ?? 0));
  const { events, ...fields } = patch;
  const eventCount = events?.length ?? patch.eventCount;
  projection.enrichSubagent({ ...patch, transcriptRevision, eventCount }, (e) => ({
    ...(patch.prompt != null && { prompt: patch.prompt }),
    ...(events && { events: e === owner ? events : undefined }),
  }));
  return { ...fields, eventCount, transcriptRevision };
}

// Carriers can nest. Only the server has the child transcript to fold into.
function applyInnerEvent(
  events: StreamEvent[] | undefined,
  event: StreamEvent,
): StreamEvent[] | undefined {
  const projection = new StreamProjection<StreamEvent>({ content: "", events });
  const patch = event.subagent;
  if (event.kind === "subagent_enrichment") {
    if (!patch || !enrichSubagent(projection, patch)) return;
  } else if (
    event.kind === "tool_use" &&
    event.toolUseId &&
    events?.some(toolCallFor(event.toolUseId))
  ) {
    return;
  } else if (projection.attachToolResult(event)) {
    // A matched result advances the outer revision even if its fields are unchanged.
    return projection.changes()?.events ?? events;
  } else if (event.kind === "tool_progress" && event.toolUseId) {
    if (!projection.attachToolProgress(event)) return;
    return projection.changes()?.events;
  } else if (
    patch?.taskId &&
    (event.kind === "subagent_progress" || event.kind === "subagent_done")
  ) {
    if (event.kind === "subagent_progress" && patch._innerEvent) {
      const index = projection.events.findIndex(subagentEventFor("subagent_start", patch.taskId));
      const child = projection.events[index];
      if (!child) return;
      const nested = applyInnerEvent(child.subagent!.events, patch._innerEvent);
      if (!nested) return;
      projection.replace(index, { ...child, subagent: { ...child.subagent!, events: nested } });
    } else if (event.kind === "subagent_done") {
      finishTraceSubagent(projection, event, patch);
    } else {
      projection.storeSubagentProgress(event);
    }
  } else {
    projection.append(event);
  }
  return projection.changes()?.events;
}

function finishTraceSubagent(
  projection: StreamProjection<StreamEvent>,
  event: StreamEvent,
  patch: SubAgentInfo,
): void {
  const index = projection.events.findIndex(subagentEventFor("subagent_start", patch.taskId));
  const prev = projection.events[index]?.subagent;
  if (prev) {
    projection.updateSubagent(
      index,
      finishSubagentInfo(prev, patch, {
        ...executionFields(patch),
        ...(patch.cancellable != null && { cancellable: patch.cancellable }),
        summary: patch.summary,
        durationMs: patch.durationMs,
      }),
    );
  }
  projection.appendSubagentDone(event);
}

function finishReplySubagent(
  projection: StreamProjection<StreamEvent>,
  event: StreamEvent,
  startIndex: number,
): StreamEvent {
  const patch = event.subagent;
  if (!patch) {
    projection.appendSubagentDone(event);
    return event;
  }
  const started = projection.events[startIndex]?.subagent;
  const { events, ...summary } = patch;
  const transcriptRevision = (started?.transcriptRevision ?? patch.transcriptRevision ?? 0) + 1;
  if (started) {
    const fallback = projection.events.find(
      subagentEventFor("subagent_progress", patch.taskId),
    )?.subagent;
    projection.updateSubagent(
      startIndex,
      finishSubagentInfo(started, patch, {
        ...executionFields(patch),
        description: started.description || fallback?.description || patch.description,
        ...(patch.cancellable != null && { cancellable: patch.cancellable }),
        ...(patch.summary != null && { summary: patch.summary }),
        ...(patch.durationMs != null && { durationMs: patch.durationMs }),
        transcriptRevision,
        ...(events && { events, eventCount: events.length }),
      }),
    );
  }
  const terminal = {
    ...event,
    subagent: {
      ...summary,
      // An orphan terminal event owns its own detail.
      ...(!started && events && { events }),
      eventCount: (events ?? started?.events)?.length ?? started?.eventCount ?? patch.eventCount,
      transcriptRevision,
    },
  };
  projection.appendSubagentDone(terminal);
  return terminal;
}

export function projectSubagentEvent(msg: Message, event: StreamEvent): StreamEvent | undefined {
  const projection = new StreamProjection(msg);
  const patch = event.subagent;
  const taskId = patch?.taskId;
  const startIndex = projection.events.findIndex(subagentEventFor("subagent_start", taskId));
  const start = projection.events[startIndex];
  const started = start?.subagent;
  if (event.kind === "subagent_enrichment") {
    const subagent = patch && enrichSubagent(projection, patch);
    if (!subagent) return;
    event = { ...event, subagent };
  } else if (event.kind === "subagent_progress" && patch?._innerEvent) {
    // Without a start the carrier would make a phantom running card.
    if (!started) return;
    const inner = patch._innerEvent;
    const events = applyInnerEvent(started.events, inner);
    if (!events) return;
    const details = {
      transcriptRevision: (started.transcriptRevision ?? 0) + 1,
      eventCount: events.length,
      lastTool:
        (inner.kind === "tool_use"
          ? (inner.toolName ?? /^\*\*([^*]{1,80})\*\*/.exec(inner.content)?.[1])
          : undefined) || started.lastTool,
    };
    // Detached descendants can add detail after their parent settles.
    for (const kind of ["subagent_start", "subagent_done"]) {
      const index = projection.events.findIndex(subagentEventFor(kind, taskId));
      const row = projection.events[index];
      if (row?.subagent) {
        const next: SubAgentInfo = {
          ...row.subagent,
          ...details,
          ...(kind === "subagent_start" && { events }),
        };
        if (patch.liveText !== undefined) {
          if (patch.liveText) next.liveText = patch.liveText;
          else delete next.liveText;
        }
        projection.updateSubagent(index, next);
      }
    }
  } else if (event.kind === "subagent_progress" && patch?.liveText !== undefined) {
    if (!started || isTerminalSubagent(start)) return;
    if ((started.liveText ?? "") === patch.liveText) return;
    const next: SubAgentInfo = {
      ...started,
      transcriptRevision: (started.transcriptRevision ?? 0) + 1,
    };
    if (patch.liveText) next.liveText = patch.liveText;
    else delete next.liveText;
    projection.updateSubagent(startIndex, next);
  } else {
    if (start) event = { ...event, contentOffset: start.contentOffset };
    if (event.kind === "subagent_done") {
      event = finishReplySubagent(projection, event, startIndex);
    } else {
      if (started && start) {
        projection.updateSubagent(startIndex, {
          ...started,
          ...executionFields(patch),
          ...(patch?.cancellable != null && { cancellable: patch.cancellable }),
          ...(patch?.status != null && !isTerminalSubagent(start) && { status: patch.status }),
        });
      }
      projection.storeSubagentProgress(event);
    }
  }
  Object.assign(msg, projection.changes());
  return event;
}

export function findMessageEvent(
  messages: readonly Message[],
  matches: (event: StreamEvent) => boolean,
  agentId?: string,
): { message: Message; event: StreamEvent } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (agentId != null && message.agentId !== agentId) continue;
    const event = message.events?.find(matches);
    if (event) return { message, event };
  }
}

// An earlier reply may own a call when steering or a completed turn moved on.
// Returns `null` when a known summarized owner could not be hydrated so callers
// stop instead of misattributing the late result to a newer turn.
export function projectToolResult(
  messages: readonly Message[],
  event: StreamEvent,
  active?: Message,
  prepareOwner?: (owner: Message) => Message | undefined,
): Message | null | undefined {
  if (!event.toolUseId) return;
  const matches = toolCallFor(event.toolUseId);
  const found = active?.events?.some(matches)
    ? active
    : findMessageEvent(messages, matches)?.message;
  if (!found) return;
  const owner = found.detail === "summary" ? prepareOwner?.(found) : found;
  if (!owner || owner.detail === "summary") return null;
  const projection = new StreamProjection(owner);
  projection.attachToolResult(event);
  Object.assign(owner, projection.changes());
  return owner;
}

export function projectToolProgress(
  messages: readonly Message[],
  event: StreamEvent,
  active?: Message,
): Message | undefined {
  if (!event.toolUseId) return;
  const matches = toolCallFor(event.toolUseId);
  const owner = active?.events?.some(matches)
    ? active
    : findMessageEvent(messages, matches)?.message;
  if (!owner || owner.detail === "summary") return;
  const projection = new StreamProjection(owner);
  if (!projection.attachToolProgress(event)) return;
  Object.assign(owner, projection.changes());
  return owner;
}

// The recipient can differ from the active reply when a tool completed late.
export function projectReplyEvent(
  messages: readonly Message[],
  msg: Message,
  event: StreamEvent,
  prepareOwner?: (owner: Message) => Message | undefined,
): { owner: Message | undefined; projected: StreamEvent } {
  if (event.kind === "tool_result" && event.toolUseId) {
    const owner = projectToolResult(messages, event, msg, prepareOwner);
    if (owner !== undefined) return { owner: owner ?? undefined, projected: event };
  }
  if (
    event.kind !== "text_delta" &&
    event.kind !== "thinking_delta" &&
    event.kind !== "thinking_tokens" &&
    event.kind !== "output_speed"
  ) {
    const end = msg.content.length;
    const offset =
      event.kind === "retry" || (event.kind === "tool_result" && event.toolUseId)
        ? end
        : event.contentOffset;
    event = {
      ...event,
      contentOffset:
        offset != null && Number.isFinite(offset) ? Math.min(Math.max(0, offset), end) : end,
    };
  }
  const projection = new StreamProjection(msg);
  const projected = projection.fold(event);
  Object.assign(msg, projection.changes());
  return { owner: msg, projected };
}

export function projectLiveProgress(msg: Message, event: StreamEvent, agent?: AgentEntry) {
  const timed = updateLiveTiming(msg, event);
  // Do not reset the turn's clock for token estimates or detached work.
  let streamAt: number | undefined;
  if (
    agent?.live.currentMsg === msg &&
    msg.status === "streaming" &&
    event.kind !== "retry" &&
    event.kind !== "thinking_tokens" &&
    event.kind !== "output_speed" &&
    event.kind !== "subagent_enrichment" &&
    // Backends with detached subagents (Pi) own their clock via root tool frames.
    !(event.subagent && !sessionCapabilities(agent.session).subagentEventsAdvanceStreamClock)
  ) {
    streamAt = Date.now();
    agent.live.lastStreamAt = streamAt;
  }
  let retryLabel: string | null | undefined;
  if (agent && agent.live.currentMsg === msg) {
    if (event.kind === "retry") {
      retryLabel = event.content || null;
    } else if (agent.live.retryLabel && RETRY_PROGRESS_KINDS.has(event.kind)) {
      retryLabel = null;
    }
    if (retryLabel !== undefined) agent.live.retryLabel = retryLabel ?? undefined;
  }
  return { timed, streamAt, retryLabel };
}

function updateLiveTiming(msg: Message, event: StreamEvent): StreamEvent {
  if (
    msg.status !== "streaming" ||
    event.kind === "subagent_enrichment" ||
    event.kind === "output_speed" ||
    event.kind === "tool_progress"
  )
    return event;
  if (event.kind === "thinking_delta" && event.durationMs == null) {
    const startedAt = event.startedAt ?? msg.liveThinkingSince ?? Date.now();
    const prev = msg.liveThinkingSince === startedAt ? (msg.liveThinking ?? "") : "";
    msg.liveThinking = appendLiveThinking(prev, event.content ?? "");
    msg.liveThinkingSince = startedAt;
    delete msg.waitingSince;
    return { ...event, startedAt, waitingSince: null };
  }

  // Background card updates aren't progress by the main model.
  if (
    event.kind === "subagent_progress" ||
    event.kind === "subagent_done" ||
    event.kind === "subagent_start"
  ) {
    if (msg.liveThinkingSince != null || event.kind === "subagent_progress") return event;
  }
  const wasThinking = msg.liveThinkingSince != null;
  delete msg.liveThinking;
  delete msg.liveThinkingSince;
  const hasWork = msg.events?.some(
    (e) =>
      (e.kind === "tool_use" && e.toolResult == null) ||
      (e.kind === "subagent_start" && isOutstandingSubagentStatus(e.subagent?.status)),
  );
  if (event.kind === "retry") {
    // A transport update can end live thinking, but cannot restart an existing wait.
    if (!wasThinking || hasWork || msg.waitingSince != null) return event;
    msg.waitingSince ??= Date.now();
  } else if (hasWork) {
    delete msg.waitingSince;
  } else {
    msg.waitingSince = Date.now();
  }
  return { ...event, waitingSince: msg.waitingSince ?? null };
}

export function clearLiveTiming(msg: Message): void {
  delete msg.liveThinking;
  delete msg.liveThinkingSince;
  delete msg.waitingSince;
}

function hasEphemeralEventFields(events?: readonly StreamEvent[]): boolean {
  if (!events) return false;
  for (const ev of events) {
    if (ev.liveOutput !== undefined || ev.subagent?.liveText !== undefined) return true;
    if (hasEphemeralEventFields(ev.subagent?.events)) return true;
  }
  return false;
}

function stripEphemeralEvents(events: readonly StreamEvent[]): StreamEvent[] {
  return events.map((ev) => {
    const childHas = hasEphemeralEventFields(ev.subagent?.events);
    if (ev.liveOutput === undefined && ev.subagent?.liveText === undefined && !childHas) return ev;
    const { liveOutput: _out, ...rest } = ev;
    if (!rest.subagent) return rest;
    const { liveText: _text, ...saRest } = rest.subagent;
    return {
      ...rest,
      subagent: {
        ...saRest,
        ...(childHas && saRest.events && { events: stripEphemeralEvents(saRest.events) }),
      },
    };
  });
}

export function isEphemeralStreamEvent(event: StreamEvent): boolean {
  return (
    event.kind === "tool_progress" ||
    event.subagent?._innerEvent?.kind === "tool_progress" ||
    (event.kind === "subagent_progress" &&
      !event.subagent?._innerEvent &&
      event.subagent?.liveText !== undefined)
  );
}

// Preamble before the last tool event is not the turn's conclusion.
export function conclusionOf(message: Message): string {
  let after = 0;
  for (const event of message.events ?? []) {
    if (
      event.kind === "tool_use" ||
      event.kind === "tool_result" ||
      event.kind === "subagent_start"
    )
      after = Math.max(after, event.contentOffset ?? 0);
  }
  return message.content.slice(after).trim();
}

export function withoutLiveTiming(msg: Message): Message {
  const hasLive =
    msg.liveThinking != null || msg.liveThinkingSince != null || msg.waitingSince != null;
  const hasEphemeral = hasEphemeralEventFields(msg.events);
  if (!hasLive && !hasEphemeral) return msg;
  const copy = { ...msg };
  clearLiveTiming(copy);
  if (hasEphemeral && copy.events) copy.events = stripEphemeralEvents(copy.events);
  return copy;
}
