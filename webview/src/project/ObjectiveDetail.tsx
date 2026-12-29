import { STATUS_KEY, PRIORITY_KEY, TASK_STATE_KEY } from "./objectiveLabels";
import { tProject, useProjectT } from "../ui/i18n/project";
import { SourceLink, useActivity, WorkHistory } from "./WorkHistory";
import { InlineMd, NoLinks } from "../chat/markdown";
import type { Objective, ObjectiveStatus, TaskState } from "../domain/client";
import { formatRelative } from "../ui/format";
import type { SessionInfo } from "./board";
import { progress, type Relations } from "./board";
import { isOpen, issueSummary, type IssueEntry } from "./issues";
import { DetailHead, detailMarkdown, DetailPane, DetailSection, objectiveRef } from "./parts";

const TASK_MARK: Record<TaskState, string> = {
  todo: "○",
  doing: "◐",
  review: "◎",
  done: "●",
  dropped: "⊘",
};
export function ObjectiveDetail({
  objective: o,
  all,
  rel,
  sessions,
  issues,
  onSelect,
  onClose,
  onOpenSession,
  onOpenIssue,
}: {
  objective: Objective;
  all: Objective[];
  rel: Relations;
  sessions: Map<string, SessionInfo>;
  // Linked to it, by the issue, its group or its module.
  issues: IssueEntry[];
  onSelect: (id: string) => void;
  onClose: () => void;
  onOpenSession: (workspaceId: string) => void;
  onOpenIssue: (id: string) => void;
}) {
  const tr = useProjectT();
  const activity = useActivity("objective", o.id);
  const links = activity?.flatMap((item) => item.links);
  const byId = new Map(all.map((x) => [x.id, x]));
  const { done, total } = progress(o);
  const open = o.decisions.filter((d) => !d.outcome);
  const settled = o.decisions.filter((d) => d.outcome);
  // Dropped and kept as its title and the reason only.
  const kept =
    o.status === "dropped" && !o.goal && o.tasks.length === 0 && o.dependsOn.length === 0;
  const ref = (id: string) => {
    const target = byId.get(id);
    const title =
      target &&
      tr("objectiveRefTitle", {
        status: tr(STATUS_KEY[target.status]),
        note: target.archived ? tr("archivedParen") : "",
        detail: target.goal || target.reason || "",
      });
    return objectiveRef(id, target, onSelect, title, rel.blockedBy.includes(id));
  };
  const openIssues = issues.filter(isOpen);
  const accepted = issues.length - openIssues.length;
  const session = (id: string) => {
    const s = sessions.get(id);
    if (!s)
      return (
        <span className="bp-none" key={id}>
          Missing session
        </span>
      );
    return (
      <button
        key={id}
        className={`bp-session ss-${s.state}`}
        title={s.name}
        onClick={() => onOpenSession(id)}
      >
        <span className="bp-session-dot" />
        <span className="clip">{s.name}</span>
      </button>
    );
  };

  return (
    <DetailPane id="bp-objective-detail" label={o.title}>
      <DetailHead id={o.id} close={onClose} />
      <h2 className="bp-detail-title">
        <InlineMd>{o.title}</InlineMd>
      </h2>
      <div className="bp-meta">
        <span className={`bp-pill st-${o.status}`}>{tr(STATUS_KEY[o.status])}</span>
        {o.archived && <span className="bp-pill">{tr("archivedPill")}</span>}
        <span className={`bp-prio prio-${o.priority}`}>
          {tr("priorityDetail", { priority: tr(PRIORITY_KEY[o.priority]) })}
        </span>
        <span className="bp-updated">
          {tr("updatedRelative", { time: formatRelative(o.updatedAt) })}
        </span>
      </div>
      {o.reason && (
        <p className={`bp-reason st-${o.status}`}>
          <InlineMd>{o.reason}</InlineMd>
        </p>
      )}

      {o.goal && (
        <DetailSection title={tr("sectionGoal")}>
          <p className="bp-goal goal-mark">
            <InlineMd>{o.goal}</InlineMd>
          </p>
        </DetailSection>
      )}

      {!kept && (
        <DetailSection title={tr("sectionDependsOn")}>
          {o.dependsOn.length ? (
            <div className="bp-refs">{o.dependsOn.map(ref)}</div>
          ) : (
            <p className="bp-none">{tr("noDependencies")}</p>
          )}
        </DetailSection>
      )}
      {rel.unblocks.length > 0 && (
        <DetailSection title={tr("sectionNeededBy")}>
          <div className="bp-refs">{rel.unblocks.map(ref)}</div>
        </DetailSection>
      )}

      {o.context && (
        <DetailSection title={tr("sectionWhereItStands")}>
          {detailMarkdown(o.context)}
          {o.contextWritten !== undefined && (
            <p className="bp-updated bp-written">
              {o.contextCommit
                ? tr("writtenRelativeAt", {
                    time: formatRelative(o.contextWritten),
                    commit: o.contextCommit,
                  })
                : tr("writtenRelative", { time: formatRelative(o.contextWritten) })}
            </p>
          )}
        </DetailSection>
      )}

      {!kept && (
        <DetailSection title={tr("sectionTasks")} meta={total ? `${done}/${total}` : undefined}>
          {o.tasks.length ? (
            <ul className="bp-tasks">
              {o.tasks.map((t) => {
                const accepted =
                  t.reportId &&
                  activity?.some(
                    (item) =>
                      item.kind === "accept" &&
                      !item.skipped &&
                      item.taskIds.includes(t.id) &&
                      item.links.some(
                        (link) => link.kind === "reviewed" && link.reportId === t.reportId,
                      ),
                  );
                const source = links?.find((link) =>
                  t.reportId
                    ? link.reportId === t.reportId && link.kind === "report"
                    : t.assignmentId &&
                      link.kind === "dispatch" &&
                      link.messageId === t.assignmentId,
                );
                return (
                  <li key={t.id} className={`task-${t.state}`}>
                    <span className="bp-task-mark" title={tr(TASK_STATE_KEY[t.state])}>
                      {TASK_MARK[t.state]}
                    </span>
                    <span className="bp-task-text">
                      <InlineMd>{t.text}</InlineMd>
                      <span className="bp-task-status">
                        {t.id} · {t.state}
                        {accepted && " · accepted"}
                        {source ? (
                          <SourceLink link={source} />
                        ) : (
                          (t.assignmentId || t.reportId) &&
                          activity !== undefined &&
                          " · History unavailable"
                        )}
                      </span>
                    </span>
                    {t.session && session(t.session)}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="bp-none">{tr("noTasks")}</p>
          )}
        </DetailSection>
      )}

      {!kept && (activity === null || !!activity?.length || activity === undefined) && (
        <DetailSection title="Dispatch & review">
          <WorkHistory items={activity} />
        </DetailSection>
      )}

      {open.length > 0 && (
        <DetailSection title={tr("issueStateDecision")} meta={open.length}>
          <ul className="bp-decisions open">
            {open.map((d) => (
              <li key={d.id}>
                <InlineMd>{d.question}</InlineMd>
              </li>
            ))}
          </ul>
        </DetailSection>
      )}
      {settled.length > 0 && (
        <DetailSection title={tr("sectionSettled")}>
          <ul className="bp-decisions">
            {settled.map((d) => (
              <li key={d.id}>
                <span className="bp-question">
                  <InlineMd>{d.question}</InlineMd>
                </span>
                <span className="bp-outcome">
                  <InlineMd>{d.outcome ?? ""}</InlineMd>
                </span>
              </li>
            ))}
          </ul>
        </DetailSection>
      )}

      {issues.length > 0 && (
        <DetailSection title={tr("tabIssues")} meta={tr("openCount", { count: openIssues.length })}>
          {openIssues.length > 0 && (
            <ul className="bi-linked">
              {openIssues.map((e) => (
                <li key={e.issue.id}>
                  <button
                    className={`bi-ref is-${e.issue.state}`}
                    onClick={() => onOpenIssue(e.issue.id)}
                  >
                    <span className="clip bp-id">{e.issue.id}</span>
                    <NoLinks>
                      <span className="clip bi-ref-text">
                        <InlineMd>{issueSummary(e.issue.text)}</InlineMd>
                      </span>
                    </NoLinks>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {accepted > 0 && (
            <p className="bp-none">{tr("acceptedIssuesNote", { count: accepted })}</p>
          )}
        </DetailSection>
      )}

      {o.sessions.some((s) => sessions.has(s)) && (
        <DetailSection title={tr("sectionSessions")}>
          <div className="bp-refs">{o.sessions.map(session)}</div>
        </DetailSection>
      )}
      {o.notes && (
        <DetailSection title={tr("sectionNotes")}>{detailMarkdown(o.notes)}</DetailSection>
      )}
    </DetailPane>
  );
}

export const STATUS_LABEL = Object.fromEntries(
  Object.entries(STATUS_KEY).map(([k, key]) => [k, tProject(key, undefined, "en")]),
) as Record<ObjectiveStatus, string>;
