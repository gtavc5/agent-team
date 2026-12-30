import type { DiagramLanguage, DiagramTheme } from "./diagramTypes";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ImageLightbox } from "./ImageLightbox";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";
import { useT } from "../ui/i18n/chat";
import { DiagramCache, DiagramCacheContext, type DiagramAnswer } from "./diagramCache";
import { useTranscriptChoice, useTranscriptChoiceOwner } from "./transcriptChoices";
import "./DiagramPreview.css";

function currentTheme(): DiagramTheme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function useDiagramPreview(
  language: DiagramLanguage,
  source: string,
  slot: string,
  offset?: number,
) {
  const owner = useTranscriptChoiceOwner();
  const instance = useId();
  const shared = useContext(DiagramCacheContext);
  const [local] = useState(() => new DiagramCache());
  const cache = shared ?? local;
  const choice = JSON.stringify([slot, offset ?? instance, language]);
  const [remembered, remember] = useTranscriptChoice<boolean>(`diagram:${choice}`, false);
  const [requested, setRequested] = useState<string | null>(() => (remembered ? source : null));
  const [theme, setTheme] = useState(currentTheme);
  const [answer, setAnswer] = useState<{ key: string; value: DiagramAnswer }>();
  const prior = useRef<{ source: string; theme: DiagramTheme; svg: string } | null>(null);
  const block = useRef<HTMLDivElement>(null);
  const requestKey = useRef<string | null>(null);
  const open = requested === source;
  const key = useMemo(
    () => (open ? JSON.stringify([owner ?? instance, choice, theme, source]) : ""),
    [choice, instance, open, owner, source, theme],
  );
  const hit = open ? cache.peek(key) : undefined;
  const current = open && answer?.key === key ? answer.value : undefined;
  const error = current && "error" in current ? current.error : undefined;
  // Keep the prior graphic while replacing its theme, but never show the
  // previous source. Use the same render-time result for SVG and <pre hidden>.
  const svg = hit ?? (current && "svg" in current ? current.svg : undefined);
  const display =
    open && !error
      ? svg
        ? { source, theme, svg }
        : prior.current?.source === source
          ? prior.current
          : null
      : null;
  const box = open && !display && !error ? cache.box(key) : undefined;

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(currentTheme()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => () => local.clear(), [local]);
  useLayoutEffect(() => {
    prior.current = display;
    if (open && (hit || box)) cache.touch(key);
  });
  useLayoutEffect(() => {
    if (requestKey.current && (!open || requestKey.current !== key))
      cache.abandon(requestKey.current);
    requestKey.current = open ? key : null;
    if (!open || hit || current) return;
    const render = () =>
      cache.request(key, { source, language, theme }, (value) => setAnswer({ key, value }));
    if (language !== "mermaid" || !block.current || typeof IntersectionObserver === "undefined")
      return render();
    // Remembered previews can remount far outside the reader's viewport.
    let unsubscribe: (() => void) | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        unsubscribe = render();
      }
    });
    observer.observe(block.current);
    return () => {
      observer.disconnect();
      unsubscribe?.();
    };
  }, [cache, current, hit, key, language, open, source, theme]);
  useLayoutEffect(() => {
    if (requested !== null && !open) {
      remember(false);
      setRequested(null);
      setAnswer(undefined);
    }
  }, [open, remember, requested]);

  const toggle = () => {
    remember(!open);
    if (open) {
      cache.abandon(key);
      setAnswer(undefined);
    }
    setRequested(open ? null : source);
  };
  return { block, open, toggle, display, box, error, language };
}

export function DiagramPreview({
  open,
  toggle,
  display,
  box,
  error,
  language,
  copy,
  revealSource,
}: ReturnType<typeof useDiagramPreview> & { copy: ReactNode; revealSource: boolean }) {
  const tr = useT();
  const [expanded, setExpanded] = useState<{ url: string; width?: string }>();
  // An image document has its own ID namespace, including all marker/defs
  // references. The sanitizer already derives intrinsic dimensions from viewBox.
  useEffect(
    () => () => {
      if (expanded) URL.revokeObjectURL(expanded.url);
    },
    [expanded],
  );
  const markup = useMemo(() => ({ __html: display?.svg ?? "" }), [display?.svg]);
  const label = open ? tr("showCode") : tr("previewDiagram");
  const loading = !revealSource && open && !display && !error;
  return (
    <>
      <div className="code-block-actions">
        {copy}
        {!revealSource && (
          <button
            type="button"
            className="copy-btn diagram-toggle"
            aria-label={label}
            aria-pressed={open}
            aria-busy={loading || undefined}
            title={label}
            {...telemetryTarget(open ? undefined : "chat.diagram_preview")}
            onClick={toggle}
          >
            {loading ? (
              <Icon name="refresh" className="action-spinning" />
            ) : (
              <Icon name={open ? "code" : "diagram"} />
            )}
          </button>
        )}
      </div>
      {/* Keep the live region mounted so assistive technology can announce its update. */}
      <span className="diagram-preview-status" role="status">
        {loading ? tr("renderingDiagram") : null}
      </span>
      {!revealSource && box && (
        <div
          className="diagram-preview diagram-reservation"
          style={
            {
              "--diagram-width": `${box.width}px`,
              "--diagram-height": `${box.height}px`,
            } as CSSProperties
          }
        />
      )}
      {!revealSource && display && (
        <button
          type="button"
          className={`diagram-preview diagram-preview--${language}`}
          data-theme={display.theme}
          aria-label={tr("enlargeDiagram")}
          onClick={(event) => {
            const view = event.currentTarget.querySelector("svg")?.viewBox.baseVal;
            const url = URL.createObjectURL(new Blob([display.svg], { type: "image/svg+xml" }));
            // Fit both stage axes and cap enlargement of small vector drawings.
            const width =
              view && view.width > 0 && view.height > 0
                ? `min(100%, ${view.width * 2.5}px, ${(100 * view.width) / view.height}cqh)`
                : undefined;
            setExpanded({ url, width });
          }}
          dangerouslySetInnerHTML={markup}
        />
      )}
      {expanded && (
        <ImageLightbox
          src={expanded.url}
          diagramWidth={expanded.width}
          alt={tr("diagramPreview")}
          suggestedName={`${language}.svg`}
          onClose={() => setExpanded(undefined)}
        />
      )}
    </>
  );
}
