import { useT, type ChatKey } from "../ui/i18n/chat";
import { chipClassFor, chipLabelFor, isRunningTool } from "./toolPresentation";
import { useElapsed } from "./TurnStatus";
import type { ReactNode } from "react";
import { createContext, memo, useCallback, useContext, useEffect, useRef } from "react";
import { type StreamEvent } from "../domain/client";
import { toolNameOf, toolSummary } from "../state/stream";
import { FileOpenContext } from "../ui/fileRef";
import { formatDuration, formatRunTime } from "../ui/format";
import { telemetryTarget } from "../ui/telemetryEvents";
import { CodeBlock, CopyButton, FileRefCode, MdBlock, StreamingMdBlock } from "./markdown";
import { BannerItem } from "./TimelineBanners";
import { useTranscriptChoice } from "./transcriptChoices";

import { BottomCollapse, useBottomCollapse } from "./TraceCollapse";
// The message's turn is still running: a call left without a result by a
// stopped one (a restart) is not counted up for ever.
export const TurnRunningContext = createContext(false);

function thinkingLabel(ev: StreamEvent, tr: ReturnType<typeof useT>): string {
  const head =
    ev.durationMs != null
      ? tr("thoughtFor", { duration: formatDuration(ev.durationMs) })
      : tr("thinking");
  if (!ev.tokens) return head;
  const tokens = ev.tokens < 1000 ? String(ev.tokens) : `${(ev.tokens / 1000).toFixed(1)}k`;
  return tr("thinkingTokens", { head, tokens });
}

const KIND_LABEL_KEY: Record<string, ChatKey> = {
  thinking: "thinking",
  tool_result: "result",
  text: "text",
  error: "error",
};

// A tool body under its row: the row already shows the first line.
function afterFirstLine(content: string, singleLine = content): string {
  const nl = content.indexOf("\n");
  return nl < 0 ? singleLine : content.slice(nl + 1);
}

function resultLabel(len: number, tr: ReturnType<typeof useT>): string {
  return tr("chars", { count: len > 1000 ? `${Math.round(len / 1000)}k` : len });
}

function formatSize(len: number, tr: ReturnType<typeof useT>): string {
  return tr("chars", {
    count: len > 1000 ? `${(len / 1000).toFixed(len < 10000 ? 1 : 0)}k` : len,
  });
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
  const tr = useT();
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
    <FileRefCode target={path} title={tr("openImageFiles")} onOpen={open}>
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

// Keep the whole result selectable and copyable without laying out every line
// on the frame that opens it. Only split at hard line breaks so wrapping is native.
function PlainToolResult({ text }: { text: string }) {
  let body: ReactNode = text;
  if (text.length > 32_768) {
    const chunks: ReactNode[] = [];
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf("\n", start + 4096);
      if (start === 0 && newline === -1) break;
      const end = newline === -1 ? text.length : newline + 1;
      const chunk = text.slice(start, end);
      const lines = chunk.split("\n").length - Number(chunk.endsWith("\n"));
      chunks.push(
        <span
          key={start}
          style={{
            display: "block",
            contentVisibility: "auto",
            containIntrinsicBlockSize: `auto ${lines}lh`,
          }}
        >
          {chunk}
        </span>,
      );
      start = end;
    }
    if (chunks.length) body = chunks;
  }
  return (
    <CodeBlock>
      <code>{body}</code>
    </CodeBlock>
  );
}

export const EventItem = memo(function EventItem({
  ev,
  onLoadDetails,
  liveThinking = false,
}: {
  ev: StreamEvent;
  liveThinking?: boolean;
  // Set while the message is a summary: called on first expand so the
  // bodies get fetched.
  onLoadDetails?: () => void;
}) {
  const tr = useT();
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
      ? thinkingLabel(ev, tr)
      : KIND_LABEL_KEY[ev.kind]
        ? tr(KIND_LABEL_KEY[ev.kind])
        : ev.kind;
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
            <span className="event-time" title={tr("fromCallResult")}>
              {formatRunTime(ev.durationMs)}
            </span>
          )}
          {running && ev.startedAt != null && (
            <span className="event-time event-time-live" title={tr("runningFor")}>
              {formatDuration(runningSecs * 1000)}
            </span>
          )}
          {isToolUse && timeoutSeconds !== undefined && (
            <span className="event-timeout" title={tr("bashTimeout", { seconds: timeoutSeconds })}>
              {ev.durationMs != null || (running && ev.startedAt != null)
                ? tr("bashTimeoutSlash", { seconds: timeoutSeconds })
                : tr("bashTimeoutMax", { seconds: timeoutSeconds })}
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
              {bodyOpen ? tr("hide") : tr("details")}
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
              {tr(failed ? "toggleFailedResult" : "toggleResult", {
                action: tr(
                  isResult ? (resultOpen ? "hide" : "show") : resultOpen ? "hideResult" : "result",
                ),
                size: resultLabel(resultLen, tr),
              })}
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
          {tr("tapToLoad", {
            size: formatSize(bodyMissing ? (ev.contentLength ?? 0) : bodyLen, tr),
          })}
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
              label={tr("hideDetails")}
              action="trace.tool_toggle"
            />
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
          label={tr("hideResult")}
          action="trace.tool_toggle"
        />
      )}
    </div>
  );
});

export function hasVisibleEventBody(ev: StreamEvent): boolean {
  return ev.kind !== "thinking" || !!ev.content.trim() || (ev.contentLength ?? 0) > 0;
}
