import { useState, useEffect } from "react";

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

export function useFileJson<T = FileView>(url: string | null, revision: number) {
  const [state, setState] = useState<{
    url: string;
    revision: number;
    result: FileResponse<T>;
  }>();
  useEffect(() => {
    if (!url) {
      setState(undefined);
      return;
    }
    return readFileJson<T>(url, (result) => setState({ url, revision, result }));
  }, [url, revision]);
  return state?.url === url && state.revision === revision ? state.result : null;
}
