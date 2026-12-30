import { indexIssues, linkedObjectives } from "../../../shared/board";
import { reportRange } from "../workspace/work-source";
import { isContextClearedMessage, type Assignment } from "../workspace/types";
import type { Workspace } from "../workspace/workspace";
import type { ProjectBoard } from "./board";
import type { ProjectHost } from "./host";
import type { ReportJournalStore } from "./report-journal";
import type { ProjectStore, Project } from "./store";
import { readNote } from "./notes";
import { projectLead } from "./session-view";
import { describeWork, outstandingAssignments } from "./work";

const PAGE = 4096;

// Page offsets count UTF-16 code units. Keep astral characters intact across pages.
function endOf(text: string, limit: number) {
  return limit < text.length && /[\uDC00-\uDFFF]/.test(text[limit])
    ? limit - 1
    : Math.min(limit, text.length);
}

function bounded(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, endOf(text, limit)) + " …[truncated]";
}

function blindFirstRound(a: Assignment) {
  return a.reviewRoute?.mode === "code_blind" && a.reviewRoute.round === 1;
}

function reportReferences(a: Assignment) {
  return blindFirstRound(a)
    ? []
    : [
        a.inspectReportId,
        a.reviewedReportId,
        a.evidenceReportId,
        a.reviewRoute?.priorEvidenceReportId,
      ].filter(Boolean);
}

function baseline(w: Workspace, agentId: string, inputId: string) {
  const agent = w.agents.get(agentId);
  if (!agent || agent.codexHandoff || agent.session.isCompacting) return;
  for (let i = w.messages.length - 1; i >= 0; i--) {
    const m = w.messages[i];
    if (m.id === inputId) continue;
    if (
      m.status === "outcome_unknown" ||
      isContextClearedMessage(m) ||
      m.events?.some((e) => e.kind === "compact")
    )
      return;
    if (m.assignment && m.status === "done") {
      const previous = m.assignment.baseline;
      return !m.assignment.stopped && previous?.agentId === agentId ? m.assignment : undefined;
    }
  }
}

// Inputs grant access to individual receipts, never to a worker's transcript.
// Both admission and later pages resolve against the project journal.
export class WorkContext {
  constructor(
    private readonly deps: {
      board: ProjectBoard;
      store: ProjectStore;
      host: ProjectHost;
      journal(id: string): ReportJournalStore;
      requireActive(id: string): Project;
    },
  ) {}

  resolve(id: string, reportId: string, reader: "worker" | "owner" = "worker") {
    const { host } = this.deps;
    const lead = projectLead(
      host,
      reader === "owner" ? this.deps.store.require(id) : this.deps.requireActive(id),
    );
    const found = this.deps
      .journal(id)
      .list()
      .filter((r) => r.reportId === reportId);
    const unavailable = new Error(`Report ${reportId} unavailable or ambiguous in this project`);
    const [report] = found;
    if (
      found.length !== 1 ||
      report.kind !== "final" ||
      !report.source ||
      report.source.projectId !== id ||
      !lead ||
      lead.id !== report.source.leadWsId ||
      lead.aside
    )
      throw unavailable;
    const author = host.workspace(report.workerWsId);
    const link = author?.projectLink;
    if (
      !author ||
      author.aside ||
      link?.projectId !== id ||
      link.role !== "worker" ||
      link.unreported
    )
      throw unavailable;
    const { text } = report.payload;
    if (typeof text === "string") return { report, text };
    // Older compactions discarded the body once the Lead received it.
    if (text !== undefined || !host.loadWorkspace(lead)) throw unavailable;
    const batch = report.source.batchMessageId;
    const rows = lead.messages.filter((m) => m.id === (batch ?? report.leadMessageId));
    const [row] = rows;
    const activeBatch = lead.leadOutage?.batch;
    const pairedReceipt = !batch && activeBatch?.admitted && activeBatch.reports.includes(reportId);
    if (
      rows.length !== 1 ||
      row.kind !== "user" ||
      (row.status !== "done" && !(row.status === "queued" && pairedReceipt))
    )
      throw unavailable;
    const range = reportRange(row, lead.id, author.id, { reportId, batch: !!batch });
    if (!range) throw unavailable;
    return { report, text: row.content.slice(range.start, range.end) };
  }

  page(worker: Workspace, reportId: string, offset: number) {
    const link = worker.projectLink;
    const { host, store } = this.deps;
    if (
      worker.aside ||
      link?.role !== "worker" ||
      link.unreported ||
      host.workspace(worker.id) !== worker ||
      !host.loadWorkspace(worker)
    )
      throw new Error("Report access unavailable");
    const lead = projectLead(host, store.get(link.projectId));
    if (
      !lead ||
      !worker.messages.some((m) => {
        const a = m.assignment;
        return (
          m.status === "done" &&
          m.from?.role === "lead" &&
          m.from.workspaceId === lead.id &&
          a &&
          !a.stopped &&
          a.assignmentId === m.id &&
          reportReferences(a).includes(reportId)
        );
      })
    )
      throw new Error("No delivered reference to this report");
    const { text } = this.resolve(link.projectId, reportId);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset !== endOf(text, offset))
      throw new Error("Invalid report offset");
    const end = endOf(text, offset + PAGE);
    return JSON.stringify({
      report_id: reportId,
      offset,
      text: text.slice(offset, end),
      next_offset: end < text.length ? end : null,
    });
  }

  // Rebuild the live assignment view after compaction or clear, including
  // reference IDs even when the original input was outside the retained tail.
  recall(w: Workspace, brief: boolean, excludeInput?: string) {
    const link = w.projectLink;
    if (link?.role !== "worker" || w.aside || link.unreported) return "";
    const id = link.projectId;
    const lead = projectLead(this.deps.host, this.deps.store.get(id));
    if (!lead) return "";
    const active = outstandingAssignments(w, lead.id, this.deps.journal(id)).filter(
      (a) => a.assignmentId !== excludeInput,
    );
    return bounded(
      active
        .slice(-3)
        .map((a) => {
          const input = w.findMessage(a.assignmentId)!;
          const refs = reportReferences(a);
          const header =
            `Assignment ${a.assignmentId} ${a.objectiveId ?? ""} ${a.taskIds.join(",")} ${a.issueIds.join(",")}` +
            (refs.length ? ` (current_task report_id: ${refs.join(", ")})` : "");
          try {
            return [header, bounded(input.content, brief ? 300 : 1000), this.context(w, a)].join(
              "\n",
            );
          } catch (error) {
            return `${header}\n${String(error)}`;
          }
        })
        .join("\n"),
      brief ? 2400 : 10000,
    );
  }

  prompt(w: Workspace, agentId: string, a: Assignment, reason: string) {
    const context = this.context(w, a, agentId);
    const route = a.reviewRoute;
    // A free-form assignment has no board criteria. Keep its original request
    // even if the reviewer is bound later, after implementation has started.
    if (!a.objectiveId && !a.issueIds.length && !a.inspectReportId && !a.reviewedReportId)
      a.criteria = [{ text: bounded(reason, 1400) }];
    const header = route
      ? `[From the project lead · review ${route.round}/${route.maxRounds} of "${route.authorName}" (${route.authorWsId})]`
      : a.reviewedReportId && a.evidenceReportId && a.reviewRound
        ? `[From the project lead · review ${a.reviewRound}/${a.review?.maxRounds ?? a.reviewRound} rework]`
        : "[From the project lead]";
    return `${header}\n\n${reason}${context ? "\n\n" + context : ""}`;
  }

  private context(w: Workspace, a: Assignment, agentId?: string) {
    const link = w.projectLink;
    if (
      !link ||
      link.role !== "worker" ||
      link.unreported ||
      w.aside ||
      this.deps.host.workspace(w.id) !== w
    )
      throw new Error("Assignment access unavailable");
    const id = link.projectId;
    if (
      !a.objectiveId &&
      !a.issueIds.length &&
      !a.inspectReportId &&
      !a.reviewedReportId &&
      !a.review &&
      !a.reviewRoute
    )
      return "";
    const prior = agentId ? baseline(w, agentId, a.assignmentId) : undefined;
    const previous = prior?.baseline?.fields;
    const fields: Record<string, string> = {};
    const changes: string[] = [];
    const field = (name: string, value: string, limit: number) => {
      if (!value) return;
      const line = name + ": " + bounded(value, limit);
      fields[name] = line;
      if (previous?.[name] !== line) changes.push(line);
    };
    const inspect = a.inspectReportId && this.resolve(id, a.inspectReportId);
    const reviewed = a.reviewedReportId && this.resolve(id, a.reviewedReportId);
    const evidence = a.evidenceReportId && this.resolve(id, a.evidenceReportId);
    const original = inspect
      ? inspect.report.assignment
      : reviewed
        ? reviewed.report.assignment
        : undefined;
    const objectiveId = a.objectiveId ?? (link.isolated ? undefined : original?.objectiveId);
    const { board, store } = this.deps;
    const current = objectiveId ? board.board(id).get(objectiveId) : undefined;
    const instance = a.objectiveId ? a.objectiveInstanceId : original?.objectiveInstanceId;
    const queuedOrRecalled = !!w.findMessage(a.assignmentId);
    const o =
      current &&
      (current.instanceId === instance ||
        (a.objectiveId && !current.instanceId && !queuedOrRecalled))
        ? current
        : undefined;
    const criteria: NonNullable<Assignment["criteria"]> = [];
    const tasks = a.taskIds.map((key) => {
      const task = o?.tasks.find((t) => t.id === key);
      if (
        !task ||
        (queuedOrRecalled &&
          (task.assignmentId !== a.assignmentId || task.session !== w.id || task.state !== "doing"))
      )
        throw new Error(`Assignment target ${key} unavailable or changed`);
      return `${key} ${task.text}`;
    });
    if (objectiveId && !o) field("Missing objective", objectiveId, 160);
    if (o) {
      field("Goal", o.goal, 1200);
      if (a.objectiveId) criteria.push({ text: bounded(o.goal, 1200) });
      if (!link.isolated) {
        let decisionBudget = 1400;
        for (const d of o.decisions) {
          if (!d.outcome || decisionBudget <= 0) continue;
          const value = `${d.question} → ${d.outcome}`;
          field(`Decision ${d.id}`, value, decisionBudget);
          decisionBudget -= d.id.length + value.length + 12;
        }
        const versions: Record<string, string> = Object.create(null) as Record<string, string>;
        let noteBudget = 1200;
        for (const match of (o.notes ?? "").matchAll(
          /(?:^|[\s(])(?:note:|notes\/)([\w.-]+?)(?:\.md)?(?:@([a-f0-9]{16}))?(?=$|[\s),;])/g,
        )) {
          const [, slug, pinned] = match;
          // Reserve room for both versions before promising a reference.
          if (noteBudget < 2 * slug.length + 200) break;
          const key = `Note ${slug}`;
          let value: string;
          try {
            const note = readNote(store.notesDir(id), slug);
            versions[slug] = note.version;
            const cited =
              original?.noteVersions?.[slug] ??
              (!agentId ? a.noteVersions?.[slug] : undefined) ??
              prior?.noteVersions?.[slug] ??
              pinned;
            const labels = ["current"];
            if (pinned && pinned !== note.version && pinned !== cited)
              labels.push("objective pin " + pinned);
            if (cited && cited !== note.version)
              labels.push(`changed since referenced ${cited}, historical contents unavailable`);
            value = `${slug}@${note.version} (${labels.join(", ")}) ${bounded(note.content, 240)}`;
          } catch {
            value = "unavailable";
          }
          field(key, value, noteBudget);
          noteBudget -= key.length + value.length + 3;
        }
        if (agentId) a.noteVersions = versions;
      }
    }
    if (inspect && original && (!link.isolated || a.reviewRoute)) {
      const scoped = original.criteria?.filter(
        (c) => !link.isolated || c.task || c.issue || !original.objectiveId,
      );
      field("Reported criteria", scoped?.map((c) => c.text).join("\n") ?? "", 2400);
    }
    if (reviewed && !a.objectiveId && !a.issueIds.length && original?.criteria)
      criteria.push(...original.criteria);
    let taskBudget = 1400;
    for (const [i, text] of tasks.entries()) {
      if (taskBudget <= 0) break;
      criteria.push({ task: a.taskIds[i], text: bounded(text, taskBudget) });
      taskBudget -= text.length + 1;
    }
    if (a.issueIds.length || (o && !link.isolated)) {
      const byId = indexIssues(board.issues(id).list());
      const issues = new Set(a.issueIds);
      if (o && !link.isolated)
        for (const [key, at] of byId) if (linkedObjectives(at).includes(o.id)) issues.add(key);
      let budget = 1500;
      for (const key of issues) {
        const entry = byId.get(key);
        const assigned = a.issueIds.includes(key);
        if (
          !entry ||
          entry.duplicateModules ||
          (assigned && (entry.issue.instanceId ?? "") !== a.issueInstances?.[key])
        ) {
          if (assigned) throw new Error(`Assignment issue ${key} unavailable or changed`);
          continue;
        }
        if (budget <= 0) continue;
        const { issue } = entry;
        const value = bounded(`[${issue.state}] ${issue.text}`, Math.min(360, budget));
        field(`Issue ${key}`, value, value.length);
        if (assigned) criteria.push({ issue: key, text: `${key} ${value}` });
        budget -= key.length + value.length + 9;
      }
    }
    if (agentId) {
      a.criteria = criteria;
      a.baseline = { agentId, fields };
    }
    if (previous)
      for (const key of Object.keys(previous))
        if (!fields[key]) changes.push(`${key}: no longer in scope`);
    const action = inspect ? "Inspect" : reviewed ? "Rework" : "Assignment";
    const scope =
      a.reviewRoute && original
        ? describeWork(original)
        : [a.objectiveId, ...tasks, ...a.issueIds].filter(Boolean).join(" ");
    const out = [
      `[Work Context · ${previous ? "changes" : "full"}]`,
      bounded(scope ? action + " " + scope : action, 1400),
      ...changes,
    ];
    if (a.review) {
      const reviewerName = this.deps.host.workspace(a.review.sessionId)?.name ?? a.review.sessionId;
      out.push(
        a.review.mode === "code_blind"
          ? `Host review: code_blind (max ${a.review.maxRounds} rounds) via "${reviewerName}" (${a.review.sessionId}). finish_task requires a clean tracked tree. The host routes the committed diff at delivery, so skip internal subagent(reviewer) delegation.`
          : `Host review: report_challenge (max ${a.review.maxRounds} rounds) via "${reviewerName}" (${a.review.sessionId}). On finish_task, your report will be routed directly to the reviewer.`,
      );
    }
    const route = a.reviewRoute;
    const blind = blindFirstRound(a);
    if (route) {
      out.push(
        `Host review: ${route.mode} (round ${route.round}/${route.maxRounds}). finish_task verdict="pass", "rework", or "escalate".`,
      );
      if (blind) out.push("Author narrative is omitted for blind review.");
      const candidate = route.candidate;
      if (candidate) {
        const tracked =
          candidate.trackedClean === undefined
            ? "unknown"
            : candidate.trackedClean
              ? "clean"
              : "dirty";
        out.push(
          `At submission: cwd=${candidate.cwd} branch=${candidate.branch ?? "unknown"} HEAD=${candidate.headSha ?? "unknown"} tracked=${tracked}`,
        );
      }
      if (inspect && inspect.report.payload.userContext) {
        // Only the first line is a generated header. Older receipts included
        // session navigation there, which isolated reviewers cannot use.
        out.push(
          inspect.report.payload.userContext.replace(
            /^(.*)\. Evidence only\. Use read_session\(.*\)\./,
            "$1.",
          ),
        );
      }
      if (route.git) {
        const g = route.git;
        const range =
          g.previousHeadSha && !g.rebased
            ? `${g.previousHeadSha}..${g.headSha}`
            : `${g.baseSha}..${g.headSha}`;
        out.push(
          `Git range: base=${g.baseSha} head=${g.headSha}${g.previousHeadSha ? ` prev=${g.previousHeadSha}` : ""}${g.rebased ? " (rebased)" : ""}`,
          `${g.previousHeadSha && !g.rebased ? "incremental diff" : "Full diff"}: git -C ${JSON.stringify(g.cwd)} diff ${range}`,
        );
        if (g.diffStat) out.push(`Diff stat:\n${g.diffStat}`);
        if (g.diffExcerpt) out.push(`Diff:\n${g.diffExcerpt}`);
      }
    }
    let priorEvidence;
    if (!blind && route?.priorEvidenceReportId) {
      try {
        priorEvidence = this.resolve(id, route.priorEvidenceReportId);
      } catch {
        // Previous reviewers can stop reporting without invalidating the current submission.
        out.push(`Prior review report ${route.priorEvidenceReportId} unavailable.`);
      }
    }
    for (const [label, source] of [
      ["Inspect", blind ? undefined : inspect],
      ["Prior review", priorEvidence],
      ["Rework", reviewed],
      ["Evidence", evidence],
    ] as const) {
      if (!source) continue;
      const { report, text } = source;
      const inline = label !== "Rework" || !previous;
      out.push(`${label} report ${report.reportId} (current_task report_id="${report.reportId}")`);
      if (inline)
        out.push(
          text.length <= PAGE
            ? text
            : `[Excerpt, full text via current_task]\n${text.slice(0, endOf(text, PAGE))}`,
        );
    }
    return out.join("\n");
  }
}
