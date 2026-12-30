import { useProjectT, type ProjectMessageKey } from "../ui/i18n/project";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  OPEN_ISSUE_STATES,
  indexIssues,
  issuesByObjective,
  linkedObjectives,
  type IssueEntry,
} from "../../../shared/board";
import { EVIDENCE, ISSUE_STATES } from "../../../shared/workspace-types";
import { IssueActivity, WorkContext } from "./WorkHistory";
import { InlineMd, NoLinks, type IssueRefs } from "../chat/markdown";
import type { Evidence, IssueModule, IssueModules, IssueState, Objective } from "../domain/client";
import { rankBoardItems, scoreIssue } from "./board";
import { formatRelative } from "../ui/format";
import {
  DEFAULT_ISSUE_FILTER,
  isBrokenModule,
  issueIdPattern,
  issueMatches,
  issueSummary,
  moduleCounts,
  tagCounts,
  type IssueFilter,
} from "./issues";
import {
  brokenFile,
  DetailHead,
  detailMarkdown,
  DetailPane,
  DetailSection,
  FilterChip,
  objectiveRef,
} from "./parts";

// The project's issues on the board page: modules and filters on the left,
// the issues by module and group in the middle, the selected one in full on
// the right. Read-only, like the objectives.

const ISSUE_STATE_KEY: Record<IssueState, ProjectMessageKey> = {
  open: "issueStateOpen",
  decision: "issueStateDecision",
  accepted: "issueStateAccepted",
};
const EVIDENCE_KEY: Record<Evidence, ProjectMessageKey> = {
  R: "evidenceR",
  V: "evidenceV",
  H: "evidenceH",
  S: "evidenceS",
  C: "evidenceC",
};
export const ISSUE_STATE_LABEL: Record<IssueState, string> = {
  open: "Open",
  decision: "To decide",
  accepted: "Accepted",
};

// A module's title up to its parenthesised scope: "Hosting (hosting.cpp)".
function shortTitle(m: IssueModule): string {
  return m.title.split(/\s*[（(]/)[0] || m.title;
}

function toggle<T>(list: T[], x: T): T[] {
  return list.includes(x) ? list.filter((y) => y !== x) : [...list, x];
}

export function IssueNav({
  modules,
  entries,
  filter,
  onFilter,
}: {
  modules: IssueModule[];
  entries: IssueEntry[];
  filter: IssueFilter;
  onFilter: (f: IssueFilter) => void;
}) {
  const tr = useProjectT();
  // Each number is the rows the filter it stands on gives with the others.
  const count = (f: IssueFilter) => entries.filter((e) => issueMatches(e, f)).length;
  const inView = count({ ...filter, module: null });
  const tags = tagCounts(entries, filter);
  return (
    <nav className="bp-nav" aria-label={tr("issueFiltersLabel")}>
      <div className="bp-areas">
        <button
          type="button"
          className={`bp-area${filter.module === null ? " active" : ""}`}
          aria-pressed={filter.module === null}
          onClick={() => onFilter({ ...filter, module: null })}
        >
          <span className="bp-area-name">{tr("allModules")}</span>
          <span className="bp-count">{inView}</span>
        </button>
        {moduleCounts(modules, entries, filter).map(({ module: m, count: n }) => (
          <button
            type="button"
            key={m.id}
            className={`bp-area${filter.module === m.id ? " active" : ""}${n ? "" : " empty"}`}
            aria-pressed={filter.module === m.id}
            title={`${m.id}: ${m.title}`}
            onClick={() => onFilter({ ...filter, module: m.id })}
          >
            <span className="bp-area-name">{shortTitle(m)}</span>
            <span className="bp-count">{n}</span>
          </button>
        ))}
      </div>
      <div className="bp-filters">
        <div className="bp-statuses" role="group" aria-label={tr("issueStateGroupLabel")}>
          {ISSUE_STATES.map((s) => (
            <FilterChip
              key={s}
              label={tr(ISSUE_STATE_KEY[s])}
              count={count({ ...filter, states: [s] })}
              pressed={filter.states.includes(s)}
              onClick={() => onFilter({ ...filter, states: toggle(filter.states, s) })}
            />
          ))}
        </div>
        <div className="bp-chips" role="group" aria-label={tr("issueEvidenceGroupLabel")}>
          {EVIDENCE.map((ev) => (
            <FilterChip
              key={ev}
              label={<span className={`bi-ev ev-${ev}`}>{ev}</span>}
              count={count({ ...filter, evidence: [ev] })}
              pressed={filter.evidence.includes(ev)}
              title={tr(EVIDENCE_KEY[ev])}
              onClick={() => onFilter({ ...filter, evidence: toggle(filter.evidence, ev) })}
            />
          ))}
        </div>
        {tags.length > 0 && (
          <div className="bp-chips" role="group" aria-label={tr("issueTagsGroupLabel")}>
            {tags.map(({ tag, count: n }) => (
              <FilterChip
                key={tag}
                label={tag}
                count={n}
                pressed={filter.tags.includes(tag)}
                onClick={() => onFilter({ ...filter, tags: toggle(filter.tags, tag) })}
              />
            ))}
          </div>
        )}
      </div>
    </nav>
  );
}

export function IssueList({
  shown,
  grouped,
  fullModule,
  selected,
  onSelect,
}: {
  shown: IssueEntry[];
  // All modules: each under its title.
  grouped: boolean;
  fullModule?: IssueModule;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!selected) return;
    const el = [...(boxRef.current?.querySelectorAll<HTMLElement>("[data-issue]") ?? [])].find(
      (e) => e.dataset.issue === selected,
    );
    el?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const modules = fullModule ? [fullModule] : [...new Set(shown.map((e) => e.module))];
  return (
    <div ref={boxRef}>
      {modules.map((m) => {
        const mine = shown.filter((e) => e.module === m);
        const groups = [...new Set(mine.map((e) => e.group))];
        if (fullModule) groups.push(...m.groups.filter((g) => !groups.includes(g)));
        return (
          <section key={m.id} className="bp-group">
            {(grouped || !mine.length) && (
              <h3 className="bp-group-title bi-module-title" title={m.id}>
                {m.title}
              </h3>
            )}
            {m.notes && (
              <p className="bi-group-notes bi-module-notes">
                <InlineMd>{issueSummary(m.notes)}</InlineMd>
              </p>
            )}
            {groups.map((g) => (
              <div key={g?.id ?? ""} className="bi-group">
                {g && (
                  <div className="bi-group-head">
                    <h4 className="bi-group-title" tabIndex={-1} data-group={g.id}>
                      {g.title}
                    </h4>
                    {g.notes && (
                      <p className="bi-group-notes">
                        <InlineMd>{issueSummary(g.notes)}</InlineMd>
                      </p>
                    )}
                  </div>
                )}
                <div className="bi-rows">
                  {mine
                    .filter((e) => e.group === g)
                    .map((e) => (
                      <IssueRow
                        key={e.issue.id}
                        entry={e}
                        selected={e.issue.id === selected}
                        onSelect={onSelect}
                      />
                    ))}
                </div>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

function Owner({ id }: { id: string }) {
  const session = useContext(WorkContext)!.sessions.get(id);
  return (
    <span className="bp-owner clip" title={id}>
      {session ? `${session.name} · ${session.state}` : "Missing session"}
    </span>
  );
}

function IssueRow({
  entry: { issue: x },
  selected,
  onSelect,
}: {
  entry: IssueEntry;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const tr = useProjectT();
  return (
    <button
      data-issue={x.id}
      className={`bi-row is-${x.state}${selected ? " selected" : ""}`}
      aria-pressed={selected}
      onClick={() => onSelect(x.id)}
    >
      <span className="bi-row-top">
        <span className="clip bp-id">{x.id}</span>
        {x.session && <Owner id={x.session} />}
        {x.evidence && (
          <span className={`bi-evidence ev-${x.evidence}`} title={tr(EVIDENCE_KEY[x.evidence])}>
            {x.evidence}
          </span>
        )}
        {x.state !== "open" && (
          <span className={`bp-pill is-${x.state}`}>{tr(ISSUE_STATE_KEY[x.state])}</span>
        )}
        {x.tags.map((t) => (
          <span key={t} className="bi-tag" title={t}>
            {t}
          </span>
        ))}
      </span>
      <span className="bi-row-text">
        <NoLinks>
          <InlineMd>{issueSummary(x.text)}</InlineMd>
        </NoLinks>
      </span>
    </button>
  );
}

export function IssueDetail({
  entry: e,
  objectives,
  onSelectObjective,
  onClose,
}: {
  entry: IssueEntry;
  objectives: Objective[];
  onSelectObjective: (id: string) => void;
  onClose: () => void;
}) {
  const tr = useProjectT();
  const x = e.issue;
  const byId = new Map(objectives.map((o) => [o.id, o]));
  const linked = linkedObjectives(e);
  return (
    <DetailPane label={tr("issueDetailLabel", { id: x.id })}>
      <DetailHead id={x.id} close={onClose} />
      <div className="bp-meta bi-meta">
        <span className={`bp-pill is-${x.state}`}>{tr(ISSUE_STATE_KEY[x.state])}</span>
        {x.evidence && (
          <span className={`bi-evidence ev-${x.evidence}`}>
            {x.evidence}: {tr(EVIDENCE_KEY[x.evidence])}
          </span>
        )}
        {x.tags.map((t) => (
          <span key={t} className="bi-tag" title={t}>
            {t}
          </span>
        ))}
        {x.written !== undefined && (
          <span className="bp-updated">
            {x.commit
              ? tr("writtenRelativeAt", { time: formatRelative(x.written), commit: x.commit })
              : tr("writtenRelative", { time: formatRelative(x.written) })}
          </span>
        )}
      </div>
      <p className="bi-where" title={e.module.id}>
        {e.module.title}
        {e.group && <> › {e.group.title}</>}
      </p>
      {x.session && (
        <div className="bp-owner-line">
          Owner <Owner id={x.session} />
        </div>
      )}
      {detailMarkdown(x.text)}
      <IssueActivity id={x.id} />
      {e.group?.notes && (
        <DetailSection title={tr("sectionIssueGroupNotes")}>
          {detailMarkdown(e.group.notes)}
        </DetailSection>
      )}
      {e.module.notes && (
        <DetailSection title={tr("sectionIssueModuleNotes")}>
          {detailMarkdown(e.module.notes)}
        </DetailSection>
      )}
      <DetailSection title={tr("sectionObjectives")}>
        {linked.length ? (
          <div className="bp-refs">
            {linked.map((id) => {
              const o = byId.get(id);
              return objectiveRef(id, o, onSelectObjective, o?.goal || o?.reason);
            })}
          </div>
        ) : (
          <p className="bp-none">{tr("noLinkedObjectives")}</p>
        )}
      </DetailSection>
    </DetailPane>
  );
}

export function useIssueBoard(issues: IssueModules, activate: (mode: "issues") => void) {
  const [issueFilter, setIssueFilter] = useState<IssueFilter>(DEFAULT_ISSUE_FILTER);
  const [selectedIssue, setSelectedIssue] = useState<string | null>(null);
  const { modules, brokenModules, byId, entries, byObjective, duplicates, openIssues } =
    useMemo(() => {
      const byId = indexIssues(issues);
      const entries = [...byId.values()];
      return {
        modules: issues.filter((m): m is IssueModule => !isBrokenModule(m)),
        brokenModules: issues.filter(isBrokenModule),
        byId,
        entries,
        byObjective: issuesByObjective(entries),
        duplicates: entries.flatMap(({ issue, duplicateModules }) =>
          duplicateModules ? [{ id: issue.id, modules: [...duplicateModules] }] : [],
        ),
        openIssues: entries.filter(({ issue }) => OPEN_ISSUE_STATES.includes(issue.state)).length,
      };
    }, [issues]);
  const ranked = useMemo(
    () => rankBoardItems(entries, issueFilter.search, scoreIssue),
    [entries, issueFilter.search],
  );
  const shownIssues = useMemo(
    () => ranked.filter((e) => issueMatches(e, issueFilter)),
    [ranked, issueFilter],
  );
  const currentIssue = selectedIssue === null ? null : (byId.get(selectedIssue) ?? null);
  const openIssue = useCallback(
    (id: string) => {
      const entry = byId.get(id);
      activate("issues");
      setSelectedIssue(id);
      if (entry)
        setIssueFilter((filter) =>
          ranked.includes(entry) && issueMatches(entry, filter)
            ? filter
            : {
                ...DEFAULT_ISSUE_FILTER,
                states: [...new Set([...DEFAULT_ISSUE_FILTER.states, entry.issue.state])],
              },
        );
    },
    [activate, byId, ranked],
  );
  const issueRefs = useMemo<IssueRefs | null>(() => {
    const pattern = issueIdPattern([...byId.keys()]);
    return pattern ? { pattern, open: openIssue } : null;
  }, [byId, openIssue]);
  useEffect(() => {
    if (selectedIssue && !currentIssue) setSelectedIssue(null);
  }, [selectedIssue, currentIssue]);
  return {
    modules,
    brokenModules,
    duplicates,
    byId,
    ranked,
    byObjective,
    shownIssues,
    currentIssue,
    issueFilter,
    setIssueFilter,
    selectedIssue,
    setSelectedIssue,
    openIssues,
    openIssue,
    issueRefs,
  };
}

export function IssueBoard({
  children,
  state,
  objectives,
  mainRef,
  links,
  openObjective,
}: {
  children: ReactNode;
  state: ReturnType<typeof useIssueBoard>;
  objectives: Objective[];
  mainRef: RefObject<HTMLElement | null>;
  links: (children: ReactNode) => ReactNode;
  openObjective: (id: string) => void;
}) {
  const tr = useProjectT();
  const { byId, issueFilter, shownIssues, currentIssue, selectedIssue, setSelectedIssue } = state;
  // A module or group can still carry notes after its last issue was closed.
  const fullModule =
    issueFilter.module &&
    !issueFilter.search &&
    !issueFilter.tags.length &&
    !issueFilter.evidence.length &&
    issueFilter.states.length === ISSUE_STATES.length
      ? state.modules.find((m) => m.id === issueFilter.module)
      : undefined;
  const { brokenModules, duplicates } = state;
  return (
    <div className="bp-body">
      {children}
      <main className="bp-main" ref={mainRef}>
        {brokenModules.map(brokenFile)}
        {duplicates.map((d) => (
          <div key={d.id} className="bp-broken">
            <strong>{d.id}</strong>{" "}
            {tr(d.modules.length === 1 ? "duplicateIssueTwice" : "duplicateIssueMultiple", {
              modules: d.modules.join(tr("listAnd")),
            })}
          </div>
        ))}
        {!fullModule && byId.size === 0 ? (
          brokenModules.length === 0 && <div className="bp-empty">{tr("emptyIssues")}</div>
        ) : !fullModule && shownIssues.length === 0 ? (
          <div className="bp-empty">{tr("nothingMatches")}</div>
        ) : (
          links(
            <IssueList
              shown={shownIssues}
              grouped={issueFilter.module === null}
              fullModule={fullModule}
              selected={selectedIssue}
              onSelect={setSelectedIssue}
            />,
          )
        )}
      </main>
      {currentIssue &&
        links(
          <IssueDetail
            key={currentIssue.issue.instanceId ?? currentIssue.issue.id}
            entry={currentIssue}
            objectives={objectives}
            onSelectObjective={openObjective}
            onClose={() => setSelectedIssue(null)}
          />,
        )}
    </div>
  );
}
