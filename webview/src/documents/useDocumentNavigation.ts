import { useCallback, useState } from "react";
import type { ReaderMode, ReaderTarget } from "../domain/documentTypes";
import type { HtmlViewportPreset } from "../media/htmlPreviewPolicy";

const MAX_HISTORY = 50;

function entry(target: ReaderTarget, viewport: HtmlViewportPreset = "responsive") {
  const mode: ReaderMode = target.line ? "source" : "preview";
  return {
    target,
    mode,
    viewport,
    // Scroll events update a bookmark without re-rendering the document.
    bookmark: { top: 0 },
  };
}

export function useDocumentNavigation(initial: ReaderTarget) {
  const [state, setState] = useState(() => ({ entries: [entry(initial)], index: 0 }));
  const current = state.entries[state.index];
  const [revision, setRevision] = useState(0);
  const [outline, setOutline] = useState(false);
  const [hasHeadings, setHasHeadings] = useState(false);
  const headingsChanged = useCallback(
    (items: readonly unknown[]) => setHasHeadings(items.length > 0),
    [],
  );
  const reset = useCallback((target: ReaderTarget) => {
    setOutline(false);
    setState({ entries: [entry(target)], index: 0 });
  }, []);
  const navigate = useCallback((target: ReaderTarget) => {
    setOutline(false);
    setState((state) => {
      const { entries, index } = state;
      const prev = entries[index].target;
      if (
        (!target.line || entries[index].mode === "source") &&
        prev.path === target.path &&
        prev.line === target.line &&
        prev.endLine === target.endLine &&
        prev.fragment === target.fragment &&
        !!prev.literalPath === !!target.literalPath
      )
        return state;
      const next = entries.slice(Math.max(0, index + 2 - MAX_HISTORY), index + 1);
      next.push(entry(target, entries[index].viewport));
      return { entries: next, index: next.length - 1 };
    });
  }, []);
  const step = (delta: number) => {
    setOutline(false);
    setState((s) => (s.entries[s.index + delta] ? { ...s, index: s.index + delta } : s));
  };
  const update = useCallback((changes: Partial<typeof current>) => {
    setState(({ entries, index }) => ({
      entries: entries.map((item, i) => (i === index ? { ...item, ...changes } : item)),
      index,
    }));
  }, []);
  return {
    current,
    revision,
    refresh: () => setRevision((r) => r + 1),
    reset,
    navigate,
    update,
    outline,
    setOutline,
    hasHeadings,
    headingsChanged,
    canBack: state.index > 0,
    canForward: state.index + 1 < state.entries.length,
    back: () => step(-1),
    forward: () => step(1),
  };
}

export type DocumentNavigation = ReturnType<typeof useDocumentNavigation>;
