import { useEffect, useRef, useState } from "react";
import type { ReaderContext } from "../domain/documentTypes";
import { Icon } from "../ui/Icon";
import {
  createHtmlPreview,
  revokeHtmlPreview,
  type HtmlPreviewGrantResponse,
} from "./htmlPreviewClient";
import { sandboxAttrFor, type HtmlPreviewMode, type HtmlViewportPreset } from "./htmlPreviewPolicy";

const HTML_VIEWPORT_WIDTHS: Record<HtmlViewportPreset, number | null> = {
  responsive: null,
  mobile: 375,
  tablet: 768,
  desktop: 1280,
};

const HTML_VIEWPORT_LABELS: Record<HtmlViewportPreset, string> = {
  responsive: "Responsive",
  mobile: "Mobile · 375px",
  tablet: "Tablet · 768px",
  desktop: "Desktop · 1280px",
};

export function HtmlPreview({
  context,
  path,
  viewport,
  onViewport,
}: {
  context: ReaderContext;
  path: string;
  viewport: HtmlViewportPreset;
  onViewport: (preset: HtmlViewportPreset) => void;
}) {
  const [request, setRequest] = useState<{ mode: HtmlPreviewMode; snapshotId?: string }>({
    mode: "static",
  });
  const [grant, setGrant] = useState<HtmlPreviewGrantResponse>();
  const [error, setError] = useState<string>();
  const active = useRef<string | undefined>(undefined);
  useEffect(
    () => () => {
      if (active.current) revokeHtmlPreview(active.current);
    },
    [],
  );
  const stage = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const kind = context.kind;
  const id = context.kind === "workspace" ? context.wsId : context.projectId;
  useEffect(() => {
    const el = stage.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setAvailable(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const controller = new AbortController();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const scope: ReaderContext =
      kind === "workspace" ? { kind, wsId: id } : { kind, projectId: id };
    void createHtmlPreview(scope, path, request.mode, controller.signal, request.snapshotId)
      .then((created) => {
        if (controller.signal.aborted) {
          revokeHtmlPreview(created.id);
          return;
        }
        active.current = created.id;
        setGrant(created);
        timer = setTimeout(
          () => {
            setGrant(undefined);
            setError("Preview expired.");
          },
          Math.max(0, created.expiresAt - Date.now()),
        );
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [kind, id, path, request]);
  const width = HTML_VIEWPORT_WIDTHS[viewport];
  const scale = width && available > 24 ? Math.min(1, (available - 24) / width) : 1;
  const running = grant?.mode === "interactive";
  return (
    <div className="html-preview">
      <div className="html-preview-banner">
        <select
          className="fp-viewport"
          aria-label="Viewport width"
          value={viewport}
          onChange={(e) => onViewport(e.target.value as HtmlViewportPreset)}
        >
          {Object.entries(HTML_VIEWPORT_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`fp-btn fp-js-btn${running ? " is-on" : ""}`}
          aria-pressed={running}
          disabled={!grant}
          title={
            running
              ? "Disable JavaScript"
              : "Run trusted scripts in a sandbox with access to preview assets"
          }
          onClick={() => {
            setGrant(undefined);
            setError(undefined);
            setRequest({ mode: running ? "static" : "interactive", snapshotId: grant!.id });
          }}
        >
          {running ? "JS On" : "Run JS"}
        </button>
        {grant && (
          <a
            className="fp-btn icon-btn"
            href={grant.url}
            target="_blank"
            rel="noopener noreferrer"
            title="Open preview in a new tab"
            aria-label="Open preview in a new tab"
          >
            <Icon name="external" />
          </a>
        )}
        {grant?.hasExternalRefs && <span>External resources blocked</span>}
        {grant?.truncated && <span>Some folder assets omitted</span>}
      </div>
      <div className="html-preview-stage" ref={stage}>
        {error ? (
          <div className="file-note file-error">
            {error}{" "}
            <button
              type="button"
              className="fp-btn"
              onClick={() => {
                setError(undefined);
                if (active.current) revokeHtmlPreview(active.current);
                setRequest({ mode: "static" });
              }}
            >
              Reload
            </button>
          </div>
        ) : !grant ? (
          <div className="file-note">Loading preview…</div>
        ) : (
          <div
            className={`html-preview-frame-shell${width ? " is-sized" : ""}`}
            style={width ? { width: width * scale } : undefined}
          >
            <iframe
              key={grant.url}
              title={path.split(/[\\/]/).pop()}
              sandbox={sandboxAttrFor(grant.mode)}
              referrerPolicy="no-referrer"
              src={grant.url}
              className="html-preview-frame"
              style={
                width
                  ? {
                      width,
                      height: `${100 / scale}%`,
                      transform: `scale(${scale})`,
                      transformOrigin: "top left",
                    }
                  : undefined
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}
