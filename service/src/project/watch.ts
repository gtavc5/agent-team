import * as fs from "fs";

// Calls `onChange` (debounced) when the files a store keeps change on disk
// by other hands; the store's own writes do not echo back once it calls
// settled().
//
// Recursive fs.watch on Linux follows files by inode and goes blind to a
// file once it has been replaced (tmp + rename) twice: the directories
// themselves are watched instead, the set re-read on every change. A
// directory replaced whole (rm -r, then mv) keeps its old watcher alive
// and deaf, so each is known by its inode and birth time (an inode number
// is reused), and the store's parent directory is in the set to hear the
// replacement.
export class DirWatcher {
  private watchers = new Map<string, { watcher: fs.FSWatcher; ino: string }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private poll: ReturnType<typeof setInterval>;
  private seen: string;
  private closed = false;

  constructor(
    private dirs: () => string[],
    private signature: () => string,
    private onChange: () => void,
    private label: string,
  ) {
    this.seen = signature();
    this.rewatch();
    this.poll = setInterval(() => this.check(), 250);
    this.poll.unref();
  }

  // After the store's own change: what the watcher will see is known.
  settled(): void {
    this.seen = this.signature();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.poll);
    for (const { watcher } of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }

  private rewatch(): void {
    const dirs = new Map<string, string>();
    for (const d of this.dirs()) {
      const st = statIfPresent(d);
      if (st?.isDirectory()) dirs.set(d, `${st.ino}:${st.birthtimeMs}`);
    }
    for (const [d, w] of this.watchers) {
      if (dirs.get(d) !== w.ino) {
        w.watcher.close();
        this.watchers.delete(d);
      }
    }
    for (const [d, ino] of dirs) {
      if (this.watchers.has(d)) continue;
      try {
        const watcher = fs.watch(d, () => this.poke());
        watcher.on("error", () => {
          watcher.close();
          if (this.watchers.get(d)?.watcher === watcher) this.watchers.delete(d);
        });
        this.watchers.set(d, { watcher, ino });
      } catch {
        // Gone again; the next event rescans.
      }
    }
  }

  private poke(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.check(), 200);
  }

  private check(): void {
    if (this.closed) return;
    try {
      this.rewatch();
      const now = this.signature();
      if (now === this.seen) return;
      this.seen = now;
      this.onChange();
    } catch (e) {
      console.error(`[projects] ${this.label}: change not picked up`, e);
    }
  }
}

// What changes when any of `files` is replaced, grows or goes away.
export function filesSignature(files: string[]): string {
  return files
    .map((file) => {
      const st = statIfPresent(file);
      return st ? `${file}:${st.ino}:${st.size}:${st.mtimeMs}` : "";
    })
    .join("\n");
}

export function filesSize(paths: string[]): { files: number; bytes: number } {
  const out = { files: 0, bytes: 0 };
  for (const file of paths) {
    const st = statIfPresent(file);
    if (!st) continue;
    out.bytes += st.size;
    out.files++;
  }
  return out;
}

// Listings and watch events can race removed or unreadable paths.
export function statIfPresent(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file);
  } catch {
    return undefined;
  }
}

// Shared listing machinery; each store supplies its own malformed-file entries and parser.
export function listCachedProjectFiles<T extends { id: string }>(
  cache: Map<string, { key: string; value: T }>,
  files: Array<{ file: string; before?: T; invalid?: T; read: () => T }>,
): T[] {
  const out: T[] = [];
  const present = new Set<string>();
  for (const { file, before, invalid, read } of files) {
    if (before !== undefined) {
      out.push(before);
      continue;
    }
    const stat = statIfPresent(file);
    if (!stat?.isFile()) continue;
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    present.add(file);
    const cached = cache.get(file);
    const value = invalid ?? (cached?.key === key ? cached.value : read());
    if (invalid === undefined && cached?.key !== key) cache.set(file, { key, value });
    out.push(value);
  }
  for (const file of cache.keys()) if (!present.has(file)) cache.delete(file);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
