import { useMemo, type CSSProperties, type ReactNode } from "react";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { highlightTree } from "../ui/highlight";
import { usePanelT, type PanelMessageKey } from "../ui/i18n/panels";
import { FileIcon } from "./FileIcon";

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";

export interface ChangedFile {
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  added: number | null;
  removed: number | null;
}

// A branch's changes against its base (service/src/repo/diff.ts).
export interface Changes {
  top: string;
  branch: string | null;
  base: string | null;
  against: string;
  files: ChangedFile[];
  truncated: boolean;
}

export interface FileDiff {
  path: string;
  diff: string;
  binary: boolean;
  truncated: boolean;
}

export interface DiffRow {
  kind: "hunk" | "context" | "add" | "del" | "note";
  old?: number;
  new?: number;
  text: string;
}

const LETTER: Record<ChangeStatus, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  untracked: "U",
};

// Past this many rows a diff is shown plain: highlighting blocks the page.
const HIGHLIGHT_ROWS = 4000;

// A unified diff's rows, each with its line numbers on the old and the new
// side.
export function parseDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let o = 0;
  let n = 0;
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      o = Number(hunk[1]);
      n = Number(hunk[2]);
      rows.push({ kind: "hunk", text: line });
    } else if (line.startsWith("+")) rows.push({ kind: "add", new: n++, text: line.slice(1) });
    else if (line.startsWith("-")) rows.push({ kind: "del", old: o++, text: line.slice(1) });
    else if (line.startsWith("\\")) rows.push({ kind: "note", text: line.slice(2) });
    else if (line.startsWith(" ")) {
      rows.push({ kind: "context", old: o++, new: n++, text: line.slice(1) });
    }
  }
  return rows;
}

export interface ChangeDir {
  name: string;
  path: string;
  dirs: ChangeDir[];
  files: ChangedFile[];
}

// The lines a branch adds and removes, binary files aside.
export function changeTotals(files: ChangedFile[]): { added: number; removed: number } {
  return {
    added: files.reduce((s, f) => s + (f.added ?? 0), 0),
    removed: files.reduce((s, f) => s + (f.removed ?? 0), 0),
  };
}

// A changed path's last part: a nested repository git lists as "wt/feat/"
// keeps its slash.
function changeName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) + (trimmed === path ? "" : "/");
}

// The changed files as folders, folders first and each level by name; a
// folder holding nothing but one folder shows as one row ("src/sched"), as
// VS Code shows it.
export function changeTree(files: ChangedFile[]): ChangeDir {
  const root: ChangeDir = { name: "", path: "", dirs: [], files: [] };
  for (const f of files) {
    let dir = root;
    for (const name of f.path.replace(/\/+$/, "").split("/").slice(0, -1)) {
      const path = dir.path ? `${dir.path}/${name}` : name;
      let next = dir.dirs.find((d) => d.name === name);
      if (!next) dir.dirs.push((next = { name, path, dirs: [], files: [] }));
      dir = next;
    }
    dir.files.push(f);
  }
  const tidy = (d: ChangeDir): ChangeDir => {
    let dir = d;
    while (dir !== root && dir.files.length === 0 && dir.dirs.length === 1) {
      const only = dir.dirs[0];
      dir = { ...only, name: `${dir.name}/${only.name}` };
    }
    return {
      ...dir,
      dirs: dir.dirs.map(tidy).sort((a, b) => a.name.localeCompare(b.name)),
      files: [...dir.files].sort((a, b) => changeName(a.path).localeCompare(changeName(b.path))),
    };
  };
  return tidy(root);
}

const STATUS_KEY: Record<ChangeStatus, PanelMessageKey> = {
  added: "changeStatusAdded",
  modified: "changeStatusModified",
  deleted: "changeStatusDeleted",
  renamed: "changeStatusRenamed",
  untracked: "changeStatusUntracked",
};

// Lines added and removed, "binary" when git cannot count them.
export function ChangeCount({ added, removed }: { added: number | null; removed: number | null }) {
  const t = usePanelT();
  return (
    <span className="change-count">
      {added === null ? (
        t("binary")
      ) : (
        <>
          {added > 0 && <span className="diff-plus">+{added}</span>}{" "}
          {removed! > 0 && <span className="diff-minus">−{removed}</span>}
        </>
      )}
    </span>
  );
}

// `closed`: the folders folded, kept by the panel while a diff is open.
export function ChangesList({
  changes,
  open,
  closed,
  toggle,
}: {
  changes: Changes;
  open: (f: ChangedFile) => void;
  closed: ReadonlySet<string>;
  toggle: (folder: string) => void;
}) {
  const t = usePanelT();
  const n = changes.files.length;
  const tree = useMemo(() => changeTree(changes.files), [changes.files]);
  const rows: ReactNode[] = [];
  const walk = (dir: ChangeDir, depth: number) => {
    for (const d of dir.dirs) {
      const shut = closed.has(d.path);
      rows.push(
        <button
          key={`d:${d.path}`}
          className="dir-entry change-folder"
          style={{ "--depth": depth } as CSSProperties}
          title={d.path}
          aria-expanded={!shut}
          onClick={() => toggle(d.path)}
        >
          <span className={`bn-caret${shut ? "" : " open"}`} aria-hidden="true">
            ›
          </span>
          <FileIcon name={d.name.slice(d.name.lastIndexOf("/") + 1)} dir />
          <span className="clip dir-entry-name">{d.name}</span>
        </button>,
      );
      if (!shut) walk(d, depth + 1);
    }
    for (const f of dir.files) {
      rows.push(
        <button
          key={f.path}
          className="dir-entry change-entry"
          style={{ "--depth": depth } as CSSProperties}
          title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
          onClick={() => open(f)}
        >
          <span className={`change-status cs-${f.status}`} title={t(STATUS_KEY[f.status])}>
            {LETTER[f.status]}
          </span>
          <FileIcon name={changeName(f.path).replace(/\/$/, "")} dir={f.path.endsWith("/")} />
          <span className="clip dir-entry-name">{changeName(f.path)}</span>
          <ChangeCount added={f.added} removed={f.removed} />
        </button>,
      );
    }
  };
  walk(tree, 0);
  return (
    <div className="dir-view changes">
      <div className="changes-head">
        <span>
          {changes.base ? (
            <>
              {t("changesAgainstPrefix")}
              <span className="changes-base">{changes.base}</span>
            </>
          ) : (
            t("changesNotCommitted")
          )}
        </span>{" "}
        <span className="changes-count">
          {t(n === 1 ? "fileCountOne" : "fileCountMany", { count: n })}
        </span>
      </div>
      {rows}
      {n === 0 && <div className="file-note">{t("noChanges")}</div>}
      {changes.truncated && <div className="file-note">{t("changesTruncated")}</div>}
    </div>
  );
}

function highlighted(lang: string, text: string): ReactNode {
  const tree = highlightTree(lang, text);
  // Its typings name the global JSX namespace React 19 no longer has.
  return tree ? (toJsxRuntime(tree, { Fragment, jsx, jsxs }) as ReactNode) : text;
}

// A file's diff, line by line with both line numbers, never wrapped: a line
// wider than the panel scrolls sideways, the numbers stay in view.
export function DiffView({ diff, lang }: { diff: FileDiff; lang: string | null }) {
  const t = usePanelT();
  const rows = useMemo(() => parseDiff(diff.diff), [diff.diff]);
  const light = lang && rows.length <= HIGHLIGHT_ROWS ? lang : null;
  const code = useMemo(
    () => rows.map((r) => (light && r.kind !== "hunk" ? highlighted(light, r.text) : r.text)),
    [rows, light],
  );
  // The number columns as wide as the largest number.
  const digits = String(rows.reduce((m, r) => Math.max(m, r.old ?? 0, r.new ?? 0), 0)).length;
  if (diff.binary) return <div className="file-note">{t("binaryFileChanged")}</div>;
  if (rows.length === 0) return <div className="file-note">{t("noTextChanges")}</div>;
  return (
    <div className="diff-view">
      <div className="diff-inner hljs" style={{ "--diff-digits": `${digits}ch` } as CSSProperties}>
        {rows.map((r, i) =>
          r.kind === "hunk" || r.kind === "note" ? (
            <div key={i} className={`diff-row diff-${r.kind}`}>
              <span className="diff-gutter" />
              <span className="diff-code">{r.text}</span>
            </div>
          ) : (
            <div key={i} className={`diff-row diff-${r.kind}`}>
              <span className="diff-gutter">
                <span className="diff-num">{r.old ?? ""}</span>
                <span className="diff-num">{r.new ?? ""}</span>
                <span className="diff-sign">
                  {r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "}
                </span>
              </span>
              <span className="diff-code">{code[i]}</span>
            </div>
          ),
        )}
      </div>
      {diff.truncated && <div className="file-note">{t("diffTruncated")}</div>}
    </div>
  );
}
