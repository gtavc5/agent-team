import { useT } from "../ui/i18n/chat";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type StreamEvent } from "../domain/client";
import { toolNameOf } from "../state/stream";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import { timelineBlocks, type TimelineBlock, type TimelineEvent } from "./events";
import {
  TranscriptChoiceScope,
  useResetTranscriptChoices,
  useTranscriptChoice,
} from "./transcriptChoices";
import { ChatFoldBody, useChatFold } from "./useChatFold";

import { EventItem, hasVisibleEventBody } from "./EventItem";
import { chipClassFor, chipLabelFor } from "./toolPresentation";
import { TimelineBlockItem, timelineBlockKey, type TraceScope } from "./TimelineCards";
import { BottomCollapse } from "./TraceCollapse";
import { useElapsed } from "./TurnStatus";
function stepSummary(regular: StreamEvent[], tr: ReturnType<typeof useT>): string {
  const count = (kind: string) => regular.filter((e) => e.kind === kind).length;
  const thinkingCount = count("thinking");
  const toolCount = count("tool_use");
  const errorCount = count("error");
  const resultCount = count("tool_result");
  const parts: string[] = [];
  if (thinkingCount > 0) parts.push(tr("thinkingCount", { count: thinkingCount }));
  if (toolCount > 0) {
    parts.push(tr("toolCallCount", { count: toolCount, plural: toolCount === 1 ? "" : "s" }));
  }
  if (resultCount > 0) {
    parts.push(tr("resultCount", { count: resultCount, plural: resultCount === 1 ? "" : "s" }));
  }
  if (errorCount > 0) {
    parts.push(tr("errorCount", { count: errorCount, plural: errorCount === 1 ? "" : "s" }));
  }
  const other = regular.length - thinkingCount - toolCount - resultCount - errorCount;
  if (other > 0) parts.push(tr("otherCount", { count: other }));
  if (parts.length === 0) {
    parts.push(
      tr("eventCount", { count: regular.length, plural: regular.length === 1 ? "" : "s" }),
    );
  }
  return parts.join(tr("listSeparator"));
}

// Tool names in order of first use, for the collapsed step header.
function stepTools(regular: StreamEvent[]): string[] {
  const seen: string[] = [];
  for (const e of regular) {
    if (e.kind !== "tool_use") continue;
    const n = toolNameOf(e);
    if (n && !seen.includes(n)) seen.push(n);
  }
  return seen;
}

function isLargeStepBox(events: TimelineEvent[], live?: string): boolean {
  if (events.length >= 12) return true;
  let chars = live?.length ?? 0;
  if (chars >= 24_000) return true;
  for (const ev of events) {
    chars +=
      Math.max(ev.content.length, ev.contentLength ?? 0, ev.bodyLength ?? 0) +
      (ev.workflowScript?.length ?? 0);
    if (chars >= 24_000) return true;
  }
  return false;
}

function StepTools({ tools }: { tools: string[] }) {
  const strip = useRef<HTMLSpanElement>(null);
  const track = useRef<HTMLSpanElement>(null);
  const [fadeStart, setFadeStart] = useState(false);
  const [fadeEnd, setFadeEnd] = useState(false);
  const measure = useCallback(() => {
    // A queued resize can arrive after React clears the ref, before effect cleanup.
    const el = strip.current;
    if (!el) return;
    setFadeStart(el.scrollLeft > 1);
    setFadeEnd(el.scrollWidth - el.clientWidth - el.scrollLeft > 1);
  }, []);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip.current!);
    observer.observe(track.current!);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <span
      className="step-tools"
      ref={strip}
      onScroll={measure}
      tabIndex={fadeStart || fadeEnd ? 0 : undefined}
      data-fade-start={fadeStart || undefined}
      data-fade-end={fadeEnd || undefined}
    >
      <span className="step-tools-track" ref={track}>
        {tools.slice(0, 6).map((t) => (
          <span key={t} className={`event-chip chip-mini ${chipClassFor(t, "tool_use")}`}>
            {chipLabelFor(t)}
          </span>
        ))}
        {tools.length > 6 && <span className="step-tools-more">+{tools.length - 6}</span>}
      </span>
    </span>
  );
}

// Live thinking joins the last box without changing the reader's choice to open it.
const StepBox = memo(function StepBox({
  events,
  live,
  liveSince,
  onLoadDetails,
  onExpand,
  defaultOpen = false,
}: {
  events: TimelineEvent[];
  live?: string;
  liveSince?: number;
  onLoadDetails?: () => void;
  onExpand?: () => void;
  defaultOpen?: boolean;
}) {
  const tr = useT();
  const [toggled, setToggled] = useTranscriptChoice<boolean | null>("steps", null);
  const reset = useResetTranscriptChoices();
  const hasSettledBody = useMemo(() => events.some(hasVisibleEventBody), [events]);
  const hasBody = hasSettledBody || !!live?.trim();
  const open = hasBody && (toggled ?? defaultOpen);
  const close = () => {
    reset("step:");
    setToggled(false);
  };
  const largeStepBox = isLargeStepBox(events, live);
  const fold = useChatFold(open, undefined, largeStepBox);
  const tools = useMemo(() => stepTools(events), [events]);
  const summary = useMemo(() => stepSummary(events, tr), [events, tr]);
  const settledItems = useMemo(
    () =>
      fold.mounted
        ? events.map((ev, i) => (
            <TranscriptChoiceScope key={i} id={`step:${i}`}>
              <EventItem ev={ev} onLoadDetails={onLoadDetails} />
            </TranscriptChoiceScope>
          ))
        : null,
    [fold.mounted, events, onLoadDetails],
  );
  if (events.length === 0 && live == null && liveSince == null) return null;
  const toggle = () => {
    fold.prepare("top");
    if (open) close();
    else {
      (onExpand ?? onLoadDetails)?.();
      setToggled(true);
    }
  };
  // The persisted event takes the same slot, preserving state inside its Markdown body.
  const items =
    settledItems && live != null
      ? [
          ...settledItems,
          <TranscriptChoiceScope key={events.length} id={`step:${events.length}`}>
            <EventItem ev={{ kind: "thinking", content: live }} liveThinking />
          </TranscriptChoiceScope>,
        ]
      : settledItems;
  return (
    <div className={`step-group${open ? " open" : ""}`}>
      <div
        className={`step-header${hasBody ? "" : " step-header-static"}`}
        ref={fold.header}
        {...telemetryTarget(hasBody ? "trace.step_toggle" : undefined)}
        onClick={hasBody ? toggle : undefined}
      >
        {hasBody ? (
          <button
            type="button"
            className="events-toggle trace-header-toggle"
            ref={fold.toggle}
            aria-expanded={open}
            {...telemetryTarget("trace.step_toggle")}
            aria-label={open ? tr("collapseSteps") : tr("expandSteps")}
            title={open ? tr("collapseSteps") : tr("expandSteps")}
          >
            <Icon name="chevron" />
          </button>
        ) : (
          <span className="trace-header-placeholder" aria-hidden="true" />
        )}
        {events.length > 0 && <span className="step-summary">{summary}</span>}
        {liveSince != null && <StepThinkingStatus since={liveSince} />}
        {!open && tools.length > 0 && <StepTools tools={tools} />}
      </div>
      {fold.mounted && (
        <ChatFoldBody body={fold.body} inner={fold.inner} open={open} className="events-list">
          {items}
          <BottomCollapse
            onClick={() => {
              fold.prepare("bottom");
              close();
            }}
            label={tr("collapseStepsLabel")}
            action="trace.step_toggle"
          />
        </ChatFoldBody>
      )}
    </div>
  );
});

// A segment's events in timeline order: each subagent card and banner is a
// boundary, so the step boxes between them count only what happened there.
type StepTimelineProps = {
  blocks: TimelineBlock[];
  messageId?: string;
  traceParent?: TraceScope;
  onCancelSubagent?: (taskId: string) => void;
  onLoadDetails?: () => void;
  onExpand?: () => void;
  defaultOpen?: boolean;
  // A thinking block streaming in or between its closing delta and final event.
  live?: string;
  liveSince?: number;
};

export function StepGroup({
  group,
  ...props
}: Omit<StepTimelineProps, "blocks"> & { group: { step: number; events: StreamEvent[] } }) {
  return <StepTimeline blocks={timelineBlocks(group.events)} {...props} />;
}

const EMPTY_STEPS = { kind: "steps", events: [] } satisfies TimelineBlock;

export const StepTimeline = memo(function StepTimeline({
  blocks,
  messageId,
  onCancelSubagent,
  onLoadDetails,
  onExpand,
  defaultOpen = false,
  live,
  liveSince,
}: StepTimelineProps) {
  if ((live != null || liveSince != null) && blocks.at(-1)?.kind !== "steps") {
    blocks = [...blocks, EMPTY_STEPS];
  }
  return (
    <>
      {blocks.map((block, i) => {
        if (block.kind === "steps") {
          return (
            <TranscriptChoiceScope key={`s${i}`} id={`steps:${i}`}>
              <StepBox
                events={block.events}
                live={i === blocks.length - 1 ? live : undefined}
                liveSince={i === blocks.length - 1 ? liveSince : undefined}
                onLoadDetails={onLoadDetails}
                onExpand={onExpand}
                defaultOpen={defaultOpen}
              />
            </TranscriptChoiceScope>
          );
        }
        return (
          <TranscriptChoiceScope key={timelineBlockKey(block, i)} id={timelineBlockKey(block, i)}>
            <TimelineBlockItem
              block={block}
              messageId={messageId}
              onCancelSubagent={onCancelSubagent}
              onLoadDetails={onExpand ?? onLoadDetails}
            />
          </TranscriptChoiceScope>
        );
      })}
    </>
  );
});

function StepThinkingStatus({ since }: { since: number }) {
  const tr = useT();
  const secs = useElapsed(since);
  return (
    <span className="event-chip chip-thinking chip-live">
      <span className="streaming-dot" />
      <span>{tr("thinking")}</span> <span className="chip-live-time">{secs}s</span>
    </span>
  );
}
