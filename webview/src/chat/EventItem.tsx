import { useT, type ChatKey } from "../ui/i18n/chat";
import { chipClassFor, chipLabelFor, isRunningTool } from "./toolPresentation";
import { useElapsed } from "./TurnStatus";
import {
  Fragment,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { type StreamEvent } from "../domain/client";
import { toolNameOf, toolSummary } from "../state/stream";
import { CopyButton } from "../ui/CopyButton";
import { Icon } from "../ui/Icon";
import { FileOpenContext } from "../ui/fileRef";
import { formatDuration, formatRunTime } from "../ui/format";
import { PlainText } from "../ui/PlainText";
import { telemetryTarget } from "../ui/telemetryEvents";
import { CodeBlock, FileRefCode, MdBlock, StreamingMdBlock } from "./markdown";
import type { TimelineEvent } from "./events";
import { BannerItem } from "./TimelineBanners";
import { useTranscriptChoice } from "./transcriptChoices";
import { BottomCollapse } from "./TraceCollapse";
import { ChatFoldBody, useChatFold } from "./useChatFold";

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

function resultSize(len: number): string {
  return len > 1000 ? `${Math.round(len / 1000)}k` : String(len);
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

function formatWrappableSummary(text: string) {
  if (!text.includes("/")) return text;
  return text.split(/(?<=\/)/).map((part, index) => (
    <Fragment key={index}>
      {part}
      {part.endsWith("/") && <wbr />}
    </Fragment>
  ));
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

  if (!openFile || !path) return <code>{formatWrappableSummary(path)}</code>;
  return (
    <FileRefCode target={path} title={tr("openImageFiles")} onOpen={open}>
      {formatWrappableSummary(path)}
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

function useThrottledLiveText(text: string, active: boolean, intervalMs = 100): string {
  const [displayed, setDisplayed] = useState(active ? text : "");
  const lastFlushAt = useRef<number | undefined>(undefined);
  const latestText = useRef(text);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useLayoutEffect(() => {
    if (!active) {
      latestText.current = "";
      setDisplayed((prev) => (prev ? "" : prev));
      return;
    }
    return () => {
      clearTimeout(timer.current);
      timer.current = undefined;
      lastFlushAt.current = undefined;
    };
  }, [active]);

  // Commit the leading edge before paint and only let the timer read committed text.
  useLayoutEffect(() => {
    if (!active) return;
    latestText.current = text;
    const now = Date.now();
    const elapsed = now - (lastFlushAt.current ?? -Infinity);
    if (text === displayed || !displayed || !text || elapsed >= intervalMs) {
      clearTimeout(timer.current);
      timer.current = undefined;
      if (text !== displayed || lastFlushAt.current === undefined) lastFlushAt.current = now;
      if (text !== displayed) setDisplayed(text);
    } else if (timer.current === undefined) {
      timer.current = setTimeout(() => {
        timer.current = undefined;
        lastFlushAt.current = Date.now();
        setDisplayed(latestText.current);
      }, intervalMs - elapsed);
    }
  }, [active, displayed, intervalMs, text]);

  return !active || !displayed || !text ? text : displayed;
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
  const tr = useT();
  const [resultOpen, setResultOpen] = useTranscriptChoice<boolean>("tool-result", false);
  const [bodyOpen, setBodyOpen] = useTranscriptChoice<boolean>("tool-body", false);
  const row = useRef<HTMLDivElement>(null);
  const isResult = ev.kind === "tool_result";
  const isToolUse = ev.kind === "tool_use";
  const placeholderResult =
    isToolUse &&
    toolNameOf(ev) === "ViewImage" &&
    !ev.toolResultIsError &&
    (ev.toolResult === "" ||
      ev.toolResult === "done" ||
      (ev.toolResult == null && ev.resultLength === 0));
  const hasResult =
    isToolUse && !placeholderResult && (ev.toolResult != null || ev.resultLength != null);
  const liveOutput = isToolUse && !hasResult && ev.liveOutput ? ev.liveOutput : undefined;
  const hasLiveOutput = liveOutput != null;
  const result = isResult ? ev.content || undefined : hasResult ? ev.toolResult : liveOutput;
  const pending = resultOpen && result == null && !!onLoadDetails;
  // Wait for the body before consuming the gesture that animates its reveal.
  const resultFold = useChatFold(resultOpen && result != null, row);
  const bodyFold = useChatFold(bodyOpen, row);
  const summarized = !!onLoadDetails;
  const running = useContext(TurnRunningContext) && isRunningTool(ev);
  const runningSecs = useElapsed(running ? ev.startedAt : undefined);
  const renderedBody = useThrottledLiveText(ev.content, liveThinking);

  if (ev.kind === "compact" || ev.kind === "notice" || ev.kind === "retry" || ev.kind === "error") {
    return <BannerItem ev={ev} onLoadDetails={onLoadDetails} />;
  }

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
    : hasResult
      ? (ev.resultLength ?? ev.toolResult?.length ?? 0)
      : (liveOutput?.length ?? 0);
  // A summarised body renders as a placeholder until the details arrive.
  const bodyMissing =
    summarized && !isToolUse && !isResult && !ev.content && (ev.contentLength ?? 0) > 0;
  const toolBodyMissing =
    summarized && isToolUse && showBodyByDefault && bodyLen > ev.content.length;
  // A summary page cuts a long first line short: nothing whole to copy yet.
  const summaryCut = summarized && ev.content.endsWith("…");
  const toggleResult = (edge: "top" | "bottom") => {
    resultFold.prepare(edge);
    if (!resultOpen) onLoadDetails?.();
    setResultOpen((v) => !v);
  };
  const toggleBody = (edge: "top" | "bottom") => {
    bodyFold.prepare(edge);
    if (!bodyOpen) onLoadDetails?.();
    setBodyOpen((v) => !v);
  };

  const failed = ev.isError || ev.toolResultIsError;
  const resultMarkdown = isResult ? ev.isMarkdown : ev.toolResultIsMarkdown;
  const resultAction = pending
    ? tr("loadingResult")
    : resultOpen
      ? tr(hasLiveOutput ? "hideOutput" : isResult ? "hide" : "hideResult")
      : tr(hasLiveOutput ? "liveOutputLabel" : isResult ? "show" : "result");
  const resultSizeLabel = resultLabel(resultLen, tr);
  const resultName =
    isResult || hasResult || hasLiveOutput
      ? hasLiveOutput && !resultOpen && !failed
        ? tr("toggleLiveResult", { action: resultAction, size: resultSizeLabel })
        : tr(failed ? "toggleFailedResult" : "toggleResult", {
            action: resultAction,
            size: resultSizeLabel,
          })
      : undefined;
  return (
    <div
      className={`event event-${ev.kind}${failed ? " event-failed" : ""}${liveThinking ? " live-thinking" : ""}`}
    >
      {!liveThinking && (
        <div ref={row} className="event-row">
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
              className="btn-inline btn-quiet tool-toggle"
              aria-label={tr("details")}
              title={bodyOpen ? tr("hideDetails") : tr("details")}
              {...telemetryTarget("trace.tool_toggle")}
              ref={bodyFold.toggle}
              aria-expanded={bodyOpen}
              onClick={() => toggleBody("top")}
            >
              <Icon name="input" />
              <Icon name="chevron" />
            </button>
          )}
          {(isResult || hasResult || hasLiveOutput) && (
            <button
              className="btn-inline btn-quiet tool-toggle btn-diff"
              aria-label={resultName}
              title={resultName}
              ref={resultFold.toggle}
              aria-expanded={resultOpen}
              aria-busy={pending || undefined}
              {...telemetryTarget("trace.tool_toggle")}
              onClick={() => toggleResult("top")}
            >
              {pending ? (
                <span className="spinner" aria-hidden="true" />
              ) : (
                <Icon name={failed ? "alert" : "output"} />
              )}
              {resultSize(resultLen)}
              <Icon name="chevron" />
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
            <code>{formatWrappableSummary(summary)}</code>
          )}
        </div>
      )}
      {(bodyMissing || toolBodyMissing) && (
        <button
          type="button"
          className="event-content event-placeholder"
          {...telemetryTarget("trace.tool_toggle")}
          onClick={onLoadDetails}
        >
          {tr("tapToLoad", {
            size: formatSize(bodyMissing ? (ev.contentLength ?? 0) : bodyLen, tr),
          })}
        </button>
      )}
      {!isResult &&
        !bodyMissing &&
        !toolBodyMissing &&
        (!isToolUse || showBodyByDefault) &&
        (!duplicateHeading || body) &&
        (!liveThinking || body) && (
          <div className="event-content">
            {isThinking ? (
              <StreamingMdBlock thinking>{liveThinking ? renderedBody : body}</StreamingMdBlock>
            ) : (
              <MdBlock>{body}</MdBlock>
            )}
          </div>
        )}
      {hasHiddenBody && bodyFold.mounted && (
        <ChatFoldBody
          body={bodyFold.body}
          inner={bodyFold.inner}
          open={bodyOpen}
          className="tool-fold"
        >
          <div className="event-content">
            <MdBlock>{body}</MdBlock>
          </div>
          <BottomCollapse
            onClick={() => toggleBody("bottom")}
            label={tr("hideDetails")}
            tool="input"
            action="trace.tool_toggle"
          />
        </ChatFoldBody>
      )}
      {!isResult && ev.workflowScript && (
        <div className="event-content">
          <MdBlock>{ev.workflowScript}</MdBlock>
        </div>
      )}
      {(isResult || hasResult || hasLiveOutput) && resultFold.mounted && result != null && (
        <ChatFoldBody
          body={resultFold.body}
          inner={resultFold.inner}
          open={resultOpen}
          className="tool-fold"
        >
          <div className="event-content event-result">
            {resultMarkdown ? (
              <MdBlock diagramSlot={isResult ? undefined : "result"}>{result}</MdBlock>
            ) : (
              <PlainToolResult text={result} />
            )}
          </div>
          {result && (
            <BottomCollapse
              onClick={() => toggleResult("bottom")}
              label={hasLiveOutput ? tr("hideOutput") : tr("hideResult")}
              tool="output"
              action="trace.tool_toggle"
            />
          )}
        </ChatFoldBody>
      )}
    </div>
  );
});

export function hasVisibleEventBody(ev: StreamEvent): boolean {
  return ev.kind !== "thinking" || !!ev.content.trim() || (ev.contentLength ?? 0) > 0;
}
