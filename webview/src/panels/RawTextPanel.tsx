import { useEffect, useRef, useState } from "react";
import { fenceKind, type ReaderMode } from "../domain/documentTypes";
import { HtmlStage } from "../media/HtmlStage";
import type { HtmlViewportPreset } from "../media/htmlPreviewPolicy";
import { SegmentedControl } from "../ui/SegmentedControl";
import type { RawViewRequest } from "../ui/planSource";
import { CopyButton } from "../ui/CopyButton";
import { copySelectionAsMarkdown } from "../ui/clipboard";
import { formatSize } from "../ui/format";
import { PlainText } from "../ui/PlainText";
import { SidePanel } from "./SidePanel";

function restoreRawFocus({ opener, messageId }: RawViewRequest) {
  const usable = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement && el.isConnected && !el.closest("[inert]");
  if (usable(opener)) return opener.focus({ preventScroll: true });
  const msg = document.getElementById(`msg-${messageId}`);
  if (usable(msg)) return msg.focus({ preventScroll: true });
  const scroller = document.querySelector<HTMLElement>(".messages");
  if (!scroller || scroller.closest("[inert]")) return;
  const host = scroller.getBoundingClientRect();
  let fallback: HTMLElement | null = null;
  for (const row of scroller.querySelectorAll<HTMLElement>("[data-transcript-row]")) {
    const target = row.querySelector<HTMLElement>('[id^="msg-"][tabindex="-1"]');
    if (!usable(target)) continue;
    fallback ??= target;
    const rect = row.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > host.top && rect.top < host.bottom) {
      target.focus({ preventScroll: true });
      return;
    }
  }
  fallback?.focus({ preventScroll: true });
}

export function RawTextPanel({
  view,
  initialWidth,
  onClose,
}: {
  view: RawViewRequest;
  initialWidth: number | null;
  onClose: () => void;
}) {
  const [width, setWidth] = useState<number | null>(initialWidth);
  const [maximized, setMaximized] = useState(false);
  // Reset script permission for every new request, including other fences in the same message.
  const [selection, setSelection] = useState({ view, generation: 0 });
  const [mode, setMode] = useState<ReaderMode>("preview");
  const [viewport, setViewport] = useState<HtmlViewportPreset>("responsive");
  const html = fenceKind(view.block.language) === "html";
  if (selection.view !== view) {
    setSelection({ view, generation: selection.generation + 1 });
    setMode("preview");
  }
  const scrollRef = useRef<HTMLDivElement>(null);
  const restoreOnUnmount = useRef(false);
  const viewRef = useRef(view);

  useEffect(() => {
    viewRef.current = view;
    const scroll = scrollRef.current;
    if (scroll) {
      scroll.scrollLeft = 0;
      scroll.scrollTop = 0;
      scroll.closest<HTMLElement>(".side-panel")?.focus({ preventScroll: true });
    }
  }, [view]);

  useEffect(
    () => () => {
      if (restoreOnUnmount.current) restoreRawFocus(viewRef.current);
    },
    [],
  );

  const { block, sender, time } = view;
  const subtitle = [
    sender,
    time,
    `${block.lines.toLocaleString()} ${block.lines === 1 ? "line" : "lines"}`,
    formatSize(block.bytes),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <SidePanel
      title="Message text"
      subtitle={subtitle}
      kind="wide"
      flush
      maximized={maximized}
      width={width}
      onMaximize={() => setMaximized((v) => !v)}
      onClose={() => {
        restoreOnUnmount.current = true;
        onClose();
      }}
      onWidth={setWidth}
      actions={
        <>
          {html && (
            <SegmentedControl<ReaderMode>
              label="HTML view mode"
              value={mode}
              options={[
                { value: "preview", label: "Preview" },
                { value: "source", label: "Source" },
              ]}
              onChange={setMode}
            />
          )}
          <CopyButton className="side-panel-btn" source={view} text={() => block.raw} />
        </>
      }
    >
      {html && mode === "preview" ? (
        <HtmlStage
          key={selection.generation}
          ref={scrollRef}
          frame={{
            kind: "srcdoc",
            source: block.raw,
            title: "HTML snippet preview",
            unclosed: block.unclosed,
          }}
          viewport={viewport}
          onViewport={setViewport}
        />
      ) : (
        <div className="code-view raw-text-view" ref={scrollRef}>
          <pre className="raw-text-pre" onCopy={copySelectionAsMarkdown}>
            <code className={block.language ? `language-${block.language}` : undefined}>
              <PlainText text={block.raw} wrap />
            </code>
          </pre>
        </div>
      )}
    </SidePanel>
  );
}
