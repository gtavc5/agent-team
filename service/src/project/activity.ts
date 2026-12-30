import { indexIssues } from "../../../shared/board";
import type { WorkActivity, WorkLink } from "../../../shared/workspace-types";
import type { WorkScope } from "../workspace/types";
import type { WorkProbe } from "../workspace/work-source";
import type { ProjectBoard } from "./board";
import type { ProjectHost } from "./host";
import type { ReportJournalStore } from "./report-journal";
import { projectLead } from "./session-view";
import type { ProjectStore } from "./store";

export type WorkTarget = { objective: string } | { issue: string } | "summary";

interface Event {
  seq: number;
  workerId: string;
  kind: WorkActivity["kind"];
  scope: WorkScope;
  reportId?: string;
  inputId?: string;
  inspectReportId?: string;
  evidenceReportId?: string;
  skipped?: boolean;
}

// The journal owns ordering and silent verdicts. Only the selected durable
// message IDs go to the index worker, never whole workspace histories.
export async function projectActivity(
  id: string,
  target: WorkTarget,
  journal: ReportJournalStore,
  store: ProjectStore,
  board: ProjectBoard,
  host: ProjectHost,
): Promise<WorkActivity[]> {
  const lead = projectLead(host, store.get(id));
  if (!lead || lead.aside) throw new Error("Project unavailable");
  const member = (workerId: string) => {
    const w = host.workspace(workerId);
    const link = w?.projectLink;
    return !!w && !w.aside && link?.projectId === id && link.role === "worker" && !link.unreported;
  };
  const objectives = new Map(board.readableObjectives(id).map((o) => [o.id, o.instanceId]));
  const issueId = target !== "summary" && "issue" in target ? target.issue : undefined;
  const instance = () => {
    if (issueId === undefined) return;
    const entry = indexIssues(board.issues(id).list()).get(issueId);
    if (!entry || entry.duplicateModules) throw new Error("Issue unavailable");
    return entry.issue.instanceId ?? "";
  };
  const issueInstance = instance();
  if (target !== "summary" && "objective" in target && !objectives.has(target.objective))
    throw new Error("Objective unavailable");
  const reports = new Map(
    journal
      .list()
      .filter((r) => r.kind === "final")
      .map((r) => [r.reportId, r]),
  );
  const events: Event[] = [];
  for (const action of journal.workActions()) {
    if (action.leadWsId !== lead.id) continue;
    events.push({
      kind:
        action.action === "accept" || action.action === "rework"
          ? action.action
          : action.inspectReportId
            ? "inspect"
            : "dispatch",
      seq: action.seq ?? 0,
      workerId: action.workerWsId,
      scope: action,
      inputId: action.inputId,
      reportId: action.reportId,
      inspectReportId: action.inspectReportId,
      evidenceReportId: action.evidenceReportId,
      skipped: action.state === "skipped",
    });
  }
  for (const r of reports.values()) {
    if (!r.assignment) continue;
    events.push({
      kind: "report",
      seq: r.seq,
      workerId: r.workerWsId,
      scope: r.assignment,
      reportId: r.reportId,
      inspectReportId: r.assignment.inspectReportId,
      evidenceReportId: r.assignment.evidenceReportId,
    });
  }
  const selected: Event[] = [];
  const seen = new Set<string>();
  for (const event of events.sort((a, b) => b.seq - a.seq)) {
    // An independent inspection can have its own scope and also belongs
    // to the inspected work. It never reassigns the author's tasks.
    const inspected = event.inspectReportId && reports.get(event.inspectReportId)?.assignment;
    for (const scope of inspected ? [event.scope, inspected] : [event.scope]) {
      const oid = scope.objectiveId;
      if (
        oid &&
        (target === "summary" || "objective" in target) &&
        scope.objectiveInstanceId !== objectives.get(oid)
      )
        continue;
      if (target === "summary") {
        if (!oid || !objectives.has(oid) || seen.has(oid) || event.skipped) continue;
        seen.add(oid);
      } else if (
        "objective" in target
          ? oid !== target.objective
          : !scope.issueIds.includes(target.issue) ||
            scope.issueInstances?.[target.issue] !== issueInstance
      )
        continue;
      selected.push({ ...event, scope });
      if (target !== "summary") break;
    }
  }

  const checks: Array<{ probe: WorkProbe; link: WorkLink; actor: string }> = [];
  const items = selected.map((event): WorkActivity => {
    const { kind, workerId, seq, scope, skipped } = event;
    const links: WorkLink[] = [];
    const add = (kind: WorkLink["kind"], reportId?: string) => {
      const link: WorkLink = { kind, reportId, state: "unavailable" };
      links.push(link);
      if (!member(workerId)) return;
      const leadId = lead.id;
      if (kind === "dispatch" && event.inputId) {
        checks.push({
          probe: { leadId, workerId, messageId: event.inputId },
          link,
          actor: workerId,
        });
        return;
      }
      const r = reportId && reports.get(reportId);
      if (!r || r.source?.projectId !== id || r.source.leadWsId !== leadId || !member(r.workerWsId))
        return;
      if (typeof r.payload.text === "string") link.journalProjectId = id;
      if (r.reviewRoute?.resolvedInternally) {
        link.state = "delivered";
        link.workspaceId = r.workerWsId;
        return;
      }
      if (
        (r.leadDelivery.state === "pending" || r.leadDelivery.state === "held_for_review") &&
        !r.source.batchMessageId
      )
        link.state = "pending";
      checks.push({
        probe: {
          leadId,
          workerId: r.workerWsId,
          messageId: r.source.batchMessageId ?? r.leadMessageId,
          receipt: {
            reportId: r.reportId,
            batch: !!r.source.batchMessageId,
          },
        },
        link,
        actor: workerId,
      });
    };
    if (event.inputId) add("dispatch");
    if (event.reportId) add(kind === "report" ? "report" : "reviewed", event.reportId);
    if (event.inspectReportId) add("inspection", event.inspectReportId);
    if (event.evidenceReportId) add("evidence", event.evidenceReportId);
    return {
      seq,
      kind,
      workerId,
      objectiveId: scope.objectiveId,
      taskIds: scope.taskIds,
      issueIds: scope.issueIds,
      links,
      ...(skipped && { skipped }),
    };
  });
  const states = checks.length ? await host.history.workSources(checks.map((c) => c.probe)) : [];
  if (
    projectLead(host, store.get(id)) !== lead ||
    instance() !== issueInstance ||
    (target !== "summary" &&
      "objective" in target &&
      board.board(id).get(target.objective)?.instanceId !== objectives.get(target.objective))
  )
    throw new Error("Work changed");
  for (const [i, { probe, link, actor }] of checks.entries()) {
    if (!member(actor) || !member(probe.workerId)) {
      delete link.journalProjectId;
      link.state = "unavailable";
      continue;
    }
    if (states[i] === "unavailable") continue;
    // A verified legacy receipt is readable through the same report resolver.
    if (probe.receipt && states[i] === "delivered") link.journalProjectId = id;
    link.state = states[i];
    link.workspaceId = probe.receipt ? probe.leadId : probe.workerId;
    link.messageId = probe.messageId;
  }
  return items;
}
