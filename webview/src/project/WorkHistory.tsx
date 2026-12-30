import { createContext, useContext, useEffect, useState } from "react";
import type { WorkActivity, WorkLink } from "../../../shared/workspace-types";
import type { Project } from "../domain/client";
import type { SessionInfo } from "./board";
import { ReportReader } from "../chat/ReportReader";
import { Icon } from "../ui/Icon";

export const WorkContext = createContext<{
  project: Project;
  epoch?: number;
  sessions: Map<string, SessionInfo>;
  open: (workspaceId: string, messageId?: string) => void;
} | null>(null);

export function useActivity(kind: "summary" | "objective" | "issue", id?: string, enabled = true) {
  const { project, epoch, sessions } = useContext(WorkContext)!;
  const [result, setResult] = useState<{ key: string; items: WorkActivity[] | null }>();
  const query = new URLSearchParams({ project: project.id });
  if (kind !== "summary" && id) query.set(kind, id);
  const url = "api/project/work?" + query.toString();
  const key = [url, project.workRevision, epoch].join("|");
  const active = enabled && project.workRevision !== undefined;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const items = (await response.json()) as WorkActivity[];
        if (!controller.signal.aborted) setResult({ key, items });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ key, items: null });
      });
    return () => controller.abort();
  }, [active, url, key, sessions, project.objectives]);
  return !active ? [] : result?.key === key ? result.items : undefined;
}

const verbs = {
  dispatch: "Assigned",
  inspect: "Inspection",
  report: "Report",
  accept: "Accepted",
  rework: "Rework",
};
const labels = {
  dispatch: "Brief",
  report: "Report",
  reviewed: "Reviewed report",
  inspection: "Original report",
  evidence: "Evidence",
};

export function describeActivity(item: WorkActivity) {
  const source = item.links[0];
  const status =
    source?.state === "unavailable" && source.journalProjectId ? undefined : source?.state;
  if (item.skipped) return verbs[item.kind] + " · Not applied";
  return (
    verbs[item.kind] +
    (status && status !== "delivered"
      ? " · " + (status === "unavailable" ? "History unavailable" : status)
      : "")
  );
}

export function SourceLink({ link }: { link: WorkLink }) {
  const { open } = useContext(WorkContext)!;
  const { workspaceId, messageId } = link;
  const label = labels[link.kind];
  if (link.journalProjectId && link.reportId) {
    const jump = messageId ? "Open receipt" : "Open session";
    return (
      <ReportReader
        projectId={link.journalProjectId}
        reportId={link.reportId}
        label={label}
        showAuthor
      >
        {workspaceId && (
          <button
            type="button"
            className="btn-inline icon-btn bp-source"
            title={jump}
            aria-label={`${jump} · ${label}`}
            onClick={() => open(workspaceId, messageId)}
          >
            <Icon name="external" />
          </button>
        )}
      </ReportReader>
    );
  }
  if (!workspaceId || !messageId)
    return (
      <span className="bp-none">
        {label} · {link.state === "pending" ? "Pending" : "History unavailable"}
      </span>
    );
  return (
    <button
      type="button"
      className="btn-inline btn-quiet bp-source"
      title={link.reportId ?? messageId}
      onClick={() => open(workspaceId, messageId)}
    >
      {label}
      <Icon name="external" />
    </button>
  );
}

export function WorkHistory({ items }: { items: WorkActivity[] | null | undefined }) {
  const { sessions } = useContext(WorkContext)!;
  const [count, setCount] = useState(8);
  if (!items?.length)
    return (
      <p className="bp-none">
        {items === undefined
          ? "Loading history…"
          : items === null
            ? "History unavailable"
            : "No dispatches yet."}
      </p>
    );
  return (
    <>
      <ol className="bp-activity">
        {items.slice(0, count).map((item) => (
          <li key={item.seq}>
            <div className="bp-activity-line">
              <strong>
                {item.links[0]?.state === "unavailable" && !item.skipped
                  ? verbs[item.kind]
                  : describeActivity(item)}
              </strong>
              <span className="clip">{sessions.get(item.workerId)?.name ?? "Missing session"}</span>
            </div>
            <div className="bp-activity-line">
              <span className="bp-id">{[...item.taskIds, ...item.issueIds].join(", ")}</span>
              {item.links.map((link) => (
                <SourceLink key={link.kind} link={link} />
              ))}
            </div>
          </li>
        ))}
      </ol>
      {count < items.length && (
        <button className="btn-inline btn-quiet" type="button" onClick={() => setCount(count + 8)}>
          Show earlier activity
        </button>
      )}
    </>
  );
}

export function IssueActivity({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const items = useActivity("issue", id, open);
  return (
    <section className="bp-section">
      <button
        className="btn-inline btn-quiet bp-disclosure"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" />
        Work history
      </button>
      {open && <WorkHistory items={items} />}
    </section>
  );
}
