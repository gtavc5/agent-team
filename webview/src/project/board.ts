import {
  indexIssues,
  objectiveRelations,
  type IssueEntry,
  type ObjectiveRelations,
} from "../../../shared/board";
import { OBJECTIVE_STATUSES, PRIORITIES } from "../../../shared/workspace-types";
import { parseSearchQuery, type ParsedSearchQuery } from "../../../shared/search-query";
import type {
  BrokenObjective,
  IssueModules,
  Objective,
  ObjectiveStatus,
  Project,
} from "../domain/client";
import { scoreLocalQuery } from "../ui/localSearch";
import { isBrokenModule, issueSummary } from "./issues";

export interface BoardTarget {
  kind: "board" | "note" | "issue" | "objective" | "module" | "group";
  moduleId?: string;
  id: string;
}

export function isBroken(o: Objective | BrokenObjective): o is BrokenObjective {
  return "error" in o;
}

export function primaryObjectiveId(
  sessionId: string,
  objectives: Array<Objective | { id: string; error: string }>,
): string | null {
  let best: { id: string; rank: number } | null = null;
  for (const o of objectives) {
    if ("error" in o) continue;
    const states = o.tasks.filter((t) => t.session === sessionId).map((t) => t.state);
    const hasLiveTask = states.some((s) => s !== "done" && s !== "dropped");
    const linked = o.archived
      ? o.sessions.includes(sessionId) || states.length > 0
      : o.sessions.includes(sessionId) || hasLiveTask;
    if (!linked) continue;
    let rank: number;
    if (o.archived) {
      rank = 6;
    } else if (states.includes("doing")) {
      rank = o.status === "active" ? 0 : 1;
    } else if (states.includes("review") || states.includes("todo")) {
      rank = o.status === "active" ? 2 : 3;
    } else if (o.sessions.includes(sessionId) && (o.status === "active" || o.status === "later")) {
      rank = 4;
    } else {
      rank = 5;
    }
    if (!best || rank < best.rank) best = { id: o.id, rank };
  }
  return best?.id ?? null;
}

// Where an active objective stands, for the badge on its card.
export type Stage = "blocked" | "ready" | "in progress" | "review";

export function stage(o: Objective, rel: ObjectiveRelations): Stage | null {
  if (o.status !== "active") return null;
  if (o.tasks.some((t) => t.state === "doing")) return "in progress";
  if (o.tasks.some((t) => t.state === "review")) return "review";
  return rel.blockedBy.length ? "blocked" : "ready";
}

// Most pressing first: status, then priority, then most recently touched.
export function compareObjectives(a: Objective, b: Objective): number {
  return (
    OBJECTIVE_STATUSES.indexOf(a.status) - OBJECTIVE_STATUSES.indexOf(b.status) ||
    PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) ||
    b.updatedAt - a.updatedAt
  );
}

export interface BoardFilter {
  area: string | null;
  statuses: ObjectiveStatus[];
  search: string;
  // The archive instead of the board; statuses do not apply there.
  archive: boolean;
}

export function matches(o: Objective, f: BoardFilter): boolean {
  if (!!o.archived !== f.archive) return false;
  if (f.area && o.area !== f.area) return false;
  if (!f.archive && !f.statuses.includes(o.status)) return false;
  return true;
}

// ID punctuation is meaningful ("10-06#1" vs "10-06#14"). Give literal
// IDs priority over titles even when the fuzzy scorer folds punctuation.
function scoreBoardItem(
  parsed: ParsedSearchQuery,
  id: string,
  fields: (string | undefined)[],
  bodies: (string | undefined)[],
) {
  const score = scoreLocalQuery(parsed, [id, ...fields], bodies);
  if (score === null) return null;
  const exact = parsed.clauses.some(
    (c) => c.length === 1 && c[0].toLowerCase() === id.toLowerCase(),
  );
  return exact ? score + 2000 : score;
}

// The list and all filter counts share a single ranked pass. Grouping by
// first occurrence then orders each level by its best surviving match.
export function rankBoardItems<T>(
  items: T[],
  search: string,
  score: (item: T, query: ParsedSearchQuery) => number | null,
) {
  if (!search.trim()) return items;
  const parsed = parseSearchQuery(search);
  if (parsed.authors.length) return [];
  return items
    .flatMap((item) => {
      const value = score(item, parsed);
      return value === null ? [] : [{ item, value }];
    })
    .sort((a, b) => b.value - a.value)
    .map((hit) => hit.item);
}

export function scoreObjective(o: Objective, parsed: ParsedSearchQuery, project?: string) {
  return scoreBoardItem(
    parsed,
    o.id,
    [o.title, o.area, project],
    [
      o.goal,
      o.reason,
      o.context,
      o.notes,
      ...o.tasks.map((t) => t.text),
      ...o.decisions.flatMap((d) => [d.question, d.outcome]),
    ],
  );
}

export function scoreIssue(
  { issue, group, module }: IssueEntry,
  parsed: ParsedSearchQuery,
  project?: string,
) {
  // Some issue descriptions start with a single multi-KB paragraph.
  return scoreBoardItem(
    parsed,
    issue.id,
    [
      issueSummary(issue.text.slice(0, 160)),
      ...issue.tags,
      group?.id,
      group?.title,
      module.id,
      module.title,
      project,
    ],
    [issue.text, group?.notes, module.notes],
  );
}

export function searchBoard(
  project: Pick<Project, "name" | "objectives">,
  issues: IssueModules,
  parsed: ParsedSearchQuery,
) {
  const hits: Array<{ target: BoardTarget; text: string; score: number }> = [];
  if (parsed.authors.length) return hits;
  for (const entry of indexIssues(issues).values()) {
    const score = scoreIssue(entry, parsed, project.name);
    if (score !== null)
      hits.push({
        target: { kind: "issue", id: entry.issue.id },
        text: issueSummary(entry.issue.text),
        score,
      });
  }
  for (const m of issues) {
    if (isBrokenModule(m)) continue;
    for (const g of [m, ...m.groups]) {
      const score = scoreBoardItem(parsed, g.id, [g.title, project.name], [g.notes]);
      if (score !== null)
        hits.push({
          target:
            g === m ? { kind: "module", id: m.id } : { kind: "group", id: g.id, moduleId: m.id },
          text: g.title,
          score,
        });
    }
  }
  for (const o of project.objectives) {
    if (isBroken(o)) continue;
    const score = scoreObjective(o, parsed, project.name);
    if (score !== null)
      hits.push({ target: { kind: "objective", id: o.id }, text: o.title, score });
  }
  return hits;
}

// Every area with how many of its objectives the filter shows, so the
// numbers in the nav are the cards the user gets.
export function areaCounts(
  objectives: Objective[],
  ranked: Objective[],
  filter: BoardFilter,
): Array<{ area: string; count: number }> {
  const names = [...new Set(objectives.map((o) => o.area))].sort();
  return names.map((area) => ({
    area,
    count: ranked.filter((o) => matches(o, { ...filter, area })).length,
  }));
}

interface GraphLayout {
  shown: Map<string, ObjectiveRelations>;
  // Left to right: an objective sits one column right of its deepest
  // prerequisite among those shown.
  columns: Objective[][];
  // Shown objectives with no edge to any other shown one.
  independent: Objective[];
}

// Columns by depth, rows ordered so that connected objectives sit near each
// other (average position of their neighbours, a forward, backward and
// forward pass). A cycle (only reachable by hand edits; the tools refuse
// them) is cut where it is found.
export function layout(objectives: Objective[]): GraphLayout {
  const shown = objectiveRelations(objectives);
  const children = (o: Objective) => shown.get(o.id)!.unblocks;
  const prereqs = (o: Objective) => o.dependsOn.filter((d) => shown.has(d));
  const linked = (o: Objective) => prereqs(o).length > 0 || children(o).length > 0;

  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (o: Objective): number => {
    const known = depth.get(o.id);
    if (known !== undefined) return known;
    if (visiting.has(o.id)) return 0;
    visiting.add(o.id);
    let d = 0;
    for (const dep of prereqs(o)) d = Math.max(d, visit(shown.get(dep)!.objective) + 1);
    visiting.delete(o.id);
    depth.set(o.id, d);
    return d;
  };

  const columns: Objective[][] = [];
  const independent: Objective[] = [];
  for (const o of [...objectives].sort(compareObjectives)) {
    if (!linked(o)) independent.push(o);
    else (columns[visit(o)] ??= []).push(o);
  }
  const dense = columns.filter(Boolean);

  const row = new Map<string, number>();
  const place = (col: Objective[]) => col.forEach((o, i) => row.set(o.id, i));
  const mean = (ids: string[]) => {
    const rows = ids.map((id) => row.get(id)).filter((r): r is number => r !== undefined);
    return rows.length ? rows.reduce((a, b) => a + b, 0) / rows.length : undefined;
  };
  const reorder = (col: Objective[], key: (o: Objective) => number | undefined) => {
    const keyed = col.map((o, i) => ({ o, k: key(o) ?? row.get(o.id) ?? i }));
    keyed.sort((a, b) => a.k - b.k || compareObjectives(a.o, b.o));
    col.splice(0, col.length, ...keyed.map((x) => x.o));
    place(col);
  };
  dense.forEach(place);
  const forward = () => dense.slice(1).forEach((c) => reorder(c, (o) => mean(prereqs(o))));
  forward();
  for (let i = dense.length - 2; i >= 0; i--) {
    reorder(dense[i], (o) => mean(children(o)));
  }
  forward();
  return { shown, columns: dense, independent };
}

// Everything upstream (prerequisites, transitively) or downstream of `id`.
export function reach(
  shown: GraphLayout["shown"],
  id: string,
  direction: "up" | "down",
): Set<string> {
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const current = stack.pop()!;
    const entry = shown.get(current);
    if (!entry || seen.has(current)) continue;
    seen.add(current);
    const next = direction === "up" ? entry.objective.dependsOn : entry.unblocks;
    for (const target of next) stack.push(target);
  }
  seen.delete(id);
  return seen;
}

// A worker session as the board shows it.
export interface SessionInfo {
  name: string;
  state: "working" | "idle" | "archived";
}
