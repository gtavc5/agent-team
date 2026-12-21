import type { Workspace } from "../domain/client";

// A folder to start browsing from: the workspace's, or for a project each
// session's (the repository and its worktrees).
export interface FileRoot {
  label: string;
  path: string;
}

// The folders the Files panel offers: each live session's working directory
// (a project's repository and its worktrees), once each.
export function fileRoots(sessions: Workspace[]): FileRoot[] {
  const seen = new Set<string>();
  const out: FileRoot[] = [];
  for (const w of sessions) {
    if (w.archivedAt != null || seen.has(w.cwd)) continue;
    seen.add(w.cwd);
    const name = w.cwd.split(/[\\/]/).filter(Boolean).pop() ?? w.cwd;
    out.push({ label: w.git?.branch ? `${name} (${w.git.branch})` : name, path: w.cwd });
  }
  return out;
}
