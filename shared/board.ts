import type {
  Issue,
  IssueGroup,
  IssueModule,
  IssueModules,
  IssueState,
  Objective,
} from "./workspace-types";

export interface ObjectiveRelations {
  objective: Objective;
  blockedBy: string[];
  unblocks: string[];
  dropped: string[];
}

// The board includes archived prerequisites. The graph indexes only its visible
// subset so highlights stop at hidden edges. Missing references do not block.
export function objectiveRelations(objectives: Objective[]): Map<string, ObjectiveRelations> {
  const byId = new Map<string, ObjectiveRelations>(
    objectives.map((objective) => [
      objective.id,
      { objective, blockedBy: [], unblocks: [], dropped: [] },
    ]),
  );
  for (const o of objectives) {
    const own = byId.get(o.id)!;
    for (const id of o.dependsOn) {
      const target = byId.get(id);
      if (!target) continue;
      target.unblocks.push(o.id);
      if (target.objective.status === "dropped") own.dropped.push(id);
      else if (target.objective.status !== "done") own.blockedBy.push(id);
    }
  }
  return byId;
}

export function objectiveProgress(o: Objective) {
  const live = o.tasks.filter((t) => t.state !== "dropped");
  return {
    done: live.filter((t) => t.state === "done").length,
    total: live.length,
    openDecisions: o.decisions.filter((d) => !d.outcome),
  };
}

export const OPEN_ISSUE_STATES: IssueState[] = ["open", "decision"];

export interface IssueEntry {
  issue: Issue;
  module: IssueModule;
  group?: IssueGroup;
  duplicateModules?: Set<string>;
}

// File order determines the displayed copy and the order of duplicate warnings.
// Keep the original objects so edits can move the exact issue within its group.
export function indexIssues(modules: IssueModules): Map<string, IssueEntry> {
  const byId = new Map<string, IssueEntry>();
  for (const module of modules) {
    if ("error" in module) continue;
    for (const part of [module, ...module.groups]) {
      for (const issue of part.issues) {
        const first = byId.get(issue.id);
        if (first) {
          (first.duplicateModules ??= new Set([first.module.id])).add(module.id);
        } else {
          byId.set(issue.id, { issue, module, ...(part !== module && { group: part }) });
        }
      }
    }
  }
  return byId;
}

export function linkedObjectives({ issue, group, module }: IssueEntry): string[] {
  return [...new Set([...issue.objectives, ...(group?.objectives ?? []), ...module.objectives])];
}

export interface LinkedIssues {
  open: IssueEntry[];
  accepted: number;
}

export function issuesByObjective(entries: Iterable<IssueEntry>): Map<string, LinkedIssues> {
  const byObjective = new Map<string, LinkedIssues>();
  for (const entry of entries) {
    for (const id of linkedObjectives(entry)) {
      const linked = byObjective.get(id) ?? { open: [], accepted: 0 };
      if (entry.issue.state === "accepted") linked.accepted++;
      else linked.open.push(entry);
      byObjective.set(id, linked);
    }
  }
  return byObjective;
}
