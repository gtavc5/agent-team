import type { Changes } from "../../src/panels/ChangesView";
import type { FileView } from "../../src/panels/fileJson";

type Directory = Extract<FileView, { kind: "dir" }>;

export const directory = (path: string, entries: Directory["entries"] = []): Directory => ({
  kind: "dir",
  path,
  entries,
  truncated: false,
});

export const changesAt = (top: string, files: Changes["files"]): Changes => ({
  top,
  branch: "feature",
  base: "origin/main",
  against: "a".repeat(40),
  truncated: false,
  files,
});
