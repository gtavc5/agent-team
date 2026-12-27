import {
  useCallback,
  useContext,
  useEffect,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ProsePathContext } from "../chat/markdown";
import { DocumentReader, ReaderActions } from "../documents/DocumentReader";
import { type DocumentNavigation } from "../documents/useDocumentNavigation";
import type { ReaderTarget } from "../domain/documentTypes";
import { WIN_DRIVE } from "../ui/fileRef";
import { useFileJson, type FileView } from "../panels/fileJson";
import { FileActions } from "../panels/FileActions";
import { FileIcon } from "../panels/FileIcon";
import { Icon } from "../ui/Icon";
import { MediaPlayer } from "../media/MediaPlayer";
import { playbackKind } from "../media/localMedia";
import { CopyImageButton, ImagePreview, useImagePreview } from "../panels/ImagePreview";
import { formatSize, utf8Length } from "../ui/format";

// The project's notes on the board page: their folders as a tree on the
// left, a file in full on the right. Paths are as the board writes them:
// notes/... in the project's notes, other relative ones in its repository,
// absolute ones as they are; the server reads nothing outside those two.

function fileUrl(project: string, path: string, raw = false): string {
  return `api/file${raw ? "/raw" : ""}?project=${encodeURIComponent(project)}&path=${encodeURIComponent(path)}`;
}

// Whether the server would read a path the board names: not one climbing
// out of the repository, nor an absolute one outside it (its notes are
// named notes/...).
export function reachable(path: string, root: string | null): boolean {
  if (path.startsWith("~")) return false;
  if (path.startsWith("/") || WIN_DRIVE.test(path)) {
    if (root === null) return false;
    const norm = (s: string) => {
      const u = s.replace(/\\/g, "/").replace(/\/+$/, "");
      return /^[A-Za-z]:/.test(u) ? u.toLowerCase() : u;
    };
    const p = norm(path);
    const r = norm(root);
    return p === r || p.startsWith(r ? `${r}/` : "/");
  }
  let depth = 0;
  for (const seg of path.split(/[\\/]/)) {
    if (seg === "..") depth--;
    else if (seg !== "." && seg !== "") depth++;
    if (depth < 0) return false;
  }
  return true;
}

// A reference made from inside `from`: ./ and ../ against its folder, the
// rest as the board reads any path.
export function refFrom(from: string, ref: string): string {
  if (!/^\.\.?\//.test(ref)) return ref;
  const parts = from.split("/").slice(0, -1);
  for (const seg of ref.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  const joined = parts.join("/");
  return from.startsWith("/") && !joined.startsWith("/") ? `/${joined}` : joined;
}

type Listing =
  { entries: Array<{ name: string; dir: boolean }> } | { error: string; missing: boolean } | null;

// The notes' folders, each listed when it is first opened; the archive
// starts closed, the rest open.
function NotesTree({
  project,
  selected,
  onSelect,
}: {
  project: string;
  selected: string | null;
  onSelect: (path: string) => void;
}) {
  const [listings, setListings] = useState<Map<string, Listing>>(new Map());
  const [open, setOpen] = useState<Set<string>>(new Set(["notes"]));

  const load = useCallback(
    (dir: string) => {
      setListings((m) => (m.has(dir) ? m : new Map(m).set(dir, null)));
      fetch(fileUrl(project, dir))
        .then(async (res) => {
          const body = (await res.json()) as FileView & { error?: string };
          const listing: Listing =
            res.ok && body.kind === "dir"
              ? { entries: body.entries }
              : { error: body.error ?? "Not a folder", missing: res.status === 404 };
          setListings((m) => new Map(m).set(dir, listing));
          // A folder's subfolders open with it, the archive aside.
          if (dir === "notes" && "entries" in listing) {
            const subs = listing.entries.filter((e) => e.dir && e.name !== "_archive");
            setOpen((o) => new Set([...o, ...subs.map((e) => `notes/${e.name}`)]));
          }
        })
        .catch((e: unknown) =>
          setListings((m) =>
            new Map(m).set(dir, {
              error: e instanceof Error ? e.message : String(e),
              missing: false,
            }),
          ),
        );
    },
    [project],
  );

  // The folders that hold the selected note open too.
  useEffect(() => {
    if (!selected?.startsWith("notes/")) return;
    const parts = selected.split("/").slice(0, -1);
    const dirs = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    setOpen((o) => (dirs.every((d) => o.has(d)) ? o : new Set([...o, ...dirs])));
  }, [selected]);

  useEffect(() => {
    for (const dir of open) if (!listings.has(dir)) load(dir);
  }, [open, listings, load]);

  const toggle = (dir: string) =>
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(dir)) next.delete(dir);
      else next.add(dir);
      return next;
    });

  const branch = (dir: string, depth: number): ReactNode => {
    const listing = listings.get(dir);
    if (!listing) return depth === 0 ? <div className="bn-note">Loading…</div> : null;
    if ("error" in listing) {
      return (
        <div className="bn-note">
          {depth === 0 && listing.missing ? "No notes yet." : listing.error}
        </div>
      );
    }
    if (depth === 0 && listing.entries.length === 0) {
      return <div className="bn-note">No notes yet.</div>;
    }
    return listing.entries.map((e) => {
      const path = `${dir}/${e.name}`;
      const expanded = open.has(path);
      return (
        <div key={path} role="none">
          <button
            role="treeitem"
            aria-expanded={e.dir ? expanded : undefined}
            aria-selected={!e.dir && path === selected}
            className={`bn-item${e.dir ? " is-dir" : ""}${path === selected ? " selected" : ""}`}
            style={{ "--depth": depth } as CSSProperties}
            title={path}
            onClick={() => (e.dir ? toggle(path) : onSelect(path))}
          >
            {e.dir ? (
              <span className={`bn-caret${expanded ? " open" : ""}`} aria-hidden="true">
                <Icon name="chevron" />
              </span>
            ) : (
              <span className="bn-caret" aria-hidden="true" />
            )}
            <FileIcon name={e.name} dir={e.dir} />
            <span className="bn-name">{e.name}</span>
          </button>
          {e.dir && expanded && branch(path, depth + 1)}
        </div>
      );
    });
  };

  return (
    <div className="bn-tree" role="tree" aria-label="Notes">
      {branch("notes", 0)}
    </div>
  );
}

// One file (or folder) of the project in full: markdown rendered, other
// text as code with its line marked, a folder's entries, an image.
export function FilePreview({
  project,
  nav,
  onClose,
}: {
  project: string;
  nav: DocumentNavigation;
  onClose: () => void;
}) {
  const file = nav.current.target;
  const result = useFileJson(fileUrl(project, file.path), nav.revision);
  const view = result && "value" in result ? result.value : null;
  const raw = fileUrl(project, file.path, true);
  const image = useImagePreview(view?.kind === "image" ? raw : undefined);
  const media = view?.kind === "binary" && playbackKind(raw);
  const found = view?.ref;
  const resolveImage = (ref: string) =>
    fileUrl(project, refFrom(found ?? file.path.replace(/\\/g, "/"), ref), true);
  const { update } = nav;
  useEffect(() => {
    if (found && found.replace(/\/+$/, "") !== file.path.replace(/\/+$/, ""))
      update({ target: { ...file, path: found } });
  }, [found, file, update]);
  const openRef = (r: ReaderTarget) =>
    nav.navigate({ ...r, path: refFrom(found ?? file.path, r.path) });
  const accept = useContext(ProsePathContext);
  const acceptHere = useCallback(
    (ref: string) => accept?.(refFrom(file.path, ref)) ?? true,
    [accept, file.path],
  );
  const name = file.path.split(/[\\/]/).filter(Boolean).pop() ?? file.path;
  return (
    <section className="bn-preview" aria-label={name}>
      <div className="bn-bar">
        <button
          type="button"
          className="bp-back bn-back"
          aria-label="Back to notes"
          title="Back to notes"
          onClick={onClose}
        >
          <Icon name="chevron" />
        </button>
        <span className="clip bn-path" title={view?.path ?? file.path}>
          <bdi>{file.path}</bdi>
        </span>
        <div className="fp-actions">
          <FileActions>
            <ReaderActions nav={nav} path={view?.kind === "text" ? view.path : undefined} />
            {view && view.kind !== "dir" && (
              <div className="fp-group">
                {view.kind === "image" && <CopyImageButton key={raw} raw={raw} preview={image} />}
                <a
                  className="fp-btn icon-btn"
                  href={raw + "&download=1"}
                  download={name}
                  title="Download"
                  aria-label="Download"
                >
                  <Icon name="download" />
                </a>
              </div>
            )}
          </FileActions>
          <button
            type="button"
            className="fp-btn icon-btn bn-close"
            aria-label="Close the file"
            title="Close the file"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>
      <div className="bn-body">
        {!result ? (
          <div className="file-note">Loading…</div>
        ) : "error" in result ? (
          <>
            <div className="file-note file-error">{result.error}</div>
            {result.candidates && (
              <div className="dir-view" aria-label="Did you mean">
                <div className="file-note">Did you mean</div>
                {result.candidates.map((c) => (
                  <button key={c} className="dir-entry" onClick={() => nav.navigate({ path: c })}>
                    <FileIcon name={c.split("/").pop() ?? c} dir={false} />
                    <span className="clip dir-entry-name">{c}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : view?.kind === "dir" ? (
          <div className="dir-view">
            {view.entries.map((e) => (
              <button
                key={e.name}
                className={`dir-entry${e.dir ? " is-dir" : ""}`}
                onClick={() => nav.navigate({ path: `${file.path.replace(/\/$/, "")}/${e.name}` })}
              >
                <FileIcon name={e.name} dir={e.dir} />
                <span className="clip dir-entry-name">{e.name}</span>
              </button>
            ))}
          </div>
        ) : view?.kind === "text" ? (
          <ProsePathContext.Provider value={acceptHere}>
            <DocumentReader
              key={JSON.stringify([project, file, nav.current.mode])}
              nav={nav}
              context={{ kind: "project", projectId: project }}
              path={view.path}
              content={view.content}
              resolveImage={resolveImage}
              onNavigate={openRef}
            />
          </ProsePathContext.Provider>
        ) : view?.kind === "image" ? (
          <ImagePreview preview={image} alt={name} />
        ) : media ? (
          <MediaPlayer key={raw} kind={media} src={raw} name={name} />
        ) : (
          <div className="file-note">A binary file: nothing to show.</div>
        )}
        {view?.kind === "text" && view.truncated && (
          <div className="file-note">
            Showing the first {formatSize(utf8Length(view.content))} of {formatSize(view.size)}.
          </div>
        )}
        {view?.kind === "dir" && view.truncated && (
          <div className="file-note">Only the first entries are listed.</div>
        )}
      </div>
    </section>
  );
}

export function NotesView({
  project,
  nav,
  onOpen,
  onClose,
}: {
  project: string;
  nav: DocumentNavigation;
  onOpen: (path: string) => void;
  onClose: () => void;
}) {
  const file = nav.current.target.path ? nav.current.target : null;
  return (
    <div className={`bp-body bn-page${file ? " has-file" : ""}`}>
      <nav className="bp-nav bn-nav" aria-label="Notes">
        <NotesTree project={project} selected={file?.path ?? null} onSelect={onOpen} />
      </nav>
      <main className="bp-main bn-main">
        {file ? (
          <FilePreview project={project} nav={nav} onClose={onClose} />
        ) : (
          <div className="bp-empty">
            The lead&apos;s notes: rules, ideas, what each objective found out. Pick one to read it.
          </div>
        )}
      </main>
    </div>
  );
}
