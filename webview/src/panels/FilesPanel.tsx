import type { Workspace } from "../domain/client";
import { useEffect, useState, type ReactNode } from "react";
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
import { CodeView, languageFor } from "./CodeView";
import { FileIcon } from "./FileIcon";
import { readFileJson, type FileResponse, type FileView } from "./fileJson";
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

type Fetched<T> = FileResponse<T> | { loading: true };

function fetchJson<T>(url: string, done: (r: Fetched<T>) => void) {
  done({ loading: true });
  return readFileJson(url, done);
}

function renderFetched<T>(state: Fetched<T>, render: (value: T) => ReactNode) {
  if ("loading" in state) return <div className="file-note">Loading…</div>;
  if ("error" in state) return <div className="file-note file-error">{state.error}</div>;
  return render(state.value);
}

function normPath(p: string): string {
  const s = p.replace(/\\/g, "/");
  return WIN_DRIVE.test(s) ? s.toLowerCase() : s;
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

function DirView({
  view,
  open,
}: {
  view: Extract<FileView, { kind: "dir" }>;
  open: (p: string) => void;
}) {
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
      {view.entries.length === 0 && <div className="file-note">Empty folder</div>}
      {view.truncated && <div className="file-note">Only the first entries are listed.</div>}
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
// file.
// Relative paths resolve against `wsId`'s folder; the parent remounts it
// (a new key) for each file opened from the chat.
export function FilesPanel({
  wsId,
  target,
  roots,
  onOpen,
  changesOnly,
  openFile,
}: {
  wsId: string;
  target: FileRef;
  roots: FileRoot[];
  // Each path the reader opens within the panel.
  onOpen?: (ref: FileRef) => void;
  // Only the changes of `target`'s folder, a changed file opened elsewhere.
  changesOnly?: boolean;
  openFile?: (path: string) => void;
}) {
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
    const shown = changed ? `${top.replace(/\/$/, "")}/${changed.path}` : top;
    return (
      <div className="files-panel">
        <div className="fp-bar">
          {(changed || !changesOnly) && (
            <button
              className="fp-btn fp-up"
              title={changed ? "All changes" : "Files"}
              onClick={() => (changed ? setChanged(null) : setChangesOn(false))}
            >
              <Icon name="up" />
            </button>
          )}
          <span className="clip fp-path" title={shown}>
            <bdi>{changed ? changed.path : changesOnly ? (root?.label ?? top) : "Changes"}</bdi>
          </span>
          {changed && (
            <CopyButton
              className="fp-btn"
              source={shown}
              label="Copy path"
              icon="copyPath"
              text={() => shown}
            />
          )}
          {changed ? (
            <ChangeCount added={changed.added} removed={changed.removed} />
          ) : (
            "value" in changes && <ChangeCount {...changeTotals(changes.value.files)} />
          )}
          {changed && changed.status !== "deleted" && (
            <button
              className="fp-btn"
              title="Open the file"
              onClick={() => {
                if (changesOnly) return openFile?.(shown);
                setChangesOn(false);
                setChanged(null);
                open(shown);
              }}
            >
              Open
            </button>
          )}
          {!changesOnly && (
            <button
              className="fp-btn fp-toggle on"
              title="Back to the files"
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
                <DiffView diff={value} lang={languageFor(changed.path)} />
              ))
            : renderFetched(changes, (value) => (
                <ChangesList changes={value} open={setChanged} closed={folded} toggle={fold} />
              ))}
        </div>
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
            title="Parent folder"
            onClick={() => open(parentOf(path))}
          >
            <Icon name="parent" />
          </button>
          {roots.length > 1 && (
            <select
              className="fp-roots"
              aria-label="Folder"
              value={root?.path ?? ""}
              onChange={(e) => open(e.target.value)}
            >
              {!root && <option value="">Elsewhere</option>}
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
              {source ? "Preview" : "Source"}
            </button>
          )}
          <CopyButton
            className="fp-btn"
            source={path}
            label="Copy path"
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
                title="Download"
                aria-label="Download"
              >
                <Icon name="download" />
              </a>
              <a
                className="fp-btn"
                href={raw}
                target="_blank"
                rel="noopener noreferrer"
                title="Open raw file in a new tab"
                aria-label="Raw"
              >
                <Icon name="external" />
              </a>
            </>
          )}
          <button
            className="fp-btn fp-toggle"
            title="Changes against the base branch"
            aria-pressed="false"
            onClick={() => setChangesOn(true)}
          >
            <Icon name="changes" />
          </button>
        </div>
      </div>
      <div className="fp-body">
        {"loading" in load && <div className="file-note">Loading…</div>}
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
            <CodeView content={view.content} lang={languageFor(path)} target={ref} />
          ))}
        {view?.kind === "text" && view.truncated && (
          <div className="file-note">
            Showing the first {formatSize(utf8Length(view.content))} of {formatSize(view.size)}.
          </div>
        )}
        {view?.kind === "image" && <ImagePreview preview={image} alt={path} />}
        {view?.kind === "binary" && (
          <div className="file-note">
            Binary file ({formatSize(view.size)}).{" "}
            <a href={raw} target="_blank" rel="noopener noreferrer">
              Open raw
            </a>
          </div>
        )}
      </div>
    </div>
  );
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
