import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { highlightTree } from "../ui/highlight";
import { CopyButton } from "../ui/CopyButton";
import { ImagePathContext, MdBlock } from "../chat/markdown";
import {
  FileOpenContext,
  splitFileRef,
  WIN_DRIVE,
  workspaceRawUrl,
  type FileRef,
} from "../ui/fileRef";
import { formatSize, utf8Length } from "../ui/format";
import { FileIcon } from "./FileIcon";
import { tPanel, usePanelT } from "../ui/i18n/panels";
import { Icon } from "../ui/Icon";
import { CopyImageButton, ImagePreview, useImagePreview } from "./ImagePreview";
import {
  ChangeCount,
  ChangesList,
  changeTotals,
  DiffView,
  type ChangedFile,
  type Changes,
  type FileDiff,
} from "./ChangesView";
import { pickLines, textOffset, useSelectedLines, type PickedLines } from "./selection";

// Lines picked out of a file or a diff, to ask about in the chat.
export interface CodeQuote extends PickedLines {
  path: string;
  lang: string | null;
}

interface DirEntry {
  name: string;
  dir: boolean;
  size: number;
}

// `ref`: a note's notes/... path, its notes/... links being the project's.
export type FileView = (
  | { kind: "dir"; path: string; entries: DirEntry[]; truncated: boolean }
  | { kind: "text"; path: string; size: number; content: string; truncated: boolean }
  | { kind: "image" | "binary"; path: string; size: number }
) & { ref?: string };

type Failure = { error: string; path?: string; candidates?: string[] };
export type FileResponse<T> = { value: T } | Failure;
type Fetched<T> = FileResponse<T> | { loading: true };

export function readFileJson<T>(url: string, done: (r: FileResponse<T>) => void): () => void {
  let cancelled = false;
  fetch(url)
    .then(async (res) => {
      const body = (await res.json()) as T & Partial<Failure>;
      if (!cancelled)
        done(
          res.ok
            ? { value: body }
            : { error: body.error ?? res.statusText, path: body.path, candidates: body.candidates },
        );
    })
    .catch((e: unknown) => {
      if (!cancelled) done({ error: e instanceof Error ? e.message : String(e) });
    });
  return () => {
    cancelled = true;
  };
}

function fetchJson<T>(url: string, done: (r: Fetched<T>) => void) {
  done({ loading: true });
  return readFileJson(url, done);
}

function renderFetched<T>(state: Fetched<T>, render: (value: T) => ReactNode) {
  if ("loading" in state) return <div className="file-note">{tPanel("loading")}</div>;
  if ("error" in state) return <div className="file-note file-error">{state.error}</div>;
  return render(state.value);
}

// Fixed so the line gutter, the code and the target-line band stay aligned.
const LINE_HEIGHT = 18;
// Highlighting a huge file blocks the main thread; beyond this it is plain.
const HIGHLIGHT_LIMIT = 300_000;

const LANG_BY_EXT: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonl: "json",
  md: "markdown",
  c: "c",
  h: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  cs: "csharp",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  lua: "lua",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  yaml: "yaml",
  yml: "yaml",
  css: "css",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  sql: "sql",
  diff: "diff",
  patch: "diff",
};

function normPath(p: string): string {
  const s = p.replace(/\\/g, "/");
  return WIN_DRIVE.test(s) ? s.toLowerCase() : s;
}

export function languageFor(path: string): string | null {
  const name = path.split(/[\\/]/).pop() ?? "";
  if (/^(GNU)?makefile$/i.test(name)) return "makefile";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return LANG_BY_EXT[ext] ?? null;
}

function parentOf(path: string): string {
  if (WIN_DRIVE.test(path)) {
    const sep = path.includes("\\") ? "\\" : "/";
    const trimmed = path.replace(/[\\/]+$/, "");
    if (trimmed.length <= 2) return `${trimmed}${sep}`;
    const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    return cut <= 2 ? `${trimmed.slice(0, 2)}${sep}` : trimmed.slice(0, cut);
  }
  const trimmed = path.replace(/\/+$/, "");
  // Not yet resolved by the server (still loading, or failed).
  if (!trimmed.startsWith("/")) return trimmed === "." ? ".." : `${trimmed}/..`;
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

// Within a root, the path from it: after the root picker, or after the
// root's own name when there is no picker.
function shownPath(path: string, root: FileRoot | undefined, picker: boolean): string {
  if (!root) return path;
  const rest = path
    .slice(root.path.length)
    .replace(/^[\\/]/, "")
    .replace(/\\/g, "/");
  if (picker) return rest || "/";
  const name = root.path.split(/[\\/]/).filter(Boolean).pop() ?? root.path;
  return rest ? `${name}/${rest}` : name;
}

// A reference found inside a previewed file, relative to that file's folder.
function resolveFrom(dir: string, ref: string): string {
  if (ref.startsWith("/") || ref.startsWith("~") || WIN_DRIVE.test(ref)) return ref;
  const sep = /^[A-Za-z]:\\/.test(dir) ? "\\" : "/";
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]/);
  const drive = /^[A-Za-z]:$/.test(parts[0] ?? "");
  const minLen = drive || dir.startsWith("/") ? 1 : 0;
  for (const seg of ref.split(/[\\/]/)) {
    if (seg === "..") {
      if (parts.length > minLen) parts.pop();
    } else if (seg && seg !== ".") {
      parts.push(seg);
    }
  }
  if (drive && parts.length === 1) return `${parts[0]}${sep}`;
  return parts.join(sep) || "/";
}

export function CodeView({
  content,
  lang,
  target,
  onPick,
}: {
  content: string;
  lang: string | null;
  target: FileRef;
  onPick?: (lines: PickedLines | null) => void;
}) {
  const lines = useMemo(() => {
    const n = content.split("\n").length;
    return content.endsWith("\n") ? n - 1 : n;
  }, [content]);
  const body = useMemo((): ReactNode => {
    if (!lang || content.length > HIGHLIGHT_LIMIT) return content;
    const tree = highlightTree(lang, content);
    // Its typings name the global JSX namespace React 19 no longer has.
    return tree ? (toJsxRuntime(tree, { Fragment, jsx, jsxs }) as ReactNode) : content;
  }, [content, lang]);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (target.line && scroller.current) {
      scroller.current.scrollTop = Math.max(0, (target.line - 4) * LINE_HEIGHT);
    }
  }, [target.line, content]);
  const gutter = useMemo(() => Array.from({ length: lines }, (_, i) => i + 1).join("\n"), [lines]);
  const text = useRef<HTMLPreElement>(null);
  const read = useCallback(
    (range: Range) => {
      const pre = text.current;
      return (
        pre && pickLines(content, textOffset(pre, range, "start"), textOffset(pre, range, "end"))
      );
    },
    [content],
  );
  useSelectedLines(text, read, onPick);
  return (
    <div className="code-view" ref={scroller}>
      <div className="code-view-inner">
        {target.line && (
          <div
            className="code-mark"
            style={{
              top: (target.line - 1) * LINE_HEIGHT,
              height: ((target.endLine ?? target.line) - target.line + 1) * LINE_HEIGHT,
            }}
          />
        )}
        <div className="code-gutter" aria-hidden="true">
          {gutter}
        </div>
        <pre className="code-text hljs" ref={text}>
          <code>{body}</code>
        </pre>
      </div>
    </div>
  );
}

function DirView({
  view,
  open,
}: {
  view: Extract<FileView, { kind: "dir" }>;
  open: (p: string) => void;
}) {
  const t = usePanelT();
  const sep = /^[A-Za-z]:\\/.test(view.path) ? "\\" : "/";
  const base = view.path.replace(/[\\/]+$/, "");
  return (
    <div className="dir-view">
      {view.entries.map((e) => (
        <button
          key={e.name}
          className={`dir-entry${e.dir ? " is-dir" : ""}`}
          onClick={() => open(`${base}${sep}${e.name}`)}
        >
          <FileIcon name={e.name} dir={e.dir} />
          <span className="clip dir-entry-name">
            {e.name}
            {e.dir && <span className="dir-slash">/</span>}
          </span>
          {!e.dir && <span className="dir-entry-size">{formatSize(e.size)}</span>}
        </button>
      ))}
      {view.entries.length === 0 && <div className="file-note">{t("emptyFolder")}</div>}
      {view.truncated && <div className="file-note">{t("dirTruncated")}</div>}
    </div>
  );
}

// A folder to start browsing from: the workspace's, or for a project each
// session's (the repository and its worktrees).
export interface FileRoot {
  label: string;
  path: string;
}

// Read-only preview of a file or folder, in the Files panel: code with line
// numbers (jumping to the referenced line), rendered markdown, images,
// folder listings; and the branch's changes against its base, file by
// file. Lines selected in a file or a diff can be asked about in the chat.
// Relative paths resolve against `wsId`'s folder; the parent remounts it
// (a new key) for each file opened from the chat.
export function FilesPanel({
  wsId,
  target,
  roots,
  onAsk,
  onOpen,
  changesOnly,
  openFile,
}: {
  wsId: string;
  target: FileRef;
  roots: FileRoot[];
  onAsk?: (quote: CodeQuote) => void;
  // Each path the reader opens within the panel.
  onOpen?: (ref: FileRef) => void;
  // Only the changes of `target`'s folder, a changed file opened elsewhere.
  changesOnly?: boolean;
  openFile?: (path: string) => void;
}) {
  const t = usePanelT();
  const [ref, setRef] = useState(target);
  const [load, setLoad] = useState<Fetched<FileView>>({ loading: true });
  // A line to show is a line of the source, not of the rendered page.
  const [source, setSource] = useState(!!target.line);
  // The branch's changes, and the one whose diff is shown.
  const [changesOn, setChangesOn] = useState(!!changesOnly);
  const [changes, setChanges] = useState<Fetched<Changes>>({ loading: true });
  const [changed, setChanged] = useState<ChangedFile | null>(null);
  const [diff, setDiff] = useState<Fetched<FileDiff>>({ loading: true });
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const fold = (folder: string) =>
    setFolded((c) => {
      const next = new Set(c);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
  const [picked, setPicked] = useState<PickedLines | null>(null);
  const pick = onAsk && setPicked;
  const askButton = (path: string, lang: string | null) =>
    onAsk &&
    picked && (
      <button
        className="fp-btn fp-ask"
        title={t("askLinesTitle")}
        // Keeps the selection: the click reads it.
        onPointerDown={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onAsk({ ...picked, path, lang });
          document.getSelection()?.removeAllRanges();
        }}
      >
        {picked.to > picked.from
          ? t("askLinesRange", { from: picked.from, to: picked.to })
          : t("askLinesSingle", { from: picked.from })}
      </button>
    );

  const literal = ref.literalPath ? "&literal=1" : "";
  useEffect(() => {
    if (changesOnly) return;
    const query = `ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(ref.path)}${literal}`;
    return fetchJson<FileView>(`api/file?${query}`, setLoad);
  }, [wsId, ref.path, ref.literalPath, changesOnly, literal]);

  const view = "value" in load ? load.value : null;
  const path = view?.path ?? ("path" in load && load.path ? load.path : ref.path);
  const rawUrl = (p: string) => workspaceRawUrl(wsId, p, ref.literalPath);
  const raw = rawUrl(path);
  const filename = path.split(/[\\/]/).pop() || path;
  const image = useImagePreview(raw, !changesOn && view?.kind === "image" ? view.size : null);
  const isMarkdown = view?.kind === "text" && languageFor(path) === "markdown";
  const go = (next: FileRef) => {
    if (next.path !== ref.path || Boolean(next.literalPath) !== Boolean(ref.literalPath)) {
      setLoad({ loading: true });
    }
    setSource(!!next.line);
    setRef(next);
    onOpen?.(next);
  };
  const open = (p: string) => go({ path: p });
  // A note reads paths as the board does: notes/... in the project's notes,
  // ./ and ../ from the note, the rest from the session's folder.
  const noteRef = (p: string): string => {
    const notes = path.slice(0, path.length - view!.ref!.length + "notes".length);
    if (/^notes(\/|$)/.test(p)) return notes + p.slice("notes".length);
    return /^\.\.?\//.test(p) ? resolveFrom(parentOf(path), p) : p;
  };
  const resolveImage = (p: string) => {
    if (view?.ref) return rawUrl(noteRef(p));
    if (p.startsWith("/") || WIN_DRIVE.test(p)) return rawUrl(p);
    const dir = parentOf(path);
    // A literal preview keeps '..' for the filesystem to walk across symlinks.
    return rawUrl(literal ? `${dir.replace(/[\\/]+$/, "")}/${p}` : resolveFrom(dir, p));
  };
  const openRef = (r: string) => {
    const parsed = splitFileRef(r);
    go({
      ...parsed,
      path: view?.ref ? noteRef(parsed.path) : resolveFrom(parentOf(path), parsed.path),
    });
  };
  // Worktrees usually live inside the repository: the deepest folder wins.
  const norm = normPath(path);
  const root = roots
    .filter((r) => {
      const rp = normPath(r.path);
      return norm === rp || norm.startsWith(rp.endsWith("/") ? rp : `${rp}/`);
    })
    .reduce<FileRoot | undefined>(
      (a, r) => (a && a.path.length >= r.path.length ? a : r),
      undefined,
    );

  const dir = root?.path ?? ".";
  const repo = `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(dir)}`;
  useEffect(
    () => (changesOn ? fetchJson<Changes>(`api/diff?${repo}`, setChanges) : undefined),
    [changesOn, repo],
  );
  const against = "value" in changes ? changes.value.against : null;
  useEffect(() => {
    if (!changed || !against) return;
    const q = new URLSearchParams({ path: changed.path, against });
    if (changed.oldPath) q.set("old", changed.oldPath);
    if (changed.status === "untracked") q.set("untracked", "1");
    return fetchJson<FileDiff>(`api/diff/file?${repo}&${q}`, setDiff);
  }, [changed, against, repo]);
  const top = "value" in changes ? changes.value.top : dir;

  if (changesOn) {
    const shown = changed ? `${top}/${changed.path}` : top;
    return (
      <div className="files-panel">
        <div className="fp-bar">
          {(changed || !changesOnly) && (
            <button
              className="fp-btn fp-up"
              title={changed ? t("allChangesTitle") : t("filesTitle")}
              onClick={() => (changed ? setChanged(null) : setChangesOn(false))}
            >
              <Icon name="up" />
            </button>
          )}
          <span className="clip fp-path" title={shown}>
            <bdi>
              {changed ? changed.path : changesOnly ? (root?.label ?? top) : t("changesTitle")}
            </bdi>
          </span>
          {changed ? (
            <ChangeCount added={changed.added} removed={changed.removed} />
          ) : (
            "value" in changes && <ChangeCount {...changeTotals(changes.value.files)} />
          )}
          {changed && changed.status !== "deleted" && (
            <button
              className="fp-btn"
              title={t("openFileTitle")}
              onClick={() => {
                if (changesOnly) return openFile?.(shown);
                setChangesOn(false);
                setChanged(null);
                open(shown);
              }}
            >
              {t("open")}
            </button>
          )}
          {!changesOnly && (
            <button
              className="fp-btn fp-toggle on"
              title={t("backToFilesTitle")}
              aria-pressed="true"
              onClick={() => {
                setChangesOn(false);
                setChanged(null);
              }}
            >
              <Icon name="changes" />
            </button>
          )}
        </div>
        <div className="fp-body">
          {changed
            ? renderFetched(diff, (value) => (
                <DiffView diff={value} lang={languageFor(changed.path)} onPick={pick} />
              ))
            : renderFetched(changes, (value) => (
                <ChangesList changes={value} open={setChanged} closed={folded} toggle={fold} />
              ))}
        </div>
        {changed && askButton(shown, "diff")}
      </div>
    );
  }

  const canDownload = view != null && view.kind !== "dir";
  return (
    <div className="files-panel">
      <div className="fp-bar fp-file-bar">
        <div className="fp-location">
          <button
            className="fp-btn fp-up"
            title={t("parentFolderTitle")}
            onClick={() => open(parentOf(path))}
          >
            <Icon name="parent" />
          </button>
          {roots.length > 1 && (
            <select
              className="fp-roots"
              aria-label={t("folderSelectLabel")}
              value={root?.path ?? ""}
              onChange={(e) => open(e.target.value)}
            >
              {!root && <option value="">{t("folderElsewhere")}</option>}
              {roots.map((r) => (
                <option key={r.path} value={r.path}>
                  {r.label}
                </option>
              ))}
            </select>
          )}
          <span className="clip fp-path" title={path}>
            <bdi>{shownPath(path, root, roots.length > 1)}</bdi>
          </span>
        </div>
        <div className="fp-actions">
          {isMarkdown && (
            <button className="fp-btn" onClick={() => setSource((v) => !v)}>
              {source ? t("markdownPreview") : t("markdownSource")}
            </button>
          )}
          <CopyButton
            className="fp-btn"
            source={path}
            label={t("copyPathTitle")}
            icon="copyPath"
            text={() => path}
          />
          {view?.kind === "image" && <CopyImageButton key={raw} raw={raw} preview={image} />}
          {canDownload && (
            <>
              <a
                className="fp-btn"
                href={raw + "&download=1"}
                download={filename}
                title={t("downloadFile")}
                aria-label={t("downloadFile")}
              >
                <Icon name="download" />
              </a>
              <a
                className="fp-btn"
                href={raw}
                target="_blank"
                rel="noopener noreferrer"
                title={t("rawFileTitle")}
                aria-label={t("rawFile")}
              >
                <Icon name="external" />
              </a>
            </>
          )}
          <button
            className="fp-btn fp-toggle"
            title={t("changesAgainstBaseTitle")}
            aria-pressed="false"
            onClick={() => setChangesOn(true)}
          >
            <Icon name="changes" />
          </button>
        </div>
      </div>
      <div className="fp-body">
        {"loading" in load && <div className="file-note">{t("loading")}</div>}
        {"error" in load && <div className="file-note file-error">{load.error}</div>}
        {view?.kind === "dir" && <DirView view={view} open={open} />}
        {view?.kind === "text" &&
          (isMarkdown && !source ? (
            <div className="file-markdown message-content">
              <FileOpenContext.Provider value={openRef}>
                <ImagePathContext.Provider value={resolveImage}>
                  <MdBlock>{view.content}</MdBlock>
                </ImagePathContext.Provider>
              </FileOpenContext.Provider>
            </div>
          ) : (
            <CodeView content={view.content} lang={languageFor(path)} target={ref} onPick={pick} />
          ))}
        {view?.kind === "text" && view.truncated && (
          <div className="file-note">
            {t("fileTruncated", {
              shown: formatSize(utf8Length(view.content)),
              total: formatSize(view.size),
            })}
          </div>
        )}
        {view?.kind === "image" && <ImagePreview preview={image} alt={path} />}
        {view?.kind === "binary" && (
          <div className="file-note">
            {t("binaryFilePrefix", { size: formatSize(view.size) })}
            <a href={raw} target="_blank" rel="noopener noreferrer">
              {t("openRawLink")}
            </a>
          </div>
        )}
      </div>
      {view?.kind === "text" && askButton(path, languageFor(path))}
    </div>
  );
}
