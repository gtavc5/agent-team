import {
  useState,
  useCallback,
  useMemo,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  createContext,
  useContext,
} from "react";
import { telemetryTarget } from "../telemetryEvents";
import type { ReactNode } from "react";
import type { Message, MessageOrigin, AgentInfo, StreamEvent } from "../state/useServer";
import {
  hasOutstandingSubagents,
  SUBAGENT_KINDS,
  timelineBlocks,
  type TimelineBlock,
} from "./events";
import { SubagentTraceContext, useTracePage } from "./subagentTrace";
import { traceBytes, type TraceRow, type TraceWindow } from "../../../shared/subagent-trace";
import { isOutstandingSubagentStatus, type SubagentStatus } from "../../../shared/subagent-status";
import { ChatFoldBody, useChatFold } from "./useChatFold";
import { toolNameOf, toolSummary } from "../state/stream";
import { copySelectionAsMarkdown } from "./clipboard";
import { CodeBlock, CopyButton, FileRefCode, MdBlock, StreamingMdBlock } from "./markdown";
import { FileOpenContext } from "./fileRef";
import { LocalDayContext, parseLocalDayKey } from "./localDay";
import {
  TranscriptChoiceScope,
  useResetTranscriptChoices,
  useTranscriptChoice,
} from "./transcriptChoices";
import { DEFAULT_USER } from "../state/useServer";
import { Avatar, isImageAvatar } from "../workspace/avatar";
import {
  formatTokens,
  formatDuration,
  formatRunTime,
  formatMessageTime,
  formatFullDateTime,
} from "../format";
import { shortModel } from "../workspace/models";
import { t, useT, type ChatKey } from "../i18n/chat";
import { BannerItem, PanelActionItem, SessionLinkContext } from "./TimelineBanners";
import { PendingDeliveryStatus, QueuedBadge } from "./QueuedDelivery";
import { AgentHeading, MessageStatus, ReplyAvatar } from "./AgentMessageHeader";

export { BannerItem, SessionLinkContext } from "./TimelineBanners";
export { MessageBoundary } from "./MessageBoundary";

export function workerReportPrefix(content: string): string | undefined {
  return /^(Finished|Progress):(?=\r?\n|$)/.exec(content)?.[0];
}

function renderMentionContent(content: string, agents: AgentInfo[], workerAgent?: AgentInfo) {
  const match = content.match(/^@(\S+)(\s+|$)/);
  if (!match) {
    const workerPrefix = workerAgent && workerReportPrefix(content);
    return (
      <MdBlock workerAgent={workerPrefix ? workerAgent : undefined} workerPrefix={workerPrefix}>
        {content}
      </MdBlock>
    );
  }
  const mentionName = match[1];
  const rest = content.slice(match[0].length);
  const mentioned = agents.find((a) => a.name === mentionName);
  return (
    <>
      <span
        className="mention-pill"
        style={
          mentioned
            ? { background: `color-mix(in srgb, ${mentioned.color} 12%, transparent)` }
            : undefined
        }
      >
        @{mentionName}
      </span>
      {rest && <MdBlock>{rest}</MdBlock>}
    </>
  );
}

// The sender of a message another session delivered (the server names it
// the same way in quotes and forwards).
const ORIGIN_GLYPH: Record<MessageOrigin["role"], string> = {
  lead: "◆",
  peer: "◆",
  worker: "◇",
  panel: "▣",
};

export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return t("originLead");
  if (from.role === "panel") return t("originPanel", { name: from.name });
  return from.role === "peer" ? t("originPeer", { name: from.name }) : from.name;
}

// The message's turn is still running: a call left without a result by a
// stopped one (a restart) is not counted up for ever.
const TurnRunningContext = createContext(false);

// Tools that schedule the session's own future (ScheduleWakeup, cron) get a
// distinct chip so a "sleeping until X" step reads differently from work.
const SCHEDULE_TOOLS = new Set(["ScheduleWakeup", "CronCreate", "CronDelete"]);

function chipClassFor(toolName: string | null, kind: string): string {
  if (toolName && SCHEDULE_TOOLS.has(toolName)) return "chip-schedule";
  if (toolName?.startsWith("mcp__panel__")) return "chip-panel";
  return kind === "tool_use" ? "chip-tool" : `chip-${kind}`;
}

// MCP tools arrive as mcp__<server>__<tool>; the panel's own read as plain
// names.
export function chipLabelFor(toolName: string): string {
  if (toolName === "ScheduleWakeup") return t("wakeupChip");
  const mcp = toolName.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) return mcp[1] === "panel" ? mcp[2] : `${mcp[1]}/${mcp[2]}`;
  return toolName;
}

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

function useBottomCollapse(open: boolean, close: () => void) {
  const toggle = useRef<HTMLButtonElement>(null);
  const pending = useRef<{ scroller: HTMLElement | null; clipped: boolean } | null>(null);
  const topOfViewport = (scroller: HTMLElement | null) =>
    scroller ? scroller.getBoundingClientRect().top + scroller.clientTop : 0;

  useLayoutEffect(() => {
    const el = toggle.current;
    if (open || !pending.current || !el) return;
    const { scroller, clipped } = pending.current;
    pending.current = null;
    toggle.current?.focus({ preventScroll: true });
    if (!clipped) return;
    // Measure again after the body is removed: the browser may already have
    // clamped the scroll offset, particularly at the end of the transcript.
    const delta = el.getBoundingClientRect().top - topOfViewport(scroller);
    if (delta < 0) (scroller ?? window).scrollBy({ top: delta, behavior: "instant" });
  }, [open]);

  return {
    toggle,
    collapse: () => {
      const el = toggle.current;
      if (el) {
        let scroller = el.parentElement;
        while (scroller && !/^(auto|scroll|overlay)$/.test(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement;
        }
        pending.current = {
          scroller,
          clipped: el.getBoundingClientRect().top < topOfViewport(scroller),
        };
      }
      close();
    },
  };
}

function BottomCollapse({
  onClick,
  label,
  action,
}: {
  onClick: () => void;
  label: string;
  action: "trace.step_toggle" | "trace.subagent_toggle" | "trace.tool_toggle";
}) {
  const tool = action === "trace.tool_toggle";
  const button = (
    <button
      type="button"
      className={tool ? "btn-inline tool-collapse" : "trace-collapse"}
      {...telemetryTarget(action)}
      onClick={onClick}
    >
      <span aria-hidden="true">▴</span> {label}
    </button>
  );
  return tool ? button : <div className="trace-collapse-footer">{button}</div>;
}

function hasVisibleEventBody(ev: StreamEvent): boolean {
  return ev.kind !== "thinking" || !!ev.content.trim() || (ev.contentLength ?? 0) > 0;
}

const SUBAGENT_STATUS_ICONS: Record<SubagentStatus, string> = {
  queued: "◷",
  running: "↻",
  completed: "✓",
  failed: "✗",
  partial: "◐",
  paused: "Ⅱ",
  stopped: "◼",
  rejected: "⊘",
};

type TraceScope = {
  messageId: string;
  rootTaskId: string;
  path: readonly string[];
  revision: number;
};
const ROOT_TRACE_PATH: readonly string[] = [];
const LATEST_TRACE_PAGE: Pick<TraceWindow, "cursor" | "direction"> = {};

export const SubAgentItem = memo(function SubAgentItem({
  ev,
  messageId,
  traceParent,
  onCancel,
}: {
  ev: StreamEvent;
  messageId?: string;
  traceParent?: TraceScope;
  onCancel?: (taskId: string) => void;
}) {
  const tr = useT();
  const [open, setOpen] = useTranscriptChoice<boolean>("subagent", false);
  const reset = useResetTranscriptChoices();
  const fold = useChatFold(open);
  const activate = (edge: "top" | "bottom") => {
    fold.prepare(edge);
    if (open) reset("trace");
    setOpen(!open);
  };
  const sa = ev.subagent;
  const parentPath = traceParent?.path;
  const taskId = sa?.taskId;
  const path = useMemo(
    () => (parentPath && taskId ? [...parentPath, taskId] : ROOT_TRACE_PATH),
    [parentPath, taskId],
  );
  if (!sa) return null;
  const scope: TraceScope = {
    path,
    messageId: traceParent?.messageId ?? messageId ?? "",
    rootTaskId: traceParent?.rootTaskId ?? sa.taskId,
    revision: traceParent?.revision ?? sa.transcriptRevision ?? 0,
  };
  const status = sa.status ?? (ev.kind === "subagent_done" ? "failed" : "stopped");
  const outstanding = isOutstandingSubagentStatus(status);
  const statusTitle = tr(
    (
      {
        queued: "subagentStatusQueued",
        running: "subagentStatusRunning",
        completed: "subagentStatusCompleted",
        stopped: "subagentStatusStopped",
        failed: "subagentStatusFailed",
        partial: "subagentStatusPartial",
        paused: "subagentStatusPaused",
        rejected: "subagentStatusRejected",
      } as const
    )[status],
  );
  const ran = sa.durationMs ?? (outstanding ? undefined : sa.usage?.durationMs);
  const role = sa.description || tr("subagent");
  return (
    <div className={`subagent-item subagent-${status}`}>
      <div
        className="subagent-header"
        ref={fold.header}
        {...telemetryTarget("trace.subagent_toggle")}
        onClick={() => activate("top")}
      >
        <button
          type="button"
          className="events-toggle trace-header-toggle"
          ref={fold.toggle}
          aria-expanded={open}
          {...telemetryTarget("trace.subagent_toggle")}
          aria-label={open ? tr("collapseSubagent", { role }) : tr("expandSubagent", { role })}
        >
          <span className="trace-caret" aria-hidden="true">
            ▸
          </span>
        </button>
        <span className={`subagent-status-icon subagent-icon-${status}`} title={statusTitle}>
          {SUBAGENT_STATUS_ICONS[status]}
        </span>
        <span className="subagent-desc" title={role}>
          {role}
        </span>
        {sa.model && (
          <span className="subagent-model" title={sa.model}>
            {shortModel(sa.model)}
          </span>
        )}
        {sa.effort && (
          <span className="subagent-effort" title={tr("effortTitle", { effort: sa.effort })}>
            {sa.effort}
          </span>
        )}
        {ran != null && (
          <span className="subagent-time" title={tr("howLongRan")}>
            {formatRunTime(ran)}
          </span>
        )}
        {status === "running" && <span className="streaming-dot" />}
        {outstanding && sa.cancellable !== false && onCancel && (
          <button
            className="btn-cancel-subagent"
            title={tr("cancelSubagent")}
            onClick={(e) => {
              e.stopPropagation();
              onCancel(sa.taskId);
            }}
          >
            {tr("cancel")}
          </button>
        )}
      </div>
      {fold.mounted && (
        <ChatFoldBody
          body={fold.body}
          inner={fold.inner}
          open={open}
          className="subagent-details subagent-body"
        >
          <SubagentDetails scope={scope} active={open} onCollapse={() => activate("bottom")} />
        </ChatFoldBody>
      )}
    </div>
  );
});

function eventFromTraceRow(row: TraceRow): StreamEvent {
  const hiddenChild = !row.child && SUBAGENT_KINDS.has(row.kind);
  return {
    kind: row.kind === "omitted" || hiddenChild ? "notice" : row.kind,
    content: row.kind === "omitted" ? t("traceStepShortened") : row.content,
    toolName: row.toolName,
    toolUseId: row.toolUseId,
    toolResult: row.toolResult,
    isMarkdown: row.isMarkdown,
    toolResultIsMarkdown: row.toolResultIsMarkdown,
    ...(row.failed && (row.kind === "tool_use" ? { toolResultIsError: true } : { isError: true })),
    durationMs: row.durationMs,
    timeoutSeconds: row.timeoutSeconds,
    subagent: row.child,
  };
}

function SubagentDetails({
  scope,
  active,
  onCollapse,
}: {
  scope: TraceScope;
  active: boolean;
  onCollapse: () => void;
}) {
  const tr = useT();
  const connection = useContext(SubagentTraceContext);
  const workspaceId = connection?.workspaceId;
  const { messageId, rootTaskId, path, revision } = scope;
  const target = useMemo(
    () => (workspaceId && messageId ? { workspaceId, messageId, taskId: rootTaskId } : null),
    [workspaceId, messageId, rootTaskId],
  );
  const [cursor, setCursor] = useTranscriptChoice<Pick<TraceWindow, "cursor" | "direction">>(
    "trace-page",
    LATEST_TRACE_PAGE,
  );
  const window = useMemo(() => ({ ...cursor, ...(path.length ? { path } : {}) }), [cursor, path]);
  const { page, isNavigating, timedOut } = useTracePage(
    active ? connection : null,
    target,
    window,
    revision,
  );
  const projection = useMemo(() => {
    const events = page?.events.map(eventFromTraceRow) ?? [];
    return { blocks: timelineBlocks(events), indexes: new Map(events.map((ev, i) => [ev, i])) };
  }, [page]);
  const loading = !target
    ? tr("traceUnavailable")
    : connection?.epoch == null
      ? tr("offlineWaitingReconnect")
      : timedOut
        ? tr("traceTimedOut")
        : !page || (isNavigating && page.unavailable)
          ? tr("loadingTrace")
          : isNavigating
            ? tr("loadingPage")
            : page.unavailable
              ? tr("traceUnavailable")
              : null;
  const usage = page?.usage;
  const reset = () => setCursor(LATEST_TRACE_PAGE);
  return (
    <>
      {loading && (
        <div className="subagent-loading" role="status">
          {loading}
          {(timedOut || (!isNavigating && page?.unavailable)) && connection?.epoch != null && (
            <button
              type="button"
              className="btn-inline"
              {...telemetryTarget("trace.subagent_page")}
              onClick={() => setCursor({ ...cursor })}
            >
              {tr("retry")}
            </button>
          )}
        </div>
      )}
      {page && !page.unavailable && (
        <div
          className="subagent-trace-page"
          data-trace-entries={page.events.length}
          data-trace-bytes={traceBytes(page)}
        >
          {page.prompt && (
            <div className="subagent-prompt">
              <MdBlock>{page.prompt}</MdBlock>
            </div>
          )}
          {page.totalEvents > page.events.length && (
            <nav className="subagent-pagination" aria-label={tr("tracePages")}>
              <span>
                {page.events.length
                  ? tr("tracePageSteps", {
                      start: page.start + 1,
                      end: page.end,
                      total: page.totalEvents,
                    })
                  : tr("traceSteps", { total: page.totalEvents })}
              </span>
              <button
                type="button"
                className="btn-inline"
                {...telemetryTarget("trace.subagent_page")}
                disabled={!page.start || isNavigating || connection?.epoch == null}
                onClick={() => setCursor({ direction: "before", cursor: page.start })}
              >
                {tr("earlier")}
              </button>
              <button
                type="button"
                className="btn-inline"
                {...telemetryTarget("trace.subagent_page")}
                disabled={page.end >= page.totalEvents || isNavigating || connection?.epoch == null}
                onClick={() => setCursor({ direction: "after", cursor: page.end })}
              >
                {tr("newer")}
              </button>
              <button
                type="button"
                className="btn-inline"
                {...telemetryTarget("trace.subagent_page")}
                disabled={cursor.cursor == null || connection?.epoch == null}
                onClick={reset}
              >
                {tr("latest")}
              </button>
            </nav>
          )}
          {page.truncated && <div className="subagent-loading">{tr("traceShortened")}</div>}
          {!page.totalEvents && !page.prompt && !page.result && (
            <div className="subagent-loading">{tr("traceNoSteps")}</div>
          )}
          {projection.blocks.length > 0 && (
            <div className="subagent-events">
              {projection.blocks.flatMap((block, i) =>
                block.kind === "steps"
                  ? block.events.map((ev) => {
                      const key = `trace:${page.start + projection.indexes.get(ev)!}`;
                      return (
                        <TranscriptChoiceScope key={key} id={key}>
                          <EventItem ev={ev} />
                        </TranscriptChoiceScope>
                      );
                    })
                  : [
                      <TranscriptChoiceScope
                        key={`trace:${page.start}:${timelineBlockKey(block, i)}`}
                        id={`trace:${page.start}:${timelineBlockKey(block, i)}`}
                      >
                        <TimelineBlockItem block={block} traceParent={scope} />
                      </TranscriptChoiceScope>,
                    ],
              )}
            </div>
          )}
          {page.result && (
            <div className="subagent-summary">
              <MdBlock diagramSlot="result">{page.result}</MdBlock>
            </div>
          )}
          {usage && (
            <div className="subagent-usage">
              {usage.totalTokens != null
                ? tr("subagentUsage", {
                    tokens: formatTokens(usage.totalTokens),
                    tools: usage.toolUses,
                  })
                : tr("subagentUsageTools", { tools: usage.toolUses })}
            </div>
          )}
        </div>
      )}
      <BottomCollapse
        onClick={onCollapse}
        label={tr("collapseSubagentLabel")}
        action="trace.subagent_toggle"
      />
    </>
  );
}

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

function useElapsed(since: number | undefined): number {
  const now = Date.now();
  useRenderAt(since == null ? Infinity : nextSecondAt(now, since));
  return since == null ? 0 : elapsedSeconds(now, since);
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
function StepBox({
  events,
  live,
  liveSince,
  onLoadDetails,
  defaultOpen = false,
}: {
  events: StreamEvent[];
  live?: string;
  liveSince?: number;
  onLoadDetails?: () => void;
  defaultOpen?: boolean;
}) {
  const tr = useT();
  const [toggled, setToggled] = useTranscriptChoice<boolean | null>("steps", null);
  const reset = useResetTranscriptChoices();
  const hasBody = !!live?.trim() || events.some(hasVisibleEventBody);
  const open = hasBody && (toggled ?? defaultOpen);
  const close = () => {
    reset("step:");
    setToggled(false);
  };
  const fold = useChatFold(open);
  if (events.length === 0 && live == null && liveSince == null) return null;
  const toggle = () => {
    fold.prepare("top");
    if (open) close();
    else {
      onLoadDetails?.();
      setToggled(true);
    }
  };
  const tools = stepTools(events);
  const items = fold.mounted
    ? events.map((ev, i) => (
        <TranscriptChoiceScope key={i} id={`step:${i}`}>
          <EventItem ev={ev} onLoadDetails={onLoadDetails} />
        </TranscriptChoiceScope>
      ))
    : [];
  // The persisted event takes the same slot, preserving state inside its Markdown body.
  if (fold.mounted && live != null) {
    items.push(
      <TranscriptChoiceScope key={events.length} id={`step:${events.length}`}>
        <EventItem ev={{ kind: "thinking", content: live }} liveThinking />
      </TranscriptChoiceScope>,
    );
  }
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
          >
            <span className="trace-caret" aria-hidden="true">
              ▸
            </span>
          </button>
        ) : (
          <span className="trace-header-placeholder" aria-hidden="true" />
        )}
        {events.length > 0 && <span className="step-summary">{stepSummary(events, tr)}</span>}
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
}

// A segment's events in timeline order: each subagent card and banner is a
// boundary, so the step boxes between them count only what happened there.
type StepTimelineProps = {
  blocks: TimelineBlock[];
  messageId?: string;
  traceParent?: TraceScope;
  onCancelSubagent?: (taskId: string) => void;
  onLoadDetails?: () => void;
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

function StepTimeline({
  blocks,
  messageId,
  onCancelSubagent,
  onLoadDetails,
  defaultOpen = false,
  live,
  liveSince,
}: StepTimelineProps) {
  if ((live != null || liveSince != null) && blocks.at(-1)?.kind !== "steps") {
    blocks = [...blocks, { kind: "steps", events: [] }];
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
              onLoadDetails={onLoadDetails}
            />
          </TranscriptChoiceScope>
        );
      })}
    </>
  );
}

type TimelineCard = Exclude<TimelineBlock, { kind: "steps" }>;

function timelineBlockKey(block: TimelineCard, index: number): string {
  return block.kind === "subagent" ? `task-${block.ev.subagent!.taskId}` : `${block.kind}-${index}`;
}

function TimelineBlockItem({
  block,
  messageId,
  traceParent,
  onCancelSubagent,
  onLoadDetails,
}: Pick<StepTimelineProps, "messageId" | "traceParent" | "onCancelSubagent" | "onLoadDetails"> & {
  block: TimelineCard;
}) {
  switch (block.kind) {
    case "banner":
      return <BannerItem ev={block.ev} onLoadDetails={onLoadDetails} />;
    case "action":
      return <PanelActionItem ev={block.ev} action={block.action} onLoadDetails={onLoadDetails} />;
    case "subagent":
      return (
        <SubAgentItem
          ev={block.ev}
          messageId={messageId}
          traceParent={traceParent}
          onCancel={onCancelSubagent}
        />
      );
  }
}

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

const CALL_SHOWN_AFTER_S = 3;

function isRunningTool(e: StreamEvent): boolean {
  return (
    e.kind === "tool_use" && e.toolResult == null && e.resultLength == null && e.durationMs == null
  );
}

// A tool call still running or a subagent still working: the turn is not
// waiting on the model.
function workInFlight(events: StreamEvent[]): boolean {
  return events.some(isRunningTool) || hasOutstandingSubagents(events);
}

const WAIT_SHOWN_AFTER_S = 60;

function TurnFooter({
  msg,
  activity,
  detailEvents,
}: {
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
        <span className="turn-activity">{activity}</span>
      ) : call ? (
        <span className="turn-activity">
          <span>{chipLabelFor(toolNameOf(call) ?? tr("toolFallback"))}</span>{" "}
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

// One broken message (an old persisted event missing a field, an unexpected
// shape) must not blank the whole transcript.
// The server leads an agent's notices with its avatar ("avatars/Alice.jpg
// **Alice** joined the team"): an image, not text to show.
function systemAvatar(content: string): [string | null, string] {
  const m = /^(avatars\/[^\s]+\.(?:jpe?g|png|webp|gif)) (.*)$/is.exec(content);
  return m ? [m[1], m[2]] : [null, content];
}

const noComposerDraft = () => false;

export const MessageItem = memo(function MessageItem({
  user = DEFAULT_USER,
  msg,
  agents,
  workerAgent,
  compact,
  highlight,
  hasReply,
  onStartingRow,
  onQuote,
  workspaceId,
  onJumpToMessage,
  onJumpToWorkspaceMessage,
  onCancelSubagent,
  onCancelQueued,
  onSteerQueued,
  steerPending,
  composerHasDraft = noComposerDraft,
  onLoadDetails,
  onOpenWorkspace,
  onMentionAgent,
  isTurnTail = true,
}: {
  msg: Message;
  agents: AgentInfo[];
  workerAgent?: AgentInfo;
  user?: typeof DEFAULT_USER;
  compact?: boolean;
  highlight?: boolean;
  hasReply?: boolean;
  onStartingRow?: (row: HTMLDivElement | null) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onQuote?: (msg: Message) => void;
  workspaceId?: string;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToWorkspaceMessage?: (workspaceId: string, messageId: string) => void;
  onCancelSubagent?: (agentId: string, taskId: string) => void;
  onCancelQueued?: (message: Message) => void;
  onSteerQueued?: (workspaceId: string, messageId: string, expectedTurnId: string) => void;
  steerPending?: boolean;
  composerHasDraft?: () => boolean;
  onLoadDetails?: (messageId: string) => void;
  onMentionAgent?: (agent: AgentInfo) => void;
  isTurnTail?: boolean;
}) {
  const tr = useT();
  // Only wired while the message is a summary; once details arrive the
  // prop becomes undefined and the items render their bodies directly.
  const summarized = msg.detail === "summary";
  const handleLoadDetails = useMemo(
    () => (summarized && onLoadDetails ? () => onLoadDetails(msg.id) : undefined),
    [summarized, onLoadDetails, msg.id],
  );
  const outerLinks = useContext(SessionLinkContext);
  const localDayKey = useContext(LocalDayContext);
  const sessionLinks = useMemo(
    () => ({ ...outerLinks, ...(onOpenWorkspace && { open: onOpenWorkspace }) }),
    [outerLinks, onOpenWorkspace],
  );
  const agentId = msg.agentId;
  const handleCancelSubagent = useMemo(
    () =>
      onCancelSubagent && agentId
        ? (taskId: string) => onCancelSubagent(agentId, taskId)
        : undefined,
    [agentId, onCancelSubagent],
  );

  const isUser = msg.kind === "user";
  const starting = isUser && msg.status === "starting";
  const sending = isUser && msg.status === "dispatching";
  const pending = (starting || sending) && !hasReply && !msg.steering;
  const showStarting = pending && msg.pendingDelivery === "starting";
  const showSending = pending && msg.pendingDelivery === "sending";
  const queued = isUser && msg.status === "queued";
  const target =
    showStarting || (queued && msg.canPromote === true)
      ? agents.find((a) => a.id === msg.queuedFor)
      : undefined;
  const steerTurnId = queued && target?.steerTurnId;

  if (msg.kind === "system") {
    const [avatar, text] = systemAvatar(msg.content);
    return (
      <div id={`msg-${msg.id}`} className="system-message" tabIndex={-1}>
        {avatar && <img className="system-avatar" src={avatar} alt="" />}
        <div className="system-message-body">
          <MdBlock>{text}</MdBlock>
        </div>
      </div>
    );
  }

  const from = isUser ? msg.from : undefined;
  const agent = !isUser ? agents.find((a) => a.id === msg.agentId) : undefined;
  const streaming = msg.status === "streaming";
  const showMentionAction =
    !isUser && !streaming && !!agent && agents.length > 1 && isTurnTail && !!onMentionAgent;
  const deliveryClass =
    msg.status === "queued"
      ? " message-queued"
      : msg.status === "outcome_unknown"
        ? " message-outcome-unknown"
        : msg.status === "error"
          ? " message-error"
          : "";
  const events = msg.events ?? [];
  const detailEvents = events.filter(
    (e) => e.kind !== "text" && e.kind !== "text_delta" && e.kind !== "thinking_delta",
  );

  // Interleaved segments, using contentOffset to split msg.content. One
  // layout whatever has arrived so far: switching shapes when the first text
  // lands would remount the step boxes and fold whatever the reader opened.
  type Segment = { text: string; events: StreamEvent[] };
  const segments: Segment[] = [];
  const body = msg.content ?? "";
  // A thinking block that starts now lands at the current end of the text:
  // with the last events if no text followed them.
  let joinsLastEvents = false;
  if (!isUser && detailEvents.length === 0 && body) {
    segments.push({ text: body, events: [] });
  } else if (!isUser && detailEvents.length > 0) {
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
    const anyOffset = detailEvents.some((e) => e.contentOffset != null);
    const resolved = new Map<StreamEvent, number>();
    let last = 0;
    for (const e of detailEvents) {
      const taskId = e.subagent?.taskId;
      const own = taskId && startOffsets.has(taskId) ? startOffsets.get(taskId)! : e.contentOffset;
      const off = !anyOffset ? 0 : (own ?? last);
      resolved.set(e, off);
      last = off;
    }
    const offsetOf = (e: StreamEvent): number => resolved.get(e) ?? 0;
    const uniqueOffsets = [...new Set(detailEvents.map(offsetOf))].sort((a, b) => a - b);

    let prevOff = 0;
    for (const off of uniqueOffsets) {
      const text = body.substring(prevOff, off).trim();
      const evtsAtOff = detailEvents.filter((e) => offsetOf(e) === off);
      segments.push({ text, events: evtsAtOff });
      prevOff = off;
    }
    const trailing = body.substring(prevOff).trim();
    if (trailing || streaming) {
      segments.push({ text: trailing, events: [] });
    }
    joinsLastEvents = body.length === prevOff;
  }

  let tailAt = -1;
  if (!isUser && streaming) {
    if (segments.length === 0) segments.push({ text: "", events: [] });
    tailAt = joinsLastEvents ? segments.length - 2 : segments.length - 1;
  }
  const liveSince = msg.liveThinkingSince;
  const headerLiveSince = agent?.activity ? undefined : liveSince;
  const liveBlock = headerLiveSince != null ? (msg.liveThinking ?? "") : msg.closingThinking;
  const tailBlocks = tailAt >= 0 ? timelineBlocks(segments[tailAt].events) : [];

  const time = formatMessageTime(
    msg.timestamp,
    localDayKey ? parseLocalDayKey(localDayKey) : Date.now(),
  );
  const timeTitle = formatFullDateTime(msg.timestamp);

  const quoteButton =
    !isUser && onQuote && segments.length > 0 ? (
      <button
        type="button"
        className="btn-quote"
        {...telemetryTarget("chat.quote")}
        aria-label={tr("quoteMessage")}
        title={tr("quoteMessage")}
        onClick={() => onQuote(msg)}
      >
        ↩
      </button>
    ) : null;
  const copyBody =
    (msg.status === "done" || msg.status === "error" || msg.status === "outcome_unknown") &&
    body.trim();
  // Keep the timestamp and the delivery label in place until the copy action mounts.
  const reserveCopy = (starting || sending) && body.trim();
  const actions =
    !streaming && (quoteButton || copyBody || reserveCopy) ? (
      <div className="message-actions">
        {quoteButton}
        {copyBody && (
          <CopyButton className="btn-copy-message" label={tr("copyMessage")} text={() => body} />
        )}
      </div>
    ) : null;

  const forward = msg.forwardRef;
  const sourceId = forward?.workspaceId;
  const crossSession = sourceId && sourceId !== workspaceId;
  const jump = forward?.messageId && (crossSession ? onJumpToWorkspaceMessage : onJumpToMessage);
  const ForwardRef = jump ? "button" : "div";

  return (
    <SessionLinkContext.Provider value={sessionLinks}>
      <TurnRunningContext.Provider value={streaming}>
        <div
          id={`msg-${msg.id}`}
          tabIndex={-1}
          className={`message${isUser ? " message-user" : " message-agent"}${compact ? " message-compact" : ""}${highlight ? " message-highlight" : ""}${deliveryClass}`}
        >
          <div className="message-gutter">
            {compact ? null : from ? (
              <div className="avatar-from">{ORIGIN_GLYPH[from.role]}</div>
            ) : isUser ? (
              <div className="avatar-user">
                {isImageAvatar(user.avatar) ? (
                  <img
                    src={user.avatar}
                    alt={user.name}
                    style={{
                      width: "100%",
                      height: "100%",
                      borderRadius: "50%",
                      objectFit: "cover",
                    }}
                  />
                ) : (
                  user.avatar
                )}
              </div>
            ) : (
              <ReplyAvatar agent={agent} />
            )}
          </div>
          <div className="message-body">
            {!compact && (
              <div className="message-header">
                {isUser ? (
                  <>
                    {from && onOpenWorkspace ? (
                      <button
                        className="message-author from-author"
                        title={tr("openThatSession")}
                        onClick={() => onOpenWorkspace(from.workspaceId)}
                      >
                        {originLabel(from)}
                      </button>
                    ) : from ? (
                      <span className="message-author from-author">{originLabel(from)}</span>
                    ) : (
                      <span className="message-author user-author" title={user.name}>
                        {user.name}
                      </span>
                    )}
                    {(queued || (sending && msg.steering)) && (
                      <QueuedBadge
                        msg={msg}
                        hasDraft={composerHasDraft}
                        onCancel={onCancelQueued}
                        onSteer={
                          workspaceId && steerTurnId && onSteerQueued
                            ? () => onSteerQueued(workspaceId, msg.id, steerTurnId)
                            : undefined
                        }
                        steerPending={steerPending}
                      />
                    )}
                    <span className="message-time" title={timeTitle}>
                      {time}
                    </span>
                    {msg.triggerId && (
                      <span className="message-time message-scheduled">Scheduled</span>
                    )}
                    {!queued && !msg.steering && (
                      <span className="delivery-inline-slot">
                        {showSending && <PendingDeliveryStatus label={tr("sending")} />}
                      </span>
                    )}
                  </>
                ) : (
                  <AgentHeading
                    agent={agent}
                    model={msg.model}
                    time={time}
                    timeTitle={timeTitle}
                    streaming={streaming}
                  />
                )}
                {actions}
              </div>
            )}
            {compact && (
              <div className="compact-header">
                <span className="message-time" title={timeTitle}>
                  {time}
                </span>
                {streaming && <span className="streaming-dot" />}
                {actions}
              </div>
            )}
            {!isUser && <MessageStatus msg={msg} />}

            {msg.status === "outcome_unknown" && (
              <div className="delivery-status delivery-outcome-unknown" role="alert">
                <strong>{tr("deliveryUnknown")}</strong> {tr("deliveryUnknownBody")}
              </div>
            )}

            {forward && (
              <ForwardRef
                className="forward-ref"
                {...(jump && {
                  type: "button" as const,
                  title: tr("jumpQuoted"),
                  ...telemetryTarget("chat.quote_jump"),
                  "aria-label": tr("jumpQuotedFrom", {
                    author: forward.fromAgent,
                    preview: forward.preview,
                  }),
                  onClick: () =>
                    crossSession
                      ? onJumpToWorkspaceMessage?.(sourceId, forward.messageId)
                      : onJumpToMessage?.(forward.messageId),
                })}
              >
                <span className="forward-ref-icon">↩</span>
                <span className="forward-ref-agent">
                  <Avatar
                    avatar={forward.fromAvatar}
                    color={
                      (!crossSession && agents.find((a) => a.name === forward.fromAgent)?.color) ||
                      "transparent"
                    }
                    name={forward.fromAgent}
                    size={16}
                  />
                  {forward.fromAgent}
                </span>
                <span className="forward-ref-preview">{forward.preview}</span>
              </ForwardRef>
            )}

            {msg.images && msg.images.length > 0 && (
              <div className="msg-images">
                {msg.images.map((img, i) => (
                  <a key={i} href={img.url} target="_blank" rel="noopener noreferrer">
                    <img src={img.url} alt={img.name} />
                  </a>
                ))}
              </div>
            )}

            {isUser
              ? msg.content && (
                  <div className="message-content" onCopy={copySelectionAsMarkdown}>
                    {renderMentionContent(
                      msg.content,
                      agents,
                      from?.role === "worker" ? workerAgent : undefined,
                    )}
                  </div>
                )
              : segments.length > 0 && (
                  <div className="message-content" onCopy={copySelectionAsMarkdown}>
                    {segments.map((seg, si) => (
                      <div key={si}>
                        <TranscriptChoiceScope id={`segment:${si}`}>
                          {seg.text &&
                            (streaming ? (
                              <StreamingMdBlock>{seg.text}</StreamingMdBlock>
                            ) : (
                              <MdBlock>{seg.text}</MdBlock>
                            ))}
                          {(seg.events.length > 0 || si === tailAt) && (
                            <StepTimeline
                              blocks={si === tailAt ? tailBlocks : timelineBlocks(seg.events)}
                              messageId={msg.id}
                              onCancelSubagent={handleCancelSubagent}
                              onLoadDetails={handleLoadDetails}
                              live={si === tailAt ? liveBlock : undefined}
                              liveSince={si === tailAt ? headerLiveSince : undefined}
                            />
                          )}
                        </TranscriptChoiceScope>
                      </div>
                    ))}
                  </div>
                )}
            {!isUser && streaming && (
              <TurnFooter msg={msg} activity={agent?.activity} detailEvents={detailEvents} />
            )}
            {showMentionAction && (
              <div className="message-footer-actions">
                <button
                  type="button"
                  className="btn-mention-agent"
                  data-agent-id={agent.id}
                  title={tr("replyToAgent", { name: agent.name })}
                  aria-label={tr("replyToAgent", { name: agent.name })}
                  onClick={() => onMentionAgent(agent)}
                >
                  <span className="btn-mention-at" aria-hidden="true">
                    @
                  </span>
                  <span className="btn-mention-name">{agent.name}</span>
                </button>
              </div>
            )}
          </div>
        </div>
        {showStarting && (
          <div className="message message-agent message-starting" ref={onStartingRow}>
            <div className="message-gutter">
              <ReplyAvatar agent={target} />
            </div>
            <div className="message-body">
              <div className="message-header">
                <AgentHeading agent={target} starting />
              </div>
              {target && (
                <MessageStatus
                  msg={{ effort: target.effort ?? target.effectiveEffort, fast: target.fast }}
                />
              )}
            </div>
          </div>
        )}
      </TurnRunningContext.Provider>
    </SessionLinkContext.Provider>
  );
});
