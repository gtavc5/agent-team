import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import { useEffect, useState } from "react";
import type { AgentInfo, Workspace } from "../domain/client";
import { Icon } from "../ui/Icon";
import { formatDuration } from "../ui/format";

export interface TaskActions {
  onStopTask: (workspaceId: string, agentId: string, taskId: string) => void;
  onEndAgent: (workspaceId: string, agentId: string) => void;
}

const TYPE_LABEL: Record<string, string> = {
  local_bash: "shell",
  local_agent: "agent",
  monitor: "monitor",
};

// Work an agent has going on outside its turns: background commands and
// agents, each with its own stop. The chat's Stop ends a turn and leaves
// all of this running.
export function AgentTasks({
  session: w,
  agent: a,
  actions,
}: {
  session: Workspace;
  agent: AgentInfo;
  actions: TaskActions;
}) {
  const now = useNow(1000);
  return (
    <div className="tp-tasks">
      {outstandingBackgroundTasks(a).map((t) => (
        <div key={t.id} className="tp-task">
          <span className="tp-type">{TYPE_LABEL[t.type] ?? t.type}</span>
          <span className="clip tp-desc" title={t.description}>
            {t.description || t.id}
          </span>
          {t.status === "queued" && <span className="tp-when">Queued</span>}
          {t.status !== "queued" && t.since > 0 && (
            <span className="tp-when">{elapsed(now - t.since)}</span>
          )}
          {t.cancellable !== false && (
            <button
              className="panel-btn danger ap-icon-action tp-stop"
              title={`Cancel task: ${t.description || t.id}`}
              aria-label={`Cancel task: ${t.description || t.id}`}
              onClick={() => actions.onStopTask(w.id, a.id, t.id)}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function outstandingBackgroundTasks(a: AgentInfo) {
  return (a.backgroundTasks ?? []).filter(
    (t) => t.status == null || isOutstandingSubagentStatus(t.status),
  );
}

export function hasWork(a: AgentInfo): boolean {
  return outstandingBackgroundTasks(a).length > 0;
}

export function workCount(sessions: Workspace[]): number {
  let n = 0;
  for (const w of sessions) {
    if (w.archivedAt != null) continue;
    for (const a of w.agents) n += outstandingBackgroundTasks(a).length;
  }
  return n;
}

// Whole seconds: a clock ticking every second should not flicker tenths.
function elapsed(ms: number): string {
  return formatDuration(Math.max(0, Math.round(ms / 1000) * 1000));
}

// The time, refreshed every `ms` while mounted (elapsed times).
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
