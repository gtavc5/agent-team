import type { ContextUsage } from "./context-usage";
import type { OutputSpeed } from "./output-speed";
import type { SubagentStatus } from "./subagent-status";
import type { TraceUsage } from "./subagent-trace";

export type ScheduleToolAction = "list" | "create" | "cancel" | "send_now" | "dismiss";

export interface ToolInput {
  tool: string;
  file_path?: string;
  old_string?: string;
  new_string?: string;
  scheduleAction?: ScheduleToolAction;
  runAt?: number;
}

// Schedule and wakeup are notifications; skill marks an expanded user command.
export type NoticeLevel = "info" | "notice" | "warning" | "error" | "schedule" | "wakeup" | "skill";

export type CompactPhase = "started" | "completed" | "failed";

export interface ThinkingStats {
  tokens: number;
  durationMs: number;
}

export interface SubAgentInfo {
  taskId: string;
  description: string;
  model?: string;
  effort?: string;
  agentType?: string;
  // SDK task type; absent on older records (all agents).
  taskType?: string;
  status?: SubagentStatus;
  lastTool?: string;
  usage?: TraceUsage;
  // From the task's start to its end, by our clock.
  durationMs?: number;
  summary?: string;
  transcriptRevision?: number;
  eventCount?: number;
  cancellable?: boolean;
}

export interface StreamEvent {
  kind: string;
  content: string;
  phase?: CompactPhase;
  toolName?: string;
  level?: NoticeLevel;
  toolInput?: ToolInput;
  // Summary pages omit the JSON arguments used to identify reply workflow calls.
  replyWorkflow?: true;
  step?: number;
  contentOffset?: number;
  backgroundToolActivity?: boolean;
  toolUseId?: string;
  isMarkdown?: boolean;
  // Pi Bash's configured limit, kept separate from elapsed durationMs.
  timeoutSeconds?: number;
  isError?: boolean;
  toolResult?: string;
  toolResultIsMarkdown?: boolean;
  toolResultIsError?: boolean;
  // Elapsed time of a thinking block or a tool call.
  durationMs?: number;
  // A closing thinking_delta immediately followed by a persisted thinking event.
  thinkingFollows?: true;
  // Start of a tool call or a live thinking block (ms since the epoch).
  startedAt?: number;
  waitingSince?: number | null;
  tokens?: number;
  // Null means unknown occupancy; omission leaves it unchanged.
  context?: ContextUsage | null;
  outputSpeed?: OutputSpeed;
  subagent?: SubAgentInfo;
  // Present on summary pages instead of the bodies.
  contentLength?: number;
  bodyLength?: number;
  resultLength?: number;
}

// Bounded in-flight thinking buffer shared by server projection and client hydration
// so reconnect snapshots and live streams converge on the same visible tail.
export const LIVE_THINKING_MAX_CHARS = 64 * 1024;
const LIVE_THINKING_TRUNCATED_PREFIX = "…";

export function appendLiveThinking(current: string, delta: string): string {
  if (!delta) return current;
  const combined = current + delta;
  if (combined.length <= LIVE_THINKING_MAX_CHARS) return combined;
  let body = combined.slice(-(LIVE_THINKING_MAX_CHARS - LIVE_THINKING_TRUNCATED_PREFIX.length));
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  if (body.length > 0 && body.charCodeAt(0) >= 0xdc00 && body.charCodeAt(0) <= 0xdfff) {
    body = body.slice(1);
  }
  return LIVE_THINKING_TRUNCATED_PREFIX + body;
}

// Some ACP providers interleave background tool notifications with a single text block.
// Summaries omit thinking bodies, so retain their placement independently of the text.
export function isBackgroundToolActivity(event: StreamEvent) {
  return (
    event.kind === "thinking" &&
    (event.backgroundToolActivity === true ||
      event.content?.trimStart().startsWith("[Antigravity tool:"))
  );
}

export function isCompletedCompactEvent(
  event: Pick<StreamEvent, "kind" | "content" | "phase">,
): boolean {
  if (event.kind !== "compact") return false;
  if (event.phase !== undefined) return event.phase === "completed";
  // Disk-compat fallback for persisted transcripts written before `phase` existed.
  return /^Context compacted\b/.test(event.content);
}
