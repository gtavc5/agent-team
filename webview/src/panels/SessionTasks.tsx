import { isOutstandingSubagentStatus } from "../../../shared/subagent-status";
import { useEffect, useState } from "react";
import { isZh } from "../ui/i18n";
import { tPanel, usePanelT, type PanelMessageKey } from "../ui/i18n/panels";
import type { AgentInfo, Workspace } from "../domain/client";
import { Icon } from "../ui/Icon";
import { formatDuration } from "../ui/format";

export interface TaskActions {
  onStopTask: (workspaceId: string, agentId: string, taskId: string) => void;
  onEndAgent: (workspaceId: string, agentId: string) => void;
}

const TYPE_LABEL_KEY: Record<string, PanelMessageKey> = {
  local_bash: "taskTypeShell",
  local_agent: "taskTypeAgent",
  monitor: "taskTypeMonitor",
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
  const t = usePanelT();
  const now = useNow(1000);
  return (
    <div className="tp-tasks">
      {outstandingBackgroundTasks(a).map((task) => {
        const typeKey = TYPE_LABEL_KEY[task.type];
        return (
          <div key={task.id} className="tp-task">
            <span className="tp-type">{typeKey ? t(typeKey) : task.type}</span>
            <span className="clip tp-desc" title={task.description}>
              {task.description || task.id}
            </span>
            {task.status === "queued" && <span className="tp-when">{t("taskQueued")}</span>}
            {task.status !== "queued" && task.since > 0 && (
              <span className="tp-when">{elapsed(now - task.since)}</span>
            )}
            {task.cancellable !== false && (
              <button
                className="panel-btn danger ap-icon-action tp-stop"
                title={t("taskStopLabel", { target: task.description || task.id })}
                aria-label={t("taskStopLabel", { target: task.description || task.id })}
                onClick={() => actions.onStopTask(w.id, a.id, task.id)}
              >
                <Icon name="stop" />
              </button>
            )}
          </div>
        );
      })}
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

// A countdown to the minute; seconds only in the last one.
export function soon(ms: number): string {
  if (ms < 60_000) {
    if (!isZh()) return elapsed(ms);
    const secs = Math.max(0, Math.round(ms / 1000));
    return secs < 60 ? tPanel("durationSeconds", { secs }) : tPanel("durationMinutes", { mins: 1 });
  }
  const mins = Math.ceil(ms / 60_000);
  return mins < 60
    ? tPanel("durationMinutes", { mins })
    : tPanel("durationHoursMinutes", { hours: Math.floor(mins / 60), mins: mins % 60 });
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
