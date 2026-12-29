import { gitStatus, getPrInfo, type GitInfo, type PrInfo } from "./git";

// What the scanner keeps up to date: anything that works in a folder.
export interface GitTarget {
  cwd: string;
  git: GitInfo | null;
  pr: PrInfo | null;
}

interface FolderState extends Pick<GitTarget, "git" | "pr"> {
  prBranch: string | null;
  prFetchedAt: number;
}

// Branch and PR info per folder. One scan per folder, not per workspace (a
// folder often hosts many workspaces). `git status` is cheap and runs every
// tick; `gh pr view` is a network call, refreshed on branch change, after a
// turn ends, or once a minute. A pass still in flight skips the next tick
// instead of piling up.
export class GitScanner<T extends GitTarget> {
  pending?: Promise<void>;
  private cache = new Map<string, FolderState>();

  constructor(
    private targets: () => T[],
    private onChange: (target: T) => void,
  ) {}

  // The folder's last known state, to seed a new target from the first frame.
  cached(cwd: string): { git: GitInfo | null; pr: PrInfo | null } | undefined {
    return this.cache.get(cwd);
  }

  requestPrRefresh(cwd: string): void {
    const entry = this.cache.get(cwd);
    if (entry) entry.prFetchedAt = 0;
  }

  scan(): Promise<void> {
    return (this.pending ??= this.scanFolders().finally(() => {
      this.pending = undefined;
    }));
  }
  private async scanFolders() {
    const folders = new Map<string, T[]>();
    for (const target of this.targets()) {
      const group = folders.get(target.cwd);
      if (group) group.push(target);
      else folders.set(target.cwd, [target]);
    }
    for (const cwd of this.cache.keys()) {
      if (!folders.has(cwd)) this.cache.delete(cwd);
    }
    await Promise.all([...folders].map(([cwd, targets]) => this.scanFolder(cwd, targets)));
  }

  private async scanFolder(cwd: string, targets: T[]): Promise<void> {
    const entry = this.cache.get(cwd) ?? { git: null, pr: null, prBranch: null, prFetchedAt: 0 };
    this.cache.set(cwd, entry);

    // Keep the cached objects when nothing changed so targets can be
    // compared by identity below.
    const git = await gitStatus(cwd);
    if (!sameFields(entry.git, git, "branch", "dirty", "ahead", "behind")) entry.git = git;
    const branch = entry.git?.branch ?? null;

    const branchChanged = branch !== entry.prBranch;
    if (branchChanged || Date.now() - entry.prFetchedAt >= 60_000) {
      entry.prFetchedAt = Date.now();
      entry.prBranch = branch;
      const pr = await getPrInfo(cwd, branch);
      // A failed lookup keeps the previous PR unless the branch moved, so a
      // flaky gh call does not make the link flicker.
      const next = pr ?? (branchChanged ? null : entry.pr);
      if (!sameFields(entry.pr, next, "number", "url", "title", "state", "draft", "checks", "base"))
        entry.pr = next;
    }

    // Push to every target that is out of date: the folder changed, or the
    // target never received this folder's info.
    for (const t of targets) {
      if (t.git === entry.git && t.pr === entry.pr) continue;
      t.git = entry.git;
      t.pr = entry.pr;
      this.onChange(t);
    }
  }
}

function sameFields<T extends object>(a: T | null, b: T | null, ...fields: (keyof T)[]): boolean {
  return !a || !b ? a === b : fields.every((field) => a[field] === b[field]);
}
