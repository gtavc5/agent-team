import type { ContextUsage } from "./context-usage";
import type { SubagentStatus } from "./subagent-status";
import type { TraceUsage } from "./subagent-trace";

export interface ToolInput {
  tool: string;
  file_path?: string;
  old_string?: string;
  new_string?: string;
}

// Schedule and wakeup are notifications; skill marks an expanded user command.
export type NoticeLevel = "info" | "notice" | "warning" | "error" | "schedule" | "wakeup" | "skill";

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
  toolName?: string;
  level?: NoticeLevel;
  toolInput?: ToolInput;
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
  subagent?: SubAgentInfo;
  // Present on summary pages instead of the bodies.
  contentLength?: number;
  bodyLength?: number;
  resultLength?: number;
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
