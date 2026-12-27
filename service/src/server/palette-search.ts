import { readdir } from "node:fs/promises";
import { parseQueryClauses } from "../../../shared/search-query";
import type { SearchHit, SearchScope } from "../../../shared/workspace-types";
import type { ProjectInfo } from "../project/host";
import type { ProjectManager } from "../project/manager";
import { readNote } from "../project/notes";
import { repoHits, searchRoot } from "../repo/search";
import { formulaText, originalPosition } from "../workspace/history-formula";
import type { HistoryService, NamedSession } from "../workspace/history-service";
import {
  bestLineTermMatch,
  hasFtsPrefilter,
  type EntryKind,
  type SearchQuery,
} from "../workspace/history-index";

export async function projectHits(
  manager: ProjectManager,
  { projects, query }: { projects: readonly ProjectInfo[]; query: string },
  signal: AbortSignal,
): Promise<SearchHit[]> {
  if (!query || signal.aborted) return [];
  const issues = manager.issueSets();
  const needle = formulaText(query).toLowerCase();
  const roots = new Set<string>();
  const hits: SearchHit[] = [];
  const files: SearchHit[] = [];
  const code: SearchHit[] = [];
  const queue = projects.values();
  async function scan() {
    for (const p of queue) {
      if (signal.aborted) return;
      if (!p.leadWorkspaceId) continue;
      const common = {
        projectId: p.id,
        workspaceId: p.leadWorkspaceId,
        workspaceName: p.name,
        timestamp: p.createdAt,
        messageId: "",
      };
      const add = (kind: "board" | "note", targetId: string, text: string) => {
        if (hits.length >= 20) return;
        const at = originalPosition(text, formulaText(text).toLowerCase().indexOf(needle));
        if (at >= 0)
          hits.push({
            ...common,
            kind,
            targetId,
            snippet: text.slice(Math.max(0, at - 60), at + 140),
          });
      };
      for (const o of p.objectives) {
        if ("error" in o) continue;
        add(
          "board",
          o.id,
          [
            o.id,
            o.title,
            o.goal,
            o.context,
            o.notes,
            ...o.tasks.map((t) => t.text),
            ...o.decisions.flatMap((d) => [d.question, d.outcome]),
          ].join(" "),
        );
      }
      for (const m of issues[p.id] ?? []) {
        if ("error" in m) continue;
        for (const group of [m, ...m.groups]) {
          add("board", group.id, [group.id, group.title, group.notes].join(" "));
          for (const issue of group.issues) add("board", issue.id, `${issue.id} ${issue.text}`);
        }
      }
      const dir = manager.paths(p.id)?.notesDir;
      if (dir)
        for (const name of await readdir(dir).catch(() => [])) {
          if (signal.aborted) return;
          if (!name.endsWith(".md")) continue;
          try {
            const note = readNote(dir, name.slice(0, -3));
            add("note", note.slug, `${note.slug} ${note.content}`);
          } catch {
            /* Missing, invalid or unsafe note. */
          }
        }
      if (p.archivedAt || !p.root || signal.aborted) continue;
      const key = await searchRoot(p.root, signal).catch(() => null);
      if (!key || roots.has(key) || signal.aborted) continue;
      roots.add(key);
      for (const hit of await repoHits(p.root, query, signal)) {
        const bucket = hit.kind === "file" ? files : code;
        if (bucket.length < 20) bucket.push({ ...common, ...hit });
      }
    }
  }
  await Promise.all([scan(), scan()]);
  return [...files, ...hits, ...code];
}

const SNIPPET_BEFORE = 24;
const SNIPPET_AFTER = 56;

export async function sidebarHits(
  history: HistoryService,
  query: string,
  sessions: (NamedSession & { aside?: boolean })[],
  limit: number,
  {
    palette = false,
    projectScoped,
    session,
  }: { palette?: boolean; projectScoped?: boolean; session?: SearchScope } = {},
): Promise<SearchHit[]> {
  const clauses = parseQueryClauses(palette ? formulaText(query) : query);
  if (clauses.length === 0 && !session) return [];
  const allTerms = clauses.flat();
  const names = new Map(sessions.map((s) => [s.id, s]));
  if (session && !names.has(session.workspaceId)) return [];
  const search = (kinds: EntryKind[], depth?: SearchQuery["depth"]) => {
    const filter: SearchQuery = {
      palette,
      terms: clauses.length === 1 ? clauses[0] : [],
      ...(clauses.length > 1 && { clauses }),
      kinds,
      depth,
      limit: depth === "main" ? limit : Math.ceil(limit / 3),
      lines: 1,
      rank: "relevance",
    };
    // A selected session is already known. Match all terms in prose, even
    // those that happen to occur in the session title.
    return session
      ? history.search({
          ...filter,
          sessions: [session.workspaceId],
          agentId: session.agentId,
          hints: false,
        })
      : history.searchNamed(filter, sessions);
  };
  const searches = [search(["said"], "main")];
  if (palette && !session && hasFtsPrefilter(clauses)) {
    if (projectScoped)
      searches.push(search(["said"], "subagents"), search(["subagent", "tool_call"]));
    if (clauses.every((c) => c.length > 1 || [...c[0]].length >= 5 || c[0].startsWith("\\")))
      searches.push(search(["thinking", "tool_output"]));
  }
  const hits = (await Promise.all(searches)).flatMap((r) => r.hits);
  return hits.map((h) => {
    const line = h.lines[0]?.text ?? "";
    const at = allTerms.length
      ? (h.snippetAt ?? bestLineTermMatch(line, allTerms)?.at ?? line.length)
      : 0;
    const start = Math.max(0, at - SNIPPET_BEFORE);
    const end = Math.min(line.length, at + SNIPPET_AFTER);
    return {
      workspaceId: h.session,
      ...(h.agentId && { agentId: h.agentId }),
      workspaceName: names.get(h.session)?.name ?? h.session,
      ...(palette && {
        kind: names.get(h.session)?.aside
          ? ("aside" as const)
          : h.kind === "said" && h.depth
            ? ("subagent" as const)
            : h.kind === "error"
              ? undefined
              : h.kind,
      }),
      messageId: h.message,
      timestamp: h.ts,
      snippet: `${start > 0 ? "..." : ""}${line.slice(start, end)}${end < line.length ? "..." : ""}`,
    };
  });
}
