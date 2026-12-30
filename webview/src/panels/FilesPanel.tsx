import type { ChangedFile, Changes, FileDiff, LocalChanges } from "../../../shared/repo-files";
import { SegmentedControl } from "../ui/SegmentedControl";
import type { FileRoot } from "./fileRoots";
import { useEffect, useState, useRef, type ReactNode } from "react";
import { FileActions } from "./FileActions";
import { CopyButton } from "../ui/CopyButton";
import { DocumentReader, ReaderActions } from "../documents/DocumentReader";
import { useDocumentNavigation } from "../documents/useDocumentNavigation";
import type { ReaderTarget } from "../domain/documentTypes";

import { WIN_DRIVE, workspaceRawUrl, type FileRef } from "../ui/fileRef";
import { formatSize, utf8Length } from "../ui/format";
import { languageFor } from "../documents/CodeView";
import { FileIcon } from "./FileIcon";
import { PanelSpinner } from "./SidePanel";
import { tPanel, usePanelT } from "../ui/i18n/panels";
import { useFileJson, type FileResponse, type FileView } from "./fileJson";
import { Icon } from "../ui/Icon";
import { MediaPlayer } from "../media/MediaPlayer";
import { playbackKind } from "../media/localMedia";
import { CopyImageButton, ImagePreview, useImagePreview } from "./ImagePreview";
import {
  ChangeCount,
  ChangesList,
  changeTotals,
  DiffView,
  type LocalScope,
  scopes,
} from "./ChangesView";

type Fetched<T> = FileResponse<T> | { loading: true };

function isLocalBrowser(): boolean {
  if (typeof window === "undefined") return false;
  const h = window.location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function renderFetched<T>(state: Fetched<T>, render: (value: T) => ReactNode) {
  if ("loading" in state) return <PanelSpinner label={tPanel("loadingChanges")} />;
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
  initialMode,
  onModeChange,
  openFile,
}: {
  wsId: string;
  target: FileRef;
  roots: FileRoot[];
  // Each path the reader opens within the panel.
  onOpen?: (ref: FileRef) => void;
  // Only the changes of `target`'s folder, a changed file opened elsewhere.
  changesOnly?: boolean;
  initialMode?: "branch" | "local";
  onModeChange?: (mode: undefined | "branch" | "local") => void;
  openFile?: (path: string) => void;
}) {
  const t = usePanelT();
  const nav = useDocumentNavigation(target);
  const ref = nav.current.target;
  const last = useRef(ref);
  useEffect(() => {
    if (last.current !== ref) {
      last.current = ref;
      onOpen?.(ref);
    }
  }, [ref, onOpen]);
  const [mode, setMode] = useState(initialMode ?? (changesOnly ? "branch" : undefined));
  const changesOn = !!mode;
  const [changed, setChanged] = useState<(ChangedFile & { scope?: LocalScope }) | null>(null);
  const switchMode = (next: typeof mode) => {
    setMode(next);
    onModeChange?.(next);
    setChanged(null);
  };
  const [revealing, setRevealing] = useState(false);
  const openBinaryRaw = () => {
    if (revealing) return;
    setRevealing(true);
    fetch("api/file/reveal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ws: wsId,
        path: ref.path,
        ...(ref.literalPath ? { literal: true } : {}),
      }),
    })
      .then((res) => {
        if (!res.ok) window.open(raw, "_blank", "noopener,noreferrer");
      })
      .catch(() => {
        window.open(raw, "_blank", "noopener,noreferrer");
      })
      .finally(() => setRevealing(false));
  };
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const fold = (folder: string) =>
    setFolded((c) => {
      const next = new Set(c);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
  const literal = ref.literalPath ? "&literal=1" : "";
  const url = `api/file?ws=${encodeURIComponent(wsId)}&path=${encodeURIComponent(ref.path)}${literal}`;
  const load: Fetched<FileView> = useFileJson(changesOnly ? null : url, nav.revision) ?? {
    loading: true,
  };
  const view = "value" in load ? load.value : null;
  const path = view?.path ?? ("path" in load && load.path ? load.path : ref.path);
  const rawUrl = (p: string) => workspaceRawUrl(wsId, p, ref.literalPath);
  const raw = rawUrl(path);
  const filename = path.split(/[\\/]/).pop() || path;
  const image = useImagePreview(!changesOn && view?.kind === "image" ? raw : undefined);
  const media = view?.kind === "binary" && playbackKind(raw);
  const go = nav.navigate;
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
  const openRef = (parsed: ReaderTarget) =>
    go({
      ...parsed,
      path: view?.ref ? noteRef(parsed.path) : resolveFrom(parentOf(path), parsed.path),
    });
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

  const dir = changesOnly ? target.path : (root?.path ?? ".");
  const repo = `ws=${encodeURIComponent(wsId)}&dir=${encodeURIComponent(dir)}`;
  const changes: Fetched<Changes | LocalChanges> = useFileJson<Changes | LocalChanges>(
    changesOn ? `api/diff?${repo}${mode === "local" ? "&mode=local" : ""}` : null,
    0,
  ) ?? { loading: true };
  const list = "value" in changes ? changes.value : null;
  const q = new URLSearchParams();
  if (changed) {
    q.set("path", changed.path);
    if (changed.oldPath) q.set("old", changed.oldPath);
    if (changed.scope) q.set("scope", changed.scope);
    else if (list && "against" in list) {
      q.set("against", list.against);
      if (changed.status === "untracked") q.set("untracked", "1");
    }
  }
  const diff: Fetched<FileDiff> = useFileJson<FileDiff>(
    changed && list ? `api/diff/file?${repo}&${q}` : null,
    0,
  ) ?? {
    loading: true,
  };
  const top = "value" in changes ? changes.value.top : dir;

  if (changesOn) {
    const shown = changed ? `${top.replace(/\/$/, "")}/${changed.path}` : top;
    return (
      <div className="files-panel">
        <div className="fp-bar">
          {(changed || !changesOnly) && (
            <button
              type="button"
              className="fp-btn icon-btn fp-up"
              title={changed ? t("allChangesTitle") : t("filesTitle")}
              aria-label={changed ? t("allChangesTitle") : t("filesTitle")}
              onClick={() => (changed ? setChanged(null) : switchMode(undefined))}
            >
              <Icon name="up" />
            </button>
          )}
          <span className="clip fp-path" title={shown}>
            <bdi>{changed ? changed.path : changesOnly ? (root?.label ?? top) : "Changes"}</bdi>
          </span>
          {changed && (
            <CopyButton
              className="fp-btn icon-btn"
              source={shown}
              label={t("copyPathTitle")}
              icon="copyPath"
              text={() => shown}
            />
          )}
          {changed ? (
            <ChangeCount added={changed.added} removed={changed.removed} />
          ) : (
            <>
              {mode === "branch" && list && "files" in list && (
                <ChangeCount {...changeTotals(list.files)} />
              )}
              <SegmentedControl
                label="Compare changes"
                value={mode}
                options={[
                  { value: "branch", label: t("scopeBranch") },
                  { value: "local", label: t("scopeLocal") },
                ]}
                onChange={switchMode}
              />
            </>
          )}
          {changed && changed.status !== "deleted" && (
            <button
              type="button"
              className="fp-btn"
              title={t("openFileTitle")}
              onClick={() => {
                if (changesOnly) return openFile?.(shown);
                switchMode(undefined);
                open(shown);
              }}
            >
              Open
            </button>
          )}
          {!changesOnly && (
            <button
              type="button"
              className="fp-btn icon-btn fp-toggle on"
              title={t("backToFilesTitle")}
              aria-label={t("backToFilesTitle")}
              aria-pressed="true"
              onClick={() => switchMode(undefined)}
            >
              <Icon name="changes" />
            </button>
          )}
        </div>
        <div className="fp-body" aria-busy={"loading" in (changed ? diff : changes)}>
          {changed
            ? renderFetched(diff, (value) => (
                <DiffView diff={value} lang={languageFor(changed.path)} />
              ))
            : renderFetched(changes, (value) => (
                <>
                  {"files" in value ? (
                    <ChangesList
                      files={value.files}
                      title={
                        value.base ? (
                          <>
                            against <span className="changes-base">{value.base}</span>
                          </>
                        ) : (
                          "not committed"
                        )
                      }
                      open={setChanged}
                      closed={folded}
                      toggle={fold}
                    />
                  ) : scopes.some((scope) => value[scope].length) ? (
                    scopes.map(
                      (scope) =>
                        value[scope].length > 0 && (
                          <ChangesList
                            key={scope}
                            scope={scope}
                            files={value[scope]}
                            title={scope[0].toUpperCase() + scope.slice(1)}
                            open={(file) => setChanged({ ...file, scope })}
                            closed={folded}
                            toggle={fold}
                          />
                        ),
                    )
                  ) : (
                    <div className="file-note">No local changes</div>
                  )}
                  {value.truncated && (
                    <div className="file-note">Only the first files are listed.</div>
                  )}
                </>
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
            type="button"
            className="fp-btn icon-btn fp-up"
            title={t("parentFolderTitle")}
            aria-label={t("parentFolderTitle")}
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
        <FileActions>
          <div className="fp-actions">
            <ReaderActions nav={nav} path={view?.kind === "text" ? path : undefined} />
            <div className="fp-group">
              <CopyButton
                className="fp-btn icon-btn"
                source={path}
                label={t("copyPathTitle")}
                icon="copyPath"
                text={() => path}
              />
            </div>
          </div>
          <div className="fp-actions">
            {(view?.kind === "image" || canDownload) && (
              <div className="fp-group">
                {view?.kind === "image" && <CopyImageButton key={raw} raw={raw} preview={image} />}
                {canDownload && (
                  <>
                    <a
                      className="fp-btn icon-btn"
                      href={raw + "&download=1"}
                      download={filename}
                      title={t("downloadFile")}
                      aria-label={t("downloadFile")}
                    >
                      <Icon name="download" />
                    </a>
                    <a
                      className="fp-btn icon-btn"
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
              </div>
            )}
            <div className="fp-group">
              <button
                type="button"
                className="fp-btn icon-btn fp-toggle"
                title={t("changesAgainstBaseTitle")}
                aria-label={t("changesAgainstBaseTitle")}
                aria-pressed="false"
                onClick={() => switchMode("branch")}
              >
                <Icon name="changes" />
              </button>
            </div>
          </div>
        </FileActions>
      </div>
      <div className="fp-body">
        {"loading" in load && <PanelSpinner label={t("loadingFile")} />}
        {"error" in load && <div className="file-note file-error">{load.error}</div>}
        {view?.kind === "dir" && <DirView view={view} open={open} />}
        {view?.kind === "text" && (
          <DocumentReader
            key={JSON.stringify([wsId, ref, nav.current.mode])}
            nav={nav}
            context={{ kind: "workspace", wsId }}
            path={path}
            content={view.content}
            resolveImage={resolveImage}
            onNavigate={openRef}
          />
        )}
        {view?.kind === "text" && view.truncated && (
          <div className="file-note">
            {t("fileTruncated", {
              shown: formatSize(utf8Length(view.content)),
              total: formatSize(view.size),
            })}
          </div>
        )}
        {view?.kind === "image" && <ImagePreview preview={image} alt={path} />}
        {media ? (
          <MediaPlayer key={raw} kind={media} src={raw} name={filename} />
        ) : (
          view?.kind === "binary" && (
            <div className="file-note">
              {t("binaryFilePrefix", { size: formatSize(view.size) })}
              <a
                href={raw}
                target="_blank"
                rel="noopener noreferrer"
                title={isLocalBrowser() ? t("openRawLocalTitle") : undefined}
                onClick={
                  isLocalBrowser()
                    ? (e) => {
                        e.preventDefault();
                        openBinaryRaw();
                      }
                    : undefined
                }
              >
                {t("openRawLink")}
              </a>
            </div>
          )
        )}
      </div>
    </div>
  );
}
