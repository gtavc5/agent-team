import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import { mergeToolResult, type StreamEvent, type SubAgentInfo } from "../session/types";
import type { AgentEntry, Message } from "./workspace";

// Persisted events from older versions may lack fields the renderer
// indexes (content). Only detached tasks tracked by the session survive a restart.
export function normalizeEvents(events: StreamEvent[], activeTasks?: ReadonlySet<string>): void {
  for (const ev of events) {
    if (typeof ev.content !== "string") ev.content = "";
    const sa = ev.subagent;
    if (!sa) continue;
    if (
      !activeTasks?.has(sa.taskId) &&
      (isOutstandingSubagentStatus(sa.status) ||
        (ev.kind === "subagent_start" && sa.status == null))
    ) {
      sa.status = "stopped";
    }
    if (sa.events) normalizeEvents(sa.events, activeTasks);
  }
}

export const RETRY_PROGRESS_KINDS = new Set([
  "text_delta",
  "thinking_delta",
  "thinking",
  "tool_use",
  "subagent_start",
]);

export function clearRetry(msg: Message): boolean {
  if (!msg.events?.some((e) => e.kind === "retry")) return false;
  msg.events = msg.events.filter((e) => e.kind !== "retry");
  return true;
}

function copySubagentExecution(target: SubAgentInfo, source: SubAgentInfo | undefined): void {
  if (source?.model != null) target.model = source.model;
  if (source?.effort != null) target.effort = source.effort;
  if (source?.lastTool != null) target.lastTool = source.lastTool;
  if (source?.cancellable != null) target.cancellable = source.cancellable;
}

function enrichSubagent(events: StreamEvent[], patch: SubAgentInfo): number | undefined {
  const matches = events.filter(
    (e) =>
      (e.kind === "subagent_start" || e.kind === "subagent_done") &&
      e.subagent?.taskId === patch.taskId,
  );
  if (matches.length === 0) return;
  const owner = matches.find((e) => e.kind === "subagent_start") ?? matches[0];
  const revision = 1 + Math.max(...matches.map((e) => e.subagent!.transcriptRevision ?? 0));
  for (const e of matches) {
    const sa = e.subagent!;
    sa.transcriptRevision = revision;
    copySubagentExecution(sa, patch);
    if (patch.description) sa.description = patch.description;
    if (patch.agentType != null) sa.agentType = patch.agentType;
    if (patch.prompt != null) sa.prompt = patch.prompt;
    if (patch.usage != null) sa.usage = patch.usage;
    if (patch.summary != null) sa.summary = patch.summary;
    if (patch.durationMs != null) sa.durationMs = patch.durationMs;
    if (patch.events != null) sa.events = e === owner ? patch.events : undefined;
    const count = patch.events?.length ?? patch.eventCount;
    if (count != null) sa.eventCount = count;
  }
  return revision;
}

export function toolCallFor(toolUseId: string): (event: StreamEvent) => boolean {
  return (e) => e.kind === "tool_use" && e.toolUseId === toolUseId;
}

function subagentEventFor(taskId: string | undefined) {
  return (kind: StreamEvent["kind"]) => (event: StreamEvent) =>
    event.kind === kind && event.subagent?.taskId === taskId;
}

// Apply an inner event to a subagent's transcript. Carriers nest: a
// grandchild's event arrives as progress(child, _innerEvent: progress(grand,
// _innerEvent: ev)), so recurse into the nested start's own transcript.
function applyInnerEvent(saEvents: StreamEvent[], innerEvent: StreamEvent): boolean {
  if (innerEvent.kind === "subagent_enrichment") {
    const patch = innerEvent.subagent;
    if (!patch) return false;
    const revision = enrichSubagent(saEvents, patch);
    if (revision == null) return false;
    innerEvent.subagent = { ...patch, transcriptRevision: revision };
    return true;
  }
  if (
    innerEvent.toolUseId &&
    (innerEvent.kind === "tool_use" || innerEvent.kind === "tool_result")
  ) {
    const call = saEvents.find(toolCallFor(innerEvent.toolUseId));
    if (call) {
      if (innerEvent.kind === "tool_use") return false;
      mergeToolResult(call, innerEvent);
      return true;
    }
  }
  const subagent = innerEvent.subagent;
  if (
    subagent?.taskId &&
    (innerEvent.kind === "subagent_progress" || innerEvent.kind === "subagent_done")
  ) {
    const matches = subagentEventFor(subagent.taskId);
    const nested = innerEvent.kind === "subagent_progress" && subagent._innerEvent;
    if (nested) {
      const start = saEvents.find(matches("subagent_start"))?.subagent;
      // No start here: the carrier has nowhere to go; drop it.
      return start ? applyInnerEvent((start.events ??= []), nested) : false;
    }
    const prev = saEvents.findIndex(matches("subagent_progress"));
    if (innerEvent.kind === "subagent_progress") {
      if (prev >= 0) {
        saEvents[prev] = innerEvent;
        return true;
      }
    } else {
      if (prev >= 0) saEvents.splice(prev, 1);
      const start = saEvents.find(matches("subagent_start"))?.subagent;
      if (start) {
        copySubagentExecution(start, subagent);
        start.status = subagent.status;
        start.summary = subagent.summary;
        start.usage = subagent.usage;
        start.durationMs = subagent.durationMs;
      }
    }
  }
  saEvents.push(innerEvent);
  return true;
}

// Process subagent progress/done on a specific message (may differ from currentMsg
// when events arrive after the originating message was finalized by a result event).
export function projectSubagentEvent(msg: Message, event: StreamEvent): StreamEvent | undefined {
  const events = (msg.events ??= []);
  const taskId = event.subagent?.taskId;
  const matches = subagentEventFor(taskId);
  const start =
    event.kind !== "subagent_enrichment" || event.subagent?.events
      ? events.find(matches("subagent_start"))
      : undefined;

  if (event.kind === "subagent_enrichment") {
    const patch = event.subagent;
    if (!patch) return;
    const revision = enrichSubagent(events, patch);
    if (revision == null) return;
    // Keep the authoritative transcript on the server; open cards reload it.
    const { events: transcript, ...fields } = patch;
    event = {
      ...event,
      subagent: {
        ...fields,
        eventCount: transcript?.length ?? fields.eventCount,
        transcriptRevision: revision,
      },
    };
  } else if (event.kind === "subagent_progress") {
    const innerEvent = event.subagent?._innerEvent;
    if (innerEvent) {
      // A carrier for a task whose start this message does not hold: not
      // renderable on its own, and pushing it made a phantom, permanently
      // running card. Drop it.
      if (!start) return;
      const started = start.subagent!;
      const saEvents = (started.events ??= []);
      if (applyInnerEvent(saEvents, innerEvent)) {
        started.transcriptRevision = (started.transcriptRevision ?? 0) + 1;
        started.eventCount = saEvents.length;
        if (innerEvent.kind === "tool_use") {
          const tool = innerEvent.toolName ?? /^\*\*([^*]{1,80})\*\*/.exec(innerEvent.content)?.[1];
          if (tool) started.lastTool = tool;
        }
        // Detached descendants can still add detail after the parent settles.
        const done = events.find(matches("subagent_done"))?.subagent;
        if (done) {
          done.transcriptRevision = started.transcriptRevision;
          done.eventCount = started.eventCount;
          done.lastTool = started.lastTool;
        }
        return event;
      }
      return;
    }
    if (start) {
      event.contentOffset = start.contentOffset;
      const started = start.subagent!;
      copySubagentExecution(started, event.subagent);
      if (
        event.subagent?.status != null &&
        (started.status == null || isOutstandingSubagentStatus(started.status))
      ) {
        started.status = event.subagent.status;
      }
    }
    const prev = events.findIndex(matches("subagent_progress"));
    if (prev >= 0) events[prev] = event;
    else events.push(event);
  } else if (event.kind === "subagent_done") {
    const finished = event.subagent;
    if (start) {
      event.contentOffset = start.contentOffset;
      const started = start.subagent!;
      copySubagentExecution(started, finished);
      if (finished?.events) {
        started.events = finished.events;
        started.eventCount = finished.events.length;
      }
      started.status = finished?.status;
      if (finished?.summary != null) started.summary = finished.summary;
      started.usage = finished?.usage;
      if (finished?.durationMs != null) started.durationMs = finished.durationMs;
    }
    if (finished) {
      const started = start?.subagent;
      const transcriptRevision =
        (started?.transcriptRevision ?? finished.transcriptRevision ?? 0) + 1;
      if (started) started.transcriptRevision = transcriptRevision;
      const { events, ...summary } = finished;
      event = {
        ...event,
        subagent: {
          ...summary,
          // Without a start this event itself owns the detail (legacy/orphan runs).
          ...(!start && { events }),
          eventCount:
            (events ?? started?.events)?.length ?? started?.eventCount ?? finished.eventCount,
          transcriptRevision,
        },
      };
    }
    const prev = events.findIndex(matches("subagent_progress"));
    if (prev >= 0) events.splice(prev, 1);
    events.push(event);
  }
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
export function projectToolResult(
  messages: readonly Message[],
  event: StreamEvent,
  active?: Message,
): Message | undefined {
  if (!event.toolUseId) return;
  const matches = toolCallFor(event.toolUseId);
  const call = active?.events?.find(matches);
  const owner =
    call && active ? { event: call, message: active } : findMessageEvent(messages, matches);
  if (!owner) return;
  mergeToolResult(owner.event, event);
  return owner.message;
}

// The recipient can differ from the active reply when a tool completed late.
export function projectReplyEvent(
  messages: readonly Message[],
  msg: Message,
  event: StreamEvent,
): Message {
  if (event.kind === "text_delta") {
    msg.content += event.content;
  } else if (event.kind === "thinking_delta") {
    // Live only: relayed so the client can show thinking as it streams;
    // the finished block arrives as a "thinking" event and is what stays.
  } else if (event.kind === "retry") {
    // One retry banner per turn, updated in place.
    const prev = msg.events!.findIndex((e) => e.kind === "retry");
    event.contentOffset = prev >= 0 ? msg.events![prev].contentOffset : msg.content.length;
    if (prev >= 0) msg.events![prev] = event;
    else msg.events!.push(event);
  } else if (event.kind === "tool_result" && event.toolUseId) {
    const owner = projectToolResult(messages, event, msg);
    if (owner) return owner;
    event.contentOffset = msg.content.length;
    msg.events!.push(event);
  } else {
    event.contentOffset =
      event.contentOffset != null && Number.isFinite(event.contentOffset)
        ? Math.min(Math.max(0, event.contentOffset), msg.content.length)
        : msg.content.length;
    msg.events!.push(event);
    if (event.kind === "compact" && event.context !== undefined) msg.context = event.context;
  }
  return msg;
}

export function projectLiveProgress(msg: Message, event: StreamEvent, agent?: AgentEntry) {
  const timed = updateLiveTiming(msg, event);
  // Do not reset the turn's clock for token estimates or detached work.
  const streamAt =
    agent?.currentMsg === msg &&
    msg.status === "streaming" &&
    event.kind !== "retry" &&
    event.kind !== "thinking_tokens" &&
    event.kind !== "subagent_enrichment" &&
    // Pi's root tool frames own its clock. A card can change after the tool detached,
    // even while its original message is still streaming.
    !(event.subagent && agent.session.getState().config.backend === "pi")
      ? (agent.lastStreamAt = Date.now())
      : undefined;
  let retryLabel: string | null | undefined;
  if (agent && agent.currentMsg === msg) {
    if (event.kind === "retry") retryLabel = event.content || null;
    else if (agent.retryLabel && RETRY_PROGRESS_KINDS.has(event.kind)) retryLabel = null;
    if (retryLabel !== undefined) agent.retryLabel = retryLabel ?? undefined;
  }
  return { timed, streamAt, retryLabel };
}

function updateLiveTiming(msg: Message, event: StreamEvent): StreamEvent {
  if (msg.status !== "streaming" || event.kind === "subagent_enrichment") return event;
  if (event.kind === "thinking_delta" && event.durationMs == null) {
    const startedAt = event.startedAt ?? msg.liveThinkingSince ?? Date.now();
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
  } else if (hasWork) delete msg.waitingSince;
  else msg.waitingSince = Date.now();
  return { ...event, waitingSince: msg.waitingSince ?? null };
}

export function clearLiveTiming(msg: Message): void {
  delete msg.liveThinkingSince;
  delete msg.waitingSince;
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
  if (msg.liveThinkingSince == null && msg.waitingSince == null) return msg;
  const copy = { ...msg };
  clearLiveTiming(copy);
  return copy;
}
