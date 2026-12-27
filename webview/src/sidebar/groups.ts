import type { Project, Workspace } from "../domain/client";

// The pinned project is a projection, not part of the persisted sort key.
function ordered<T extends { id: string; createdAt: number }>(items: T[], order?: string[]) {
  const rank = new Map(order?.map((id, i) => [id, i]));
  return items.sort(
    (a, b) =>
      (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size) ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id),
  );
}

export function groupWorkspaces(
  workspaces: Workspace[],
  projects: Project[] = [],
  projectOrder?: string[],
  sessionOrder?: Record<string, string[]>,
) {
  const owners = new Map(projects.map((project) => [project.id, project]));
  const children = new Map<string, Workspace[]>();
  const chats: Workspace[] = [];
  const archived: Workspace[] = [];
  for (const ws of workspaces) {
    const owner = ws.projectLink && owners.get(ws.projectLink.projectId);
    if (owner) {
      const list = children.get(owner.id) ?? [];
      list.push(ws);
      children.set(owner.id, list);
    } else if (ws.archivedAt == null) chats.push(ws);
    if (ws.archivedAt != null && !(owner && ws.projectLink?.role === "lead")) archived.push(ws);
  }
  const newest = (a: Workspace, b: Workspace) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0);
  archived.sort(newest);
  const groups = ordered([...projects], projectOrder).map((project) => {
    const members = children.get(project.id) ?? [];
    const lead = members.find((w) => w.projectLink?.role === "lead");
    const live = members.filter((w) => w.archivedAt == null);
    return {
      project,
      lead,
      live,
      items: ordered(
        live.filter((w) => w !== lead),
        sessionOrder?.[project.id],
      ),
      past: members.filter((w) => w !== lead && w.archivedAt != null).sort(newest),
    };
  });
  return { groups, owners, chats: ordered(chats), archived };
}

export type WorkspaceGroup = ReturnType<typeof groupWorkspaces>["groups"][number];
// A project worktree repeats context its archived row already has. External
// folders keep their basename so the session remains distinguishable.
export function archivedFolderLabel(ws: Workspace, project?: Project): string | null {
  const cwd = ws.cwd.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  const folder = cwd.split("/").filter(Boolean).pop() ?? ws.cwd;
  if (!project?.root) return folder;
  const root = project.root.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  if (cwd === root || cwd.startsWith(`${root === "/" ? "" : root}/`)) return null;
  const rootBase = root.split("/").filter(Boolean).pop() ?? root;
  if (cwd.startsWith(root) && /^-wt-[^/]+(?:\/|$)/.test(cwd.slice(root.length))) return null;
  const parts = cwd.split("/");
  if (
    parts.some((part, i) => {
      const candidate = parts[i + 1];
      const prefix = `${rootBase}-wt-`;
      return (
        part === "worktrees" && candidate?.startsWith(prefix) && candidate.length > prefix.length
      );
    })
  ) {
    return null;
  }
  return folder;
}
