import { randomUUID } from "node:crypto";
import { checkId, checkLength, type Objective, type Stamp } from "./objectives";
import {
  EVIDENCE,
  GROUP_PATTERN,
  ISSUE_STATES,
  ISSUE_TEXT_LIMIT,
  checkModuleId,
  isIssueId,
  linkedObjectives,
  locate,
  type Evidence,
  type Issue,
  type IssueGroup,
  type IssueModule,
  type IssueState,
  type IssueStore,
  type Located,
  type ModuleEntry,
} from "./issues";

// What the issue tools do over one project's IssueStore, as text for the
// model. Errors are thrown before anything is written.

export interface IssueFilter {
  module?: string;
  states?: IssueState[];
  evidence?: Evidence[];
  tag?: string;
  objective?: string;
  query?: string;
}

// Fields to set on an issue; one without an id, or with an id not in use,
// is created. Given lists replace the old ones; "" clears evidence, and a
// group of "" takes it out of its group.
export interface IssuePatch {
  session?: string;
  id?: string;
  module?: string;
  group?: string;
  state?: IssueState;
  evidence?: Evidence | "";
  tags?: string[];
  text?: string;
  objectives?: string[];
}

// A module (no group) or one of its groups; remove drops an empty one.
export interface GroupPatch {
  module: string;
  group?: string;
  title?: string;
  notes?: string;
  objectives?: string[];
  remove?: boolean;
}

// Of the listing: characters of an issue's text on its line, and in all.
const LINE_TEXT = 140;
const OUTPUT_CAP = 60_000;

const OPEN: IssueState[] = ["open", "decision"];

export class IssueBoard {
  constructor(
    private store: IssueStore,
    private objectives: () => Objective[],
  ) {}

  list(f: IssueFilter): string {
    const entries = this.store.list();
    const modules = entries.filter((m): m is IssueModule => !("error" in m));
    if (f.module) this.module(entries, f.module);
    const states = f.states?.length ? f.states : OPEN;
    const q = f.query?.toLowerCase();
    const keep = (at: Located) =>
      states.includes(at.issue.state) &&
      (!f.evidence?.length || (!!at.issue.evidence && f.evidence.includes(at.issue.evidence))) &&
      (!f.tag || at.issue.tags.includes(f.tag)) &&
      (!f.objective || linkedObjectives(at).includes(f.objective)) &&
      (!q || `${at.issue.id}\n${at.issue.text}`.toLowerCase().includes(q));
    const out = [summary(entries)];
    let shown = 0,
      cut = 0,
      size = 0;
    // Line by line, so a module too large for the listing is cut, not left
    // out; past the first line that does not fit, nothing is, so no issue
    // shows under a heading not its own.
    let full = false;
    const put = (line: string, issue: boolean) => {
      if (full || size + line.length > OUTPUT_CAP) {
        full = true;
        if (issue) cut++;
        return;
      }
      out.push(line);
      size += line.length + 1;
    };
    for (const m of modules) {
      if (f.module && m.id !== f.module) continue;
      let headed = false;
      for (const part of [m, ...m.groups]) {
        const group = part === m ? undefined : part;
        const items = part.issues.filter((issue) => keep({ issue, module: m, group }));
        if (!items.length) continue;
        if (!headed) put(`\n## ${m.id} — ${m.title}`, false);
        headed = true;
        if (group) {
          const notes = group.notes ? ` — ${oneLine(group.notes, 200)}` : "";
          put(`### ${issuePath(m, group)} ${group.title}${notes}`, false);
        }
        for (const issue of items) put(issueLine(issue), true);
        shown += items.length;
      }
    }
    for (const b of entries) if ("error" in b) out.push(`- ${b.id}.toml UNREADABLE: ${b.error}`);
    if (shown === 0) out.push(`(no ${states.join(" or ")} issues match)`);
    if (cut) out.push(`(${cut} more not shown: narrow it by module, tag or query)`);
    return out.join("\n");
  }

  // One issue in full, or a module (or one of its groups) with all its
  // issues in full, each with how old its text is (`age`).
  // A broken file does not keep the others from being read.
  read(id?: string, moduleId?: string, groupId?: string, age = (_: Issue) => ""): string {
    const entries = this.store.list();
    if (id) {
      const at = requireIssue(
        locate(entries),
        id,
        entries.filter((m) => "error" in m),
      );
      const objectives = new Map(this.objectives().map((o) => [o.id, o]));
      const ref = (oid: string) => {
        const o = objectives.get(oid);
        return o
          ? `${oid} (${o.status}${o.archived ? ", archived" : ""}) ${o.title}`
          : `${oid} (missing)`;
      };
      const where = `${issuePath(at.module, at.group)} — ${at.module.title}${at.group ? ` › ${at.group.title}` : ""}`;
      const written = age(at.issue);
      return [
        issueHeading(at.issue),
        `in ${where}`,
        ...(at.group?.notes ? [`group notes: ${at.group.notes}`] : []),
        `objectives: ${linkedObjectives(at).map(ref).join("; ") || "none"}`,
        ...(written ? [`written ${written}`] : []),
        "",
        at.issue.text,
      ].join("\n");
    }
    if (!moduleId) throw new Error("Give an issue id, or a module (and group)");
    const m = this.module(entries, moduleId);
    const group = groupId === undefined ? undefined : this.group(m, groupId);
    const out = [`# ${m.id} — ${m.title}`];
    for (const part of group ? [m, group] : [m, ...m.groups]) {
      if (part !== m) out.push("", `# ${issuePath(m, part)} ${part.title}`);
      if (part.objectives.length) out.push(`objectives: ${part.objectives.join(", ")}`);
      if (part === m && group) continue;
      if (part.notes) out.push("", part.notes);
      for (const x of part.issues)
        out.push("", `## ${issueHeading(x)}${age(x) ? ` — written ${age(x)}` : ""}`, x.text);
    }
    const text = out.join("\n");
    return text.length > OUTPUT_CAP
      ? `${text.slice(0, OUTPUT_CAP)}\n…(cut: read one group or issue)`
      : text;
  }

  // `stamp`: when the texts given are written, and at which commit.
  write(patches: IssuePatch[], stamp: Stamp = { at: Date.now() }): string {
    if (patches.length === 0) return "Nothing to write.";
    const before = this.modules();
    const modules = structuredClone(before);
    const touched = new Set<string>();
    const written = {
      written: stamp.at,
      ...(stamp.commit !== undefined && { commit: stamp.commit }),
    };
    const kept: string[] = [];
    const out: string[] = [];
    const known = new Set(this.objectives().map((o) => o.id));
    const unknown = new Set<string>();
    // Named anywhere in the batch: not to be handed out to a new one first.
    const named = patches.flatMap((p) => (p.id === undefined ? [] : [p.id]));
    for (const [i, p] of patches.entries()) {
      const where = patches.length > 1 ? `issues[${i}]: ` : "";
      try {
        if (p.id !== undefined && !isIssueId(p.id)) {
          throw new Error(`id "${p.id}": no spaces, at most 40 characters`);
        }
        if (p.state !== undefined && !ISSUE_STATES.includes(p.state)) {
          throw new Error(`state must be one of ${ISSUE_STATES.join(", ")}`);
        }
        if (p.evidence && !EVIDENCE.includes(p.evidence)) {
          throw new Error(`evidence must be one of ${EVIDENCE.join(", ")}`);
        }
        if (p.text === "") throw new Error("text cannot be empty");
        for (const o of p.objectives ?? []) {
          checkId(o);
          if (!known.has(o)) unknown.add(o);
        }
        const all = [...modules.values()];
        const index = locate(all);
        const at = p.id === undefined ? undefined : findIssue(index, p.id);
        // Text sent back as it is is not new: neither refused nor dated anew.
        if (p.text !== at?.issue.text) {
          checkLength(
            "The text",
            p.text,
            ISSUE_TEXT_LIMIT,
            "what goes wrong, how common, where in the code and how to fix it, as it is now",
          );
        }
        if (!at && !p.module) throw new Error("a new issue needs a module");
        if (!at && !p.text) throw new Error("a new issue needs its text");
        const target = p.module === undefined ? at!.module : this.module(all, p.module);
        const targetGroup = p.group
          ? this.group(target, p.group)
          : p.group === undefined && at?.module.id === target.id
            ? at?.group
            : undefined;
        const issue: Issue = {
          ...at?.issue,
          ...(!at && { instanceId: randomUUID() }),
          id: p.id ?? this.store.allocate([...index.byId.keys(), ...named]),
          state: p.state ?? at?.issue.state ?? "open",
          text: p.text ?? at!.issue.text,
          tags: p.tags === undefined ? (at?.issue.tags ?? []) : unique(p.tags),
          objectives:
            p.objectives === undefined ? (at?.issue.objectives ?? []) : unique(p.objectives),
        };
        if (p.text !== undefined && p.text !== at?.issue.text) {
          delete issue.commit;
          Object.assign(issue, written);
        }
        if (p.session === "") delete issue.session;
        else if (p.session !== undefined) issue.session = p.session;
        if (p.evidence === "") delete issue.evidence;
        else if (p.evidence !== undefined) issue.evidence = p.evidence;
        const to = targetGroup ?? target;
        const from = at && (at.group ?? at.module);
        // Edited where it is, it keeps its place; moved, it goes last.
        if (from && at) {
          from.issues.splice(from.issues.indexOf(at.issue), 1, ...(from === to ? [issue] : []));
          touched.add(at.module.id);
        } else kept.push(issue.id);
        if (from !== to) to.issues.push(issue);
        touched.add(target.id);
        const destination = issuePath(target, targetGroup);
        out.push(
          at
            ? `Updated ${issue.id}.${from === to ? "" : ` Moved to ${destination}.`}`
            : `Created ${issue.id} in ${destination}.`,
        );
      } catch (e) {
        throw new Error(`${where}${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.store.reserve(kept);
    this.save(modules, touched, before);
    if (unknown.size) out.push(`Not objectives (yet): ${[...unknown].join(", ")}.`);
    return out.join("\n");
  }

  // Deletes fixed issues. What they said goes back in the result, so the
  // call keeps them findable in the history.
  close(ids: string[], fixedBy: string): string {
    if (ids.length === 0) throw new Error("Give the ids of the issues to close");
    if (!fixedBy.trim()) {
      throw new Error("Say what fixed them (a PR, a commit), or why they no longer hold");
    }
    const modules = structuredClone(this.modules());
    const index = locate([...modules.values()]);
    const found = [...new Set(ids)].map((id) => requireIssue(index, id));
    const touched = new Set<string>();
    for (const at of found) {
      const from = at.group ?? at.module;
      from.issues.splice(from.issues.indexOf(at.issue), 1);
      // Only prune subgroups emptied here. A required title alone does not retain one.
      const group = at.group;
      if (group && !group.issues.length && !group.notes?.trim() && !group.objectives.length) {
        at.module.groups = at.module.groups.filter((g) => g !== group);
      }
      touched.add(at.module.id);
    }
    this.store.reserve(found.map((x) => x.issue.id));
    this.save(modules, touched);
    return [
      `Closed ${found.map((x) => x.issue.id).join(", ")}: ${fixedBy.trim()}.`,
      ...found.flatMap((at) => [
        "",
        `${issueHeading(at.issue)} in ${issuePath(at.module, at.group)}`,
        at.issue.text,
      ]),
    ].join("\n");
  }

  writeGroup(p: GroupPatch): string {
    checkModuleId(p.module);
    for (const o of p.objectives ?? []) checkId(o);
    if (p.title === "") throw new Error("title cannot be empty");
    const current = this.store.get(p.module);
    const groupId = p.group;
    if (groupId !== undefined) {
      if (!current) throw new Error(`No module ${p.module}: create it first (no group)`);
      if (!GROUP_PATTERN.test(groupId)) {
        throw new Error(`Bad group "${groupId}": use lowercase letters, digits, . and -`);
      }
    }
    const key = groupId === undefined ? p.module : `${p.module}/${groupId}`;
    const entry = groupId === undefined ? current : current?.groups.find((g) => g.id === groupId);
    if (p.remove) {
      if (!entry)
        throw new Error(
          groupId === undefined ? `No module ${p.module}` : `No group ${groupId} in ${p.module}`,
        );
      const left = groupId === undefined ? issuesOf(current!).length : entry.issues.length;
      if (left) throw new Error(`${key} still has ${left} issues; close or move them first`);
    } else if (!entry && !p.title) {
      throw new Error(`${key} does not exist yet: give it a title`);
    }
    if (groupId === undefined) {
      if (p.remove) this.store.remove(p.module);
      else
        this.store.write({
          ...patchGroup(current ?? { ...emptyGroup(p.module), groups: [], updatedAt: 0 }, p),
          updatedAt: Date.now(),
        });
    } else {
      const module = current!;
      const groups = p.remove
        ? module.groups.filter((g) => g !== entry)
        : entry
          ? module.groups.map((g) => (g === entry ? patchGroup(g, p) : g))
          : [...module.groups, patchGroup(emptyGroup(groupId), p)];
      this.store.write({ ...module, groups, updatedAt: Date.now() });
    }
    return `${p.remove ? "Removed" : entry ? "Updated" : "Created"} ${groupId === undefined ? "module" : "group"} ${key}.`;
  }

  // Takes a deleted objective out of every link to it, an issue's, a
  // group's or a module's; unreadable files stay as they are. Returns how
  // many links went.
  unlink(objectiveId: string): number {
    let gone = 0;
    const touched: IssueModule[] = [];
    for (const entry of this.store.list()) {
      if ("error" in entry) continue;
      const m = structuredClone(entry);
      const before = gone;
      for (const x of [m, ...m.groups, ...issuesOf(m)]) {
        const kept = x.objectives.filter((o) => o !== objectiveId);
        gone += x.objectives.length - kept.length;
        x.objectives = kept;
      }
      if (gone !== before) touched.push({ ...m, updatedAt: Date.now() });
    }
    if (touched.length) this.store.writeAll(touched);
    return gone;
  }

  // The open issues linked to each objective, and how many are accepted.
  linked(): Map<string, { open: Located[]; accepted: number }> {
    const out = new Map<string, { open: Located[]; accepted: number }>();
    for (const at of locate(this.store.list()).byId.values()) {
      for (const o of linkedObjectives(at)) {
        const entry = out.get(o) ?? { open: [], accepted: 0 };
        if (at.issue.state === "accepted") entry.accepted++;
        else entry.open.push(at);
        out.set(o, entry);
      }
    }
    return out;
  }

  private modules(): Map<string, IssueModule> {
    const entries = this.store.list();
    const broken = entries.filter((m) => "error" in m);
    if (broken.length) {
      // A broken file may hold the issue asked for; writing around it would
      // hand out its ids again.
      throw new Error(
        `Unreadable issue files: ${broken.map((b) => `${b.id}.toml`).join(", ")}; fix them first`,
      );
    }
    return new Map((entries as IssueModule[]).map((m) => [m.id, m]));
  }

  private module(modules: ModuleEntry[], id: string): IssueModule {
    checkModuleId(id);
    const m = modules.find((x) => x.id === id);
    if (m && "error" in m) throw new Error(`${id}.toml cannot be read: ${m.error}`);
    if (!m) {
      const names = modules.map((x) => x.id).join(", ");
      throw new Error(
        `No module ${id}${names ? ` (there are: ${names})` : ""}; write_issue_group makes one`,
      );
    }
    return m;
  }

  private group(m: IssueModule, id: string): IssueGroup {
    const g = m.groups.find((x) => x.id === id);
    if (!g) {
      const names = m.groups.map((x) => x.id).join(", ");
      throw new Error(`No group ${id} in ${m.id}${names ? ` (there are: ${names})` : ""}`);
    }
    return g;
  }

  // With `before`, what moved between modules is written in two steps:
  // every module with the issues it gained and still those it gave up, then
  // the ones that gave some up. A write that fails at any point leaves an
  // issue in two places (which the tools point out), never in none.
  private save(
    modules: Map<string, IssueModule>,
    touched: Set<string>,
    before?: Map<string, IssueModule>,
  ): void {
    const now = Date.now();
    const final = [...touched].map((id) => ({ ...modules.get(id)!, updatedAt: now }));
    const gaveUp: IssueModule[] = [];
    const first = final.map((m) => {
      const old = before?.get(m.id);
      if (!old) return m;
      const kept = new Set(issuesOf(m).map((x) => x.id));
      const gone = issuesOf(old).filter((x) => !kept.has(x.id));
      if (!gone.length) return m;
      gaveUp.push(m);
      return { ...m, issues: [...m.issues, ...gone] };
    });
    this.store.writeAll(first);
    if (gaveUp.length) this.store.writeAll(gaveUp);
  }
}

function findIssue({ byId, twice }: ReturnType<typeof locate>, id: string): Located | undefined {
  if (twice.has(id)) throw new Error(`${id} is in more than one place; fix the files by hand`);
  return byId.get(id);
}

function requireIssue(
  index: ReturnType<typeof locate>,
  id: string,
  broken: ModuleEntry[] = [],
): Located {
  const at = findIssue(index, id);
  if (at) return at;
  const files = broken.map((b) => `${b.id}.toml`).join(", ");
  throw new Error(`No issue ${id}${files ? ` (${files} cannot be read and may hold it)` : ""}`);
}

function emptyGroup(id: string): IssueGroup {
  return { id, title: "", objectives: [], issues: [] };
}

function patchGroup<T extends IssueGroup>(current: T, p: GroupPatch): T {
  const next = {
    ...current,
    ...(p.title !== undefined && { title: p.title }),
    ...(p.objectives !== undefined && { objectives: unique(p.objectives) }),
  };
  if (p.notes === "") delete next.notes;
  else if (p.notes !== undefined) next.notes = p.notes;
  return next;
}

function issuePath(m: IssueModule, g?: IssueGroup): string {
  return g ? `${m.id}/${g.id}` : m.id;
}

export function issuesOf(m: IssueModule): Issue[] {
  return [...m.issues, ...m.groups.flatMap((g) => g.issues)];
}

function flags(x: Issue, includeTags = true): string[] {
  return [
    x.state !== "open" ? x.state : "",
    x.evidence ?? "",
    x.session ? "owner " + x.session : "",
    ...(includeTags ? x.tags : []),
  ].filter(Boolean);
}

function issueHeading(x: Issue): string {
  return `${x.id} [${flags(x).join(", ") || "open"}]`;
}

export function issueLine(x: Issue, includeTags = true): string {
  const f = flags(x, includeTags);
  return `- ${x.id}${f.length ? ` [${f.join(", ")}]` : ""} ${oneLine(x.text, LINE_TEXT)}`;
}

export function issueSummary(entries: ModuleEntry[]): string {
  return entries.length ? summary(entries) : "(none)";
}

function summary(entries: ModuleEntry[]): string {
  const issues = [...locate(entries).byId.values()];
  const n = (s: IssueState) => issues.filter(({ issue }) => issue.state === s).length;
  const modules = entries.filter((m) => !("error" in m)).length;
  const broken = entries.length - modules;
  return (
    `${n("open")} open, ${n("decision")} to decide, ${n("accepted")} accepted, in ${modules} module${modules === 1 ? "" : "s"}` +
    (broken ? `; ${broken} unreadable (list_issues names ${broken === 1 ? "it" : "them"}).` : ".")
  );
}

function unique(v: string[]): string[] {
  return [...new Set(v.map((s) => s.trim()).filter(Boolean))];
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}
