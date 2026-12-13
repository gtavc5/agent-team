import { chipClassFor, chipLabelFor, isRunningTool } from "./toolPresentation";
import { useElapsed } from "./TurnStatus";
import { createContext, memo, useCallback, useContext, useEffect, useRef } from "react";
import { type StreamEvent } from "../domain/client";
import { toolNameOf, toolSummary } from "../state/stream";
import { FileOpenContext } from "../ui/fileRef";
import { formatDuration, formatRunTime } from "../ui/format";
import { PlainText } from "../ui/PlainText";
import { telemetryTarget } from "../ui/telemetryEvents";
import { CodeBlock, CopyButton, FileRefCode, MdBlock, StreamingMdBlock } from "./markdown";
import type { TimelineEvent } from "./events";
import { BannerItem } from "./TimelineBanners";
import { useTranscriptChoice } from "./transcriptChoices";

import { BottomCollapse, useBottomCollapse } from "./TraceCollapse";
// The message's turn is still running: a call left without a result by a
// stopped one (a restart) is not counted up for ever.
export const TurnRunningContext = createContext(false);

function thinkingLabel(ev: StreamEvent): string {
  const head = ev.durationMs != null ? `Thought for ${formatDuration(ev.durationMs)}` : "Thinking";
  if (!ev.tokens) return head;
  const tokens = ev.tokens < 1000 ? String(ev.tokens) : `${(ev.tokens / 1000).toFixed(1)}k`;
  return `${head} (${tokens} tokens)`;
}

const KIND_LABEL: Record<string, string> = {
  thinking: "Thinking",
  tool_result: "Result",
  text: "Text",
  error: "Error",
};

// A tool body under its row: the row already shows the first line.
function afterFirstLine(content: string, singleLine = content): string {
  const nl = content.indexOf("\n");
  return nl < 0 ? singleLine : content.slice(nl + 1);
}

function resultLabel(len: number): string {
  return len > 1000 ? `${Math.round(len / 1000)}k chars` : `${len} chars`;
}

function formatSize(len: number): string {
  return len > 1000 ? `${(len / 1000).toFixed(len < 10000 ? 1 : 0)}k chars` : `${len} chars`;
}

// Strip Codex's outer Markdown delimiters only. toolSummary also removes
// backticks from the filename itself, which would open a different file.
function viewImagePathOf(ev: StreamEvent): string {
  const body = (ev.content ?? "").replace(/^\*\*[^*]+\*\*\s*/, "");
  if (!body.startsWith("`")) return body.trim();
  const inner = body.slice(1);
  return inner.endsWith("`") ? inner.slice(0, -1) : inner;
}

function ViewImagePath({
  path,
  truncated,
  onLoadDetails,
}: {
  path: string;
  truncated: boolean;
  onLoadDetails?: () => void;
}) {
  const openFile = useContext(FileOpenContext);
  const pending = useRef(false);
  const open = useCallback(
    (target: string) => {
      if (truncated) {
        pending.current = true;
        // A send can be dropped while disconnected: every activation may retry.
        onLoadDetails?.();
        return;
      }
      pending.current = false;
      openFile?.(target, { literalPath: true });
    },
    [onLoadDetails, openFile, truncated],
  );
  // Loading message details replaces this row's props without remounting it.
  // Only then open, using the now-complete path rather than its ellipsis.
  useEffect(() => {
    if (!pending.current || truncated || !path || !openFile) return;
    open(path);
  }, [open, openFile, path, truncated]);

  if (!openFile || !path) return <code>{path}</code>;
  return (
    <FileRefCode target={path} title="Open image in Files" onOpen={open}>
      {path}
    </FileRefCode>
  );
}

function bashTimeoutSeconds(ev: StreamEvent): number | undefined {
  if (toolNameOf(ev)?.toLowerCase() !== "bash") return;
  if (ev.timeoutSeconds !== undefined) {
    return Number.isFinite(ev.timeoutSeconds) ? ev.timeoutSeconds : undefined;
  }
  // Messages persisted before timeoutSeconds carried the limit only in the
  // old standalone summary. Recognise that exact shape, not arbitrary prose.
  const firstLine = (ev.content ?? "").split("\n", 1)[0] ?? "";
  const legacy = /^\*\*Bash\*\* timeout (-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)s[ \t]*$/i.exec(
    firstLine,
  );
  if (!legacy) return;
  const seconds = Number(legacy[1]);
  return Number.isFinite(seconds) ? seconds : undefined;
}

function PlainToolResult({ text }: { text: string }) {
  return (
    <CodeBlock>
      <code>
        <PlainText text={text} />
      </code>
    </CodeBlock>
  );
}

export const EventItem = memo(function EventItem({
  ev,
  onLoadDetails,
  liveThinking = false,
}: {
  ev: TimelineEvent;
  liveThinking?: boolean;
  // Set while the message is a summary: called on first expand so the
  // bodies get fetched.
  onLoadDetails?: () => void;
}) {
  const [resultOpen, setResultOpen] = useTranscriptChoice<boolean>("tool-result", false);
  const [bodyOpen, setBodyOpen] = useTranscriptChoice<boolean>("tool-body", false);
  const resultFold = useBottomCollapse(resultOpen, () => setResultOpen(false));
  const bodyFold = useBottomCollapse(bodyOpen, () => setBodyOpen(false));
  const summarized = !!onLoadDetails;
  const running = useContext(TurnRunningContext) && isRunningTool(ev);
  const runningSecs = useElapsed(running ? ev.startedAt : undefined);

  if (ev.kind === "compact" || ev.kind === "notice" || ev.kind === "retry" || ev.kind === "error") {
    return <BannerItem ev={ev} onLoadDetails={onLoadDetails} />;
  }

  const isResult = ev.kind === "tool_result";
  const isToolUse = ev.kind === "tool_use";
  const isThinking = ev.kind === "thinking";
  const toolName = isToolUse ? toolNameOf(ev) : null;
  const timeoutSeconds = isToolUse ? bashTimeoutSeconds(ev) : undefined;
  const summaryText = isToolUse
    ? toolName === "ViewImage"
      ? viewImagePathOf(ev)
      : toolSummary(ev)
    : "";
  const legacyTimeoutSummary =
    timeoutSeconds !== undefined && summaryText === `timeout ${timeoutSeconds}s`;
  const summary = legacyTimeoutSummary ? "" : summaryText;
  const label = toolName
    ? chipLabelFor(toolName)
    : isThinking
      ? thinkingLabel(ev)
      : (KIND_LABEL[ev.kind] ?? ev.kind);
  const chipClass = chipClassFor(toolName, ev.kind);
  const [firstLine, nextLine] = isToolUse && !summary ? ev.content.split("\n", 2) : [];
  const duplicateHeading =
    legacyTimeoutSummary ||
    (firstLine?.trimEnd().toLowerCase() === `**${label.toLowerCase()}**` &&
      /^(?:| {0,3}(?:`{3,}[^`]*|~{3,}.*))$/.test(nextLine?.trimEnd() ?? ""));
  const body =
    summary || duplicateHeading
      ? afterFirstLine(ev.content, duplicateHeading ? "" : ev.content)
      : ev.content;
  // Multi-line tool calls (Bash commands, edits) always show their body;
  // single-line ones (Read, Grep) get a summary and an optional details toggle.
  const bodyLen = ev.bodyLength ?? ev.content.length;
  const multiLine =
    isToolUse &&
    toolName !== "ViewImage" &&
    (ev.content.includes("\n") || bodyLen > ev.content.length);
  const showBodyByDefault = isToolUse && (multiLine || !summary);
  const hasHiddenBody =
    isToolUse && toolName !== "ViewImage" && !showBodyByDefault && bodyLen > summary.length + 16;
  const resultLen = isResult
    ? (ev.contentLength ?? ev.content.length)
    : (ev.resultLength ?? ev.toolResult?.length ?? 0);
  const placeholderResult =
    toolName === "ViewImage" &&
    !ev.toolResultIsError &&
    (ev.toolResult === "" ||
      ev.toolResult === "done" ||
      (ev.toolResult == null && ev.resultLength === 0));
  const hasResult =
    isToolUse && !placeholderResult && (ev.toolResult != null || ev.resultLength != null);
  // A summarised body renders as a placeholder until the details arrive.
  const bodyMissing = summarized && !isToolUse && !ev.content && (ev.contentLength ?? 0) > 0;
  const toolBodyMissing =
    summarized && isToolUse && showBodyByDefault && bodyLen > ev.content.length;
  // A summary page cuts a long first line short: nothing whole to copy yet.
  const summaryCut = summarized && ev.content.endsWith("…");
  const toggleResult = () => {
    if (summarized) onLoadDetails?.();
    setResultOpen((v) => !v);
  };
  const toggleBody = () => {
    if (summarized) onLoadDetails?.();
    setBodyOpen((v) => !v);
  };

  const failed = ev.isError || ev.toolResultIsError;
  return (
    <div
      className={`event event-${ev.kind}${failed ? " event-failed" : ""}${liveThinking ? " live-thinking" : ""}`}
    >
      {!liveThinking && (
        <div className="event-row">
          <span className={`event-chip ${chipClass}`}>{label}</span>
          {isToolUse && ev.durationMs != null && (
            <span className="event-time" title="From the call to its result">
              {formatRunTime(ev.durationMs)}
            </span>
          )}
          {running && ev.startedAt != null && (
            <span className="event-time event-time-live" title="Running for">
              {formatDuration(runningSecs * 1000)}
            </span>
          )}
          {isToolUse && timeoutSeconds !== undefined && (
            <span className="event-timeout" title={`Timeout: ${timeoutSeconds}s`}>
              {ev.durationMs != null || (running && ev.startedAt != null)
                ? ` / ${timeoutSeconds}s`
                : `max ${timeoutSeconds}s`}
            </span>
          )}
          {hasHiddenBody && (
            <button
              className="btn-inline"
              {...telemetryTarget("trace.tool_toggle")}
              ref={bodyFold.toggle}
              aria-expanded={bodyOpen}
              onClick={toggleBody}
            >
              {bodyOpen ? "Hide" : "Details"}
            </button>
          )}
          {(isResult || hasResult) && (
            <button
              className="btn-inline btn-diff"
              ref={resultFold.toggle}
              aria-expanded={resultOpen}
              {...telemetryTarget("trace.tool_toggle")}
              onClick={toggleResult}
            >
              {isResult ? (resultOpen ? "Hide" : "Show") : resultOpen ? "Hide result" : "Result"} (
              {resultLabel(resultLen)}
              {failed ? ", failed" : ""})
            </button>
          )}
        </div>
      )}
      {isToolUse && summary && (
        <div className="event-summary-line">
          {!summaryCut && <CopyButton text={() => summary} />}
          {toolName === "ViewImage" ? (
            <ViewImagePath path={summary} truncated={summaryCut} onLoadDetails={onLoadDetails} />
          ) : (
            <code>{summary}</code>
          )}
        </div>
      )}
      {(bodyMissing || (toolBodyMissing && !bodyOpen)) && (
        <button
          type="button"
          className="event-content event-placeholder"
          {...telemetryTarget("trace.tool_toggle")}
          onClick={isResult ? toggleResult : toggleBody}
        >
          Load details ({formatSize(bodyMissing ? (ev.contentLength ?? 0) : bodyLen)})
        </button>
      )}
      {isResult ? (
        resultOpen &&
        ev.content && (
          <div className="event-content event-result">
            {ev.isMarkdown ? (
              <MdBlock>{ev.content}</MdBlock>
            ) : (
              <PlainToolResult text={ev.content} />
            )}
          </div>
        )
      ) : (
        <>
          {!bodyMissing &&
            !toolBodyMissing &&
            (!isToolUse || showBodyByDefault || bodyOpen) &&
            (!duplicateHeading || body) &&
            (!liveThinking || body) && (
              <div className="event-content">
                {isThinking ? (
                  <StreamingMdBlock thinking>{body}</StreamingMdBlock>
                ) : (
                  <MdBlock>{body}</MdBlock>
                )}
              </div>
            )}
          {hasHiddenBody && bodyOpen && (
            <BottomCollapse
              onClick={bodyFold.collapse}
              label="Hide details"
              action="trace.tool_toggle"
            />
          )}
          {ev.workflowScript && (
            <div className="event-content">
              <MdBlock>{ev.workflowScript}</MdBlock>
            </div>
          )}
          {hasResult && resultOpen && ev.toolResult != null && (
            <div className="event-content event-result">
              {ev.toolResultIsMarkdown ? (
                <MdBlock diagramSlot="result">{ev.toolResult}</MdBlock>
              ) : (
                <PlainToolResult text={ev.toolResult} />
              )}
            </div>
          )}
        </>
      )}
      {resultOpen && (isResult ? ev.content : ev.toolResult) && (
        <BottomCollapse
          onClick={resultFold.collapse}
          label="Hide result"
          action="trace.tool_toggle"
        />
      )}
    </div>
  );
});

export function hasVisibleEventBody(ev: StreamEvent): boolean {
  return ev.kind !== "thinking" || !!ev.content.trim() || (ev.contentLength ?? 0) > 0;
}
