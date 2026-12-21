import { useCallback, useState } from "react";
import { classifyDocument, type ReaderContext, type ReaderTarget } from "../domain/documentTypes";
import { Icon } from "../ui/Icon";
import { HtmlPreview } from "../media/HtmlPreview";
import { CodeView, languageFor } from "./CodeView";
import { MarkdownDocument } from "./MarkdownDocument";
import type { DocumentNavigation } from "./useDocumentNavigation";

export function ReaderActions({ nav, path }: { nav: DocumentNavigation; path?: string }) {
  const { mode } = nav.current;
  const kind = path && classifyDocument(path);
  return (
    <>
      {nav.canBack && (
        <button className="fp-btn" title="Back" aria-label="Back" onClick={nav.back}>
          <Icon name="previous" />
        </button>
      )}
      {nav.canForward && (
        <button className="fp-btn" title="Forward" aria-label="Forward" onClick={nav.forward}>
          <Icon name="next" />
        </button>
      )}
      {kind === "markdown" && mode === "preview" && nav.hasHeadings && (
        <button
          data-outline-toggle
          className="fp-btn"
          title="Outline"
          aria-label="Outline"
          aria-expanded={nav.outline}
          onClick={() => nav.setOutline(!nav.outline)}
        >
          <Icon name="outline" />
        </button>
      )}
      {kind && kind !== "source" && (
        <button className="fp-btn" title="Refresh" aria-label="Refresh" onClick={nav.refresh}>
          <Icon name="refresh" />
        </button>
      )}
      {kind && kind !== "source" && (
        <button
          className="fp-btn"
          onClick={() => {
            nav.setOutline(false);
            nav.update({ mode: mode === "preview" ? "source" : "preview" });
          }}
        >
          {mode === "preview" ? "Source" : "Preview"}
        </button>
      )}
    </>
  );
}

export function DocumentReader({
  nav,
  context,
  path,
  content,
  resolveImage,
  onNavigate,
}: {
  nav: DocumentNavigation;
  context: ReaderContext;
  path: string;
  content: string;
  resolveImage: (src: string) => string;
  onNavigate: (target: ReaderTarget) => void;
}) {
  const { target, mode, viewport, bookmark } = nav.current;
  const [initialScrollTop] = useState(() => bookmark.top);
  const saveScroll = useCallback(
    (top: number) => {
      bookmark.top = top;
    },
    [bookmark],
  );
  const kind = classifyDocument(path);
  if (mode === "preview" && kind === "markdown")
    return (
      <MarkdownDocument
        path={path}
        content={content}
        fragment={initialScrollTop ? undefined : target.fragment}
        initialScrollTop={initialScrollTop}
        outlineOpen={nav.outline}
        onCloseOutline={() => nav.setOutline(false)}
        onHeadingsChange={nav.headingsChanged}
        onOpenFile={onNavigate}
        onOpenLine={(line, endLine) =>
          nav.navigate({ ...target, fragment: undefined, line, endLine })
        }
        resolveMedia={resolveImage}
        onScrollChange={saveScroll}
      />
    );
  if (mode === "preview" && kind === "html")
    return (
      <HtmlPreview
        context={context}
        path={context.kind === "workspace" ? path : target.path}
        viewport={viewport}
        onViewport={(v) => nav.update({ viewport: v })}
      />
    );
  return <CodeView content={content} lang={languageFor(path)} target={target} />;
}
