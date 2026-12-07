import { isZh } from "../ui/i18n";
import { tWorkspace } from "../ui/i18n/workspace";
import type { Project, Workspace } from "../domain/client";
import { workspaceStatus } from "./workspaceStatus";

export type Attention = "yourTurn" | "missed" | "failed" | "unread";

export interface AttentionSummary {
  count: number;
  unread: number;
  yourTurn: number;
  missed: number;
  failed: number;
}

// A live dialog can require an answer even while the turn is still running.
export function sessionAttention(ws: Workspace): Attention | undefined {
  if (ws.schedules?.some(({ status }) => status === "missed")) return "missed";
  const status = workspaceStatus(ws);
  if (ws.lastResult === "failed" && status !== "working" && status !== "waiting") return "failed";
  if (ws.awaitsUser) return "yourTurn";
  if ((ws.unread ?? 0) > 0) return "unread";
}

export function summarizeAttention(
  workspaces: readonly Workspace[],
  activeWsId: string | null,
  projects: readonly Project[] = [],
): AttentionSummary {
  const archivedProjects = new Set(
    projects.filter((project) => project.archivedAt != null).map((project) => project.id),
  );
  const summary: AttentionSummary = { count: 0, unread: 0, yourTurn: 0, missed: 0, failed: 0 };
  for (const ws of workspaces) {
    if (
      ws.id === activeWsId ||
      ws.archivedAt != null ||
      (ws.projectLink && archivedProjects.has(ws.projectLink.projectId))
    )
      continue;
    const cue = sessionAttention(ws);
    if (!cue) continue;
    summary.count++;
    summary[cue]++;
  }
  return summary;
}

export function attentionBreakdown(summary: AttentionSummary): string {
  return [
    summary.missed && missedLabel(summary.missed),
    summary.failed && tWorkspace("failedCount", { count: summary.failed }),
    summary.yourTurn && tWorkspace("needYouCount", { count: summary.yourTurn }),
    summary.unread && tWorkspace("unreadCount", { count: summary.unread }),
  ]
    .filter(Boolean)
    .join(tWorkspace("gitListSep"));
}

function missedLabel(count: number): string {
  return tWorkspace("missedCount", { count });
}

export function collapsedAttention(workspaces: readonly Workspace[], activeWsId: string | null) {
  const counts = summarizeAttention(workspaces, activeWsId);
  if (!counts.count) return;
  const summary = attentionBreakdown(counts);
  const { yourTurn, missed, failed, unread } = counts;
  if (missed)
    return {
      category: "missed",
      label: missed === 1 ? tWorkspace("missedSchedule") : missedLabel(missed),
      summary,
    };
  if (failed)
    return {
      category: "failed",
      label:
        failed === 1 ? tWorkspace("failedSession") : tWorkspace("failedCount", { count: failed }),
      summary,
    };
  if (yourTurn)
    return {
      category: "yourTurn",
      label:
        yourTurn === 1
          ? tWorkspace("yourTurnStatus")
          : tWorkspace("needYouCount", { count: yourTurn }),
      summary,
    };
  return { category: "unread", label: tWorkspace("unreadCount", { count: unread }), summary };
}

export function describeAttention(summary: AttentionSummary, singularNoun = "session"): string {
  if (isZh()) {
    const noun = singularNoun === "background session" ? "后台会话" : "会话";
    if (summary.count === 0) return `没有需要关注的${noun}`;
    const needs = `${summary.count} 个${noun}需要关注`;
    const reasons = [
      summary.yourTurn && tWorkspace("needYouCount", { count: summary.yourTurn }),
      summary.missed && missedLabel(summary.missed),
      summary.failed && tWorkspace("failedCount", { count: summary.failed }),
      summary.unread && tWorkspace("unreadCount", { count: summary.unread }),
    ].filter(Boolean);
    return reasons.length ? `${needs}，其中${reasons.join("，")}` : needs;
  }
  if (summary.count === 0) return `no ${singularNoun}s need attention`;
  const sessions = `${summary.count} ${singularNoun}${summary.count === 1 ? "" : "s"}`;
  const needs = `${sessions} ${summary.count === 1 ? "needs" : "need"} attention`;
  return [
    needs,
    summary.missed && missedLabel(summary.missed),
    summary.failed && tWorkspace("failedCount", { count: summary.failed }),
    summary.yourTurn && `${summary.yourTurn} your turn`,
    summary.unread && tWorkspace("unreadCount", { count: summary.unread }),
  ]
    .filter(Boolean)
    .join(", ");
}
