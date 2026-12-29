import type { WorkActivity } from "../../../shared/workspace-types";
import { useActivity, describeActivity } from "./WorkHistory";
import type { ReactNode, RefObject } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { InlineMd } from "../chat/markdown";
import type { Objective, ObjectiveStatus, Project } from "../domain/client";
import { formatRelative } from "../ui/format";
import type { SessionInfo } from "./board";
import {
  primaryObjectiveId,
  rankBoardItems,
  scoreObjective,
  areaCounts,
  compareObjectives,
  isBroken,
  layout,
  matches,
  openDecisions,
  progress,
  reach,
  relations,
  stage,
  type BoardFilter,
  type Relations,
} from "./board";
import { isOpen, type IssueEntry } from "./issues";
import { ObjectiveDetail } from "./ObjectiveDetail";
import { STATUS_KEY, PRIORITY_KEY, STAGE_KEY } from "./objectiveLabels";
import { useProjectT } from "../ui/i18n/project";
import { brokenFile, FilterChip } from "./parts";
const STATUSES: ObjectiveStatus[] = ["active", "later", "done", "dropped"];
const NO_ISSUES: IssueEntry[] = [];

export function useObjectiveBoard(
  project: Project,
  activate: () => void,
  sessionId?: string | null,
) {
  const [view, setView] = useState<"list" | "graph">("list");
  const [selected, setSelected] = useState(() =>
    sessionId ? primaryObjectiveId(sessionId, project.objectives) : null,
  );
  const [filter, setFilter] = useState<BoardFilter>(() => {
    const target = project.objectives.find((o) => o.id === selected);
    const status = target && !isBroken(target) ? target.status : null;
    return {
      area: null,
      statuses:
        status === "done" || status === "dropped"
          ? ["active", "later", status]
          : ["active", "later"],
      search: "",
      archive: !!target && !isBroken(target) && !!target.archived,
    };
  });
  const objectives = useMemo(
    () => project.objectives.filter((o): o is Objective => !isBroken(o)),
    [project.objectives],
  );
  const rel = useMemo(() => relations(objectives), [objectives]);
  const ranked = useMemo(
    () => rankBoardItems([...objectives].sort(compareObjectives), filter.search, scoreObjective),
    [objectives, filter.search],
  );
  const shown = useMemo(() => ranked.filter((o) => matches(o, filter)), [ranked, filter]);
  const current = objectives.find((o) => o.id === selected) ?? null;
  const onBoard = ranked.filter((o) => !o.archived && (!filter.area || o.area === filter.area));
  const counts = Object.fromEntries(
    STATUSES.map((s) => [s, onBoard.filter((o) => o.status === s).length]),
  ) as Record<ObjectiveStatus, number>;
  const archivedCount = objectives.filter((o) => o.archived).length;

  // A selection whose objective is gone (deleted by the lead) is dropped, so
  // it neither swallows the next Escape nor comes back by itself.
  useEffect(() => {
    if (selected && !current) setSelected(null);
  }, [selected, current]);
  // So is the archive once its last objective is deleted: its filter goes
  // with it.
  useEffect(() => {
    if (filter.archive && archivedCount === 0) setFilter((f) => ({ ...f, archive: false }));
  }, [filter.archive, archivedCount]);

  const openObjective = (id: string) => {
    const o = objectives.find((x) => x.id === id);
    activate();
    setSelected(id);
    // One the filter hides is shown: its archive or its status, all areas.
    if (o && !shown.includes(o)) {
      setFilter({
        area: null,
        statuses: [...new Set([...filter.statuses, o.status])],
        search: "",
        archive: !!o.archived,
      });
    }
  };
  return {
    objectives,
    ranked,
    shown,
    current,
    rel,
    view,
    setView,
    filter,
    setFilter,
    counts,
    archivedCount,
    selected,
    setSelected,
    openObjective,
  };
}

export function ObjectiveNav({ state }: { state: ReturnType<typeof useObjectiveBoard> }) {
  const tr = useProjectT();
  const { objectives, ranked, filter, counts, archivedCount, setFilter, setSelected } = state;
  const toggleStatus = (s: ObjectiveStatus) =>
    setFilter((f) => ({
      ...f,
      statuses: f.statuses.includes(s) ? f.statuses.filter((x) => x !== s) : [...f.statuses, s],
    }));
  const inView = ranked.filter((o) => matches(o, { ...filter, area: null })).length;

  return (
    <nav className="bp-nav" aria-label={tr("filtersLabel")}>
      <div className="bp-areas">
        <button
          className={`bp-area${filter.area === null ? " active" : ""}`}
          aria-pressed={filter.area === null}
          onClick={() => setFilter((f) => ({ ...f, area: null }))}
        >
          <span className="bp-area-name">{tr("allAreas")}</span>
          <span className="bp-count">{inView}</span>
        </button>
        {areaCounts(objectives, ranked, filter).map((a) => (
          <button
            key={a.area}
            className={`bp-area${filter.area === a.area ? " active" : ""}${a.count ? "" : " empty"}`}
            aria-pressed={filter.area === a.area}
            onClick={() => setFilter((f) => ({ ...f, area: a.area }))}
          >
            <span className="bp-area-name">{a.area}</span>
            <span className="bp-count">{a.count}</span>
          </button>
        ))}
      </div>
      <div className="bp-filters">
        <div className="bp-statuses" role="group" aria-label={tr("statusGroupLabel")}>
          {STATUSES.map((s) => (
            <FilterChip
              key={s}
              label={tr(STATUS_KEY[s])}
              count={counts[s]}
              pressed={!filter.archive && filter.statuses.includes(s)}
              disabled={filter.archive}
              onClick={() => toggleStatus(s)}
            />
          ))}
          {archivedCount > 0 && (
            <FilterChip
              className="bp-archive-toggle"
              label={tr("archiveFilterLabel")}
              count={archivedCount}
              pressed={filter.archive}
              onClick={() => {
                setSelected(null);
                setFilter((f) => ({ ...f, archive: !f.archive }));
              }}
            />
          )}
        </div>
      </div>
    </nav>
  );
}

export function ObjectiveBoard({
  children,
  project,
  state,
  sessions,
  byObjective,
  mainRef,
  links,
  onOpenSession,
  onOpenIssue,
}: {
  children: ReactNode;
  project: Project;
  state: ReturnType<typeof useObjectiveBoard>;
  sessions: Map<string, SessionInfo>;
  byObjective: Map<string, IssueEntry[]>;
  mainRef: RefObject<HTMLElement | null>;
  links: (children: ReactNode) => ReactNode;
  onOpenSession: (workspaceId: string) => void;
  onOpenIssue: (id: string) => void;
}) {
  const tr = useProjectT();
  const { objectives, shown, current, rel, view, filter, selected, setSelected } = state;
  const broken = project.objectives.filter(isBroken);
  return (
    <div className="bp-body">
      {children}

      <main className="bp-main" ref={mainRef}>
        {!filter.archive && broken.map(brokenFile)}
        {objectives.length === 0 ? (
          broken.length === 0 && <div className="bp-empty">{tr("emptyObjectives")}</div>
        ) : shown.length === 0 ? (
          <div className="bp-empty">
            {filter.archive && !filter.search && !filter.area
              ? tr("nothingArchived")
              : tr("nothingMatches")}
          </div>
        ) : view === "list" || filter.archive ? (
          <ObjectiveList
            objectives={shown}
            rel={rel}
            grouped={filter.area === null}
            searching={!!filter.search.trim()}
            selected={selected}
            sessions={sessions}
            issues={byObjective}
            onSelect={setSelected}
          />
        ) : (
          <DependencyGraph
            objectives={shown}
            rel={rel}
            selected={selected}
            onSelect={setSelected}
          />
        )}
      </main>

      {current &&
        links(
          <ObjectiveDetail
            key={current.id}
            objective={current}
            all={objectives}
            rel={rel.get(current.id)!}
            sessions={sessions}
            issues={byObjective.get(current.id) ?? NO_ISSUES}
            onSelect={setSelected}
            onClose={() => setSelected(null)}
            onOpenSession={onOpenSession}
            onOpenIssue={onOpenIssue}
          />,
        )}
    </div>
  );
}

// Brings the element for `id` into view inside its scroller.
function reveal(root: HTMLElement | null, id: string | null): void {
  if (!root || !id) return;
  const el = [...root.querySelectorAll<HTMLElement>("[data-objective]")].find(
    (e) => e.dataset.objective === id,
  );
  el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function ObjectiveList({
  objectives,
  rel,
  grouped,
  searching,
  selected,
  sessions,
  issues,
  onSelect,
}: {
  objectives: Objective[];
  rel: Map<string, Relations>;
  grouped: boolean;
  searching: boolean;
  selected: string | null;
  sessions: Map<string, SessionInfo>;
  issues: Map<string, IssueEntry[]>;
  onSelect: (id: string) => void;
}) {
  const latest = useActivity("summary");
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => reveal(boxRef.current, selected), [selected]);
  const areas = [...new Set(objectives.map((o) => o.area))];
  if (!searching) areas.sort();
  const groups = grouped
    ? areas.map((area) => ({ area, items: objectives.filter((o) => o.area === area) }))
    : [{ area: null, items: objectives }];
  return (
    <div ref={boxRef}>
      {groups.map((g) => (
        <section key={g.area ?? ""} className="bp-group">
          {g.area && <h3 className="bp-group-title">{g.area}</h3>}
          <div className="bp-cards">
            {g.items.map((o) => (
              <ObjectiveCard
                key={o.id}
                objective={o}
                latest={latest === null ? null : latest?.find((item) => item.objectiveId === o.id)}
                rel={rel.get(o.id)!}
                selected={o.id === selected}
                sessions={sessions}
                openIssues={issues.get(o.id)?.filter(isOpen).length ?? 0}
                onSelect={onSelect}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function ObjectiveCard({
  objective: o,
  latest,
  rel,
  selected,
  sessions,
  openIssues,
  onSelect,
}: {
  objective: Objective;
  latest?: WorkActivity | null;
  rel: Relations;
  selected: boolean;
  sessions: Map<string, SessionInfo>;
  openIssues: number;
  onSelect: (id: string) => void;
}) {
  const tr = useProjectT();
  const { done, total } = progress(o);
  const toDecide = openDecisions(o);
  const st = o.archived ? null : stage(o, rel);
  const assigned = [
    ...new Set([
      ...o.sessions,
      ...o.tasks.flatMap((t) => (t.session && t.state !== "dropped" ? [t.session] : [])),
    ]),
  ];
  const review = o.tasks.filter((t) => t.state === "review").length;
  const names = assigned.map((id) => sessions.get(id)?.name ?? "Missing session");
  return (
    <button
      data-objective={o.id}
      className={`bp-card prio-${o.priority} st-${o.status}${selected ? " selected" : ""}`}
      aria-expanded={selected}
      aria-controls={selected ? "bp-objective-detail" : undefined}
      onClick={() => onSelect(o.id)}
    >
      <span className="bp-card-top">
        <span className="clip bp-id">{o.id}</span>
        {o.priority !== "normal" && (
          <span className={`bp-prio prio-${o.priority}`}>{tr(PRIORITY_KEY[o.priority])}</span>
        )}
        {o.status !== "active" && (
          <span className={`bp-pill st-${o.status}`}>{tr(STATUS_KEY[o.status])}</span>
        )}
      </span>
      <span className="bp-card-title">
        <InlineMd>{o.title}</InlineMd>
      </span>
      {o.goal && (
        <span className="bp-card-goal goal-mark">
          <InlineMd>{o.goal}</InlineMd>
        </span>
      )}
      {o.reason && o.status !== "active" && <span className="bp-card-reason">{o.reason}</span>}
      <span className="bp-card-foot">
        {total > 0 && (
          <span className="bp-progress" title={tr("tasksProgressTitle", { done, total })}>
            <span className="bp-bar">
              <span style={{ width: `${(done / total) * 100}%` }} />
            </span>
            {done}/{total}
          </span>
        )}
        {toDecide > 0 && !o.archived && (
          <span className="bp-decide">{tr("toDecideCount", { count: toDecide })}</span>
        )}
        {openIssues > 0 && !o.archived && (
          <span className="bi-count">
            {tr(openIssues === 1 ? "issueCountOne" : "issueCountMany", { count: openIssues })}
          </span>
        )}
        {st && st !== "review" && (
          <span className={`bp-stage stage-${st.replace(" ", "-")}`}>
            {st === "blocked"
              ? tr("stageBlockedBy", { count: rel.blockedBy.length })
              : tr(STAGE_KEY[st])}
          </span>
        )}
        {o.archived && (
          <span className="bp-updated">
            {tr("archivedRelative", { time: formatRelative(o.updatedAt) })}
          </span>
        )}
        {review > 0 && <span className="bp-review">{tr("inReviewCount", { count: review })}</span>}
        {names.length > 0 && (
          <span className="clip bp-assigned" title={names.join(", ")}>
            {names.length === 1 ? names[0] : tr("assignedSessionsCount", { count: names.length })}
          </span>
        )}
        {latest && (
          <span className="clip bp-handoff">
            {describeActivity(latest)} · {sessions.get(latest.workerId)?.name ?? "Missing session"}
          </span>
        )}
        {latest === null && o.tasks.some((t) => t.assignmentId) && <span>History unavailable</span>}
      </span>
    </button>
  );
}

type Edge = { from: string; to: string; d: string };

// Columns left to right by depth of prerequisites, rows ordered to keep
// connected objectives close; edges from each prerequisite to what needs
// it. Selecting or hovering an objective lights up everything it waits on
// and everything waiting on it; those edges are drawn over the nodes.
function DependencyGraph({
  objectives,
  rel,
  selected,
  onSelect,
}: {
  objectives: Objective[];
  rel: Map<string, Relations>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const tr = useProjectT();
  const { columns, independent } = useMemo(() => layout(objectives), [objectives]);
  const shownIds = useMemo(() => new Set(objectives.map((o) => o.id)), [objectives]);
  const [focus, setFocus] = useState<string | null>(null);
  const candidate = focus ?? selected;
  const lit = candidate && shownIds.has(candidate) ? candidate : null;
  const up = useMemo(() => (lit ? reach(objectives, lit, "up") : null), [objectives, lit]);
  const down = useMemo(() => (lit ? reach(objectives, lit, "down") : null), [objectives, lit]);
  const boxRef = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  const [edges, setEdges] = useState<Edge[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const measure = () => {
      const box = boxRef.current;
      if (!box) return;
      const origin = box.getBoundingClientRect();
      const at = (id: string) => nodes.current.get(id)?.getBoundingClientRect();
      const next: Edge[] = [];
      for (const o of objectives) {
        for (const dep of o.dependsOn) {
          if (!shownIds.has(dep)) continue;
          const a = at(dep);
          const b = at(o.id);
          if (!a || !b) continue;
          const x1 = a.right - origin.left;
          const y1 = a.top + a.height / 2 - origin.top;
          const x2 = b.left - origin.left;
          const y2 = b.top + b.height / 2 - origin.top;
          const bend = Math.max(24, (x2 - x1) / 2);
          next.push({
            from: dep,
            to: o.id,
            d: `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`,
          });
        }
      }
      setEdges(next);
      setSize({ w: box.scrollWidth, h: box.scrollHeight });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (boxRef.current) observer?.observe(boxRef.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [objectives, columns, independent, shownIds]);

  useEffect(() => reveal(boxRef.current, selected), [selected]);

  // An edge on the chain of prerequisites of the lit objective, or on the
  // chain of what waits on it.
  const edgeClass = (e: { from: string; to: string }) => {
    if (!lit) return "";
    if (up?.has(e.from) && (e.to === lit || up.has(e.to))) return "up";
    if (down?.has(e.to) && (e.from === lit || down.has(e.from))) return "down";
    return "dim";
  };
  const nodeClass = (id: string) => {
    if (!lit) return "";
    if (id === lit) return " lit";
    if (up?.has(id)) return " up";
    if (down?.has(id)) return " down";
    return " dim";
  };
  const node = (o: Objective) => {
    const st = stage(o, rel.get(o.id)!);
    const hidden = o.dependsOn.filter((d) => !shownIds.has(d));
    return (
      <button
        key={o.id}
        data-objective={o.id}
        ref={(el) => {
          if (el) nodes.current.set(o.id, el);
          else nodes.current.delete(o.id);
        }}
        className={`bp-node prio-${o.priority} st-${o.status}${nodeClass(o.id)}${o.id === selected ? " selected" : ""}`}
        aria-expanded={o.id === selected}
        aria-controls={o.id === selected ? "bp-objective-detail" : undefined}
        onClick={() => onSelect(o.id)}
        // A tap raises pointer enter but never leave: hover is for mice.
        onPointerEnter={(e) => e.pointerType === "mouse" && setFocus(o.id)}
        onPointerLeave={(e) => e.pointerType === "mouse" && setFocus(null)}
      >
        <span className="bp-node-title">
          <InlineMd>{o.title}</InlineMd>
        </span>
        <span className="bp-node-meta">
          {o.id}
          {st && (
            <span className={`bp-stage stage-${st.replace(" ", "-")}`}>{tr(STAGE_KEY[st])}</span>
          )}
          {o.status !== "active" && (
            <span className={`bp-pill st-${o.status}`}>{tr(STATUS_KEY[o.status])}</span>
          )}
          {hidden.length > 0 && (
            <span className="bp-hidden" title={tr("notShownTitle", { ids: hidden.join(", ") })}>
              {tr("notShownBadge", { count: hidden.length })}
            </span>
          )}
        </span>
      </button>
    );
  };
  const lines = (layer: "under" | "over") => (
    <svg className={`bp-edges ${layer}`} width={size.w} height={size.h} aria-hidden="true">
      {edges
        .filter((e) => (layer === "over") === ["up", "down"].includes(edgeClass(e)))
        .map((e) => (
          <path key={`${e.from}>${e.to}`} className={edgeClass(e)} d={e.d} />
        ))}
    </svg>
  );

  return (
    <div className="bp-graph" ref={boxRef}>
      {lines("under")}
      {columns.map((col, i) => (
        <div key={i} className="bp-column">
          <div className="bp-column-title">{tr("graphStepColumn", { step: i + 1 })}</div>
          {col.map(node)}
        </div>
      ))}
      {independent.length > 0 && (
        <div className="bp-column bp-independent">
          <div className="bp-column-title">{tr("graphIndependentColumn")}</div>
          {independent.map(node)}
        </div>
      )}
      {lines("over")}
    </div>
  );
}
