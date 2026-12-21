import type { Changes } from "../../src/panels/ChangesView";
import type { FileView } from "../../src/panels/fileJson";

export const jsonReply = (body: unknown) => Promise.resolve(Response.json(body));

type Text = Extract<FileView, { kind: "text" }>;
type Directory = Extract<FileView, { kind: "dir" }>;

export const textFile = (path: string, content = "x\n", fields: Partial<Text> = {}): Text => ({
  kind: "text",
  path,
  content,
  size: content.length,
  truncated: false,
  ...fields,
});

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

export const diffFile = (path: string, diff: string) => ({
  path,
  diff,
  binary: false,
  truncated: false,
});
