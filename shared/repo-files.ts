export interface DirEntry {
  name: string;
  dir: boolean;
  size: number;
}

export type FileView =
  | { kind: "dir"; path: string; entries: DirEntry[]; truncated: boolean }
  | { kind: "text"; path: string; size: number; content: string; truncated: boolean }
  | { kind: "image" | "binary"; path: string; size: number };

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

export interface LineCounts {
  // Counts can be unknown for binary files or large untracked files.
  added: number | null;
  removed: number | null;
}

export interface ChangedFile extends LineCounts {
  // Relative to the worktree root.
  path: string;
  oldPath?: string;
  status: ChangeStatus;
}

export interface Changes {
  top: string;
  branch: string | null;
  base: string | null;
  // A commit, HEAD without a base, or the empty tree before the first commit.
  against: string;
  files: ChangedFile[];
  truncated: boolean;
}

export interface LocalChanges {
  top: string;
  branch: string | null;
  mode: "local";
  staged: ChangedFile[];
  unstaged: ChangedFile[];
  untracked: ChangedFile[];
  truncated: boolean;
}

export interface FileDiff {
  path: string;
  // Unified, from its first hunk.
  diff: string;
  binary: boolean;
  truncated: boolean;
}
