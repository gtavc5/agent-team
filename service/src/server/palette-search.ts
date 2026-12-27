import { readdir } from "node:fs/promises";
import type { SearchHit } from "../../../shared/workspace-types";
import type { ProjectManager } from "../project/manager";
import { readNote } from "../project/notes";
import { repoHits, searchRoot } from "../repo/search";
import { formulaText, originalPosition } from "../workspace/history-formula";

export function paletteScope(input: string, manager: ProjectManager) {
  const prefix = /^@(?:"([^"]+)"|(\S+))(?:\s+|$)/.exec(input.trim());
  const scope = (prefix?.[1] ?? prefix?.[2])?.toLowerCase();
  const all = manager.list();
  const projects =
    scope && scope !== "chats"
      ? all.filter((p) => p.id.toLowerCase() === scope || p.name.toLowerCase() === scope)
      : [];
  // Only a recognized scope consumes the prefix; npm package names are literal.
  if (scope !== "chats" && !projects.length)
    return { query: input.trim(), scope: undefined, projects: all };
  return { query: input.trim().slice(prefix![0].length), scope, projects };
}

export async function projectHits(
  manager: ProjectManager,
  { projects, query }: ReturnType<typeof paletteScope>,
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
