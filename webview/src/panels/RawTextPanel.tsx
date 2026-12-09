import { useEffect, useRef, useState } from "react";
import type { RawViewRequest } from "../ui/planSource";
import { copySelectionAsMarkdown, copyText } from "../ui/clipboard";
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
  inset,
  initialWidth,
  onClose,
}: {
  view: RawViewRequest;
  inset: number;
  initialWidth: number | null;
  onClose: () => void;
}) {
  const [width, setWidth] = useState<number | null>(initialWidth);
  const [maximized, setMaximized] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const restoreOnUnmount = useRef(false);
  const viewRef = useRef(view);

  useEffect(() => {
    viewRef.current = view;
    setCopied(false);
    const scroll = scrollRef.current;
    if (scroll) {
      scroll.scrollLeft = 0;
      scroll.scrollTop = 0;
      scroll.closest<HTMLElement>(".side-panel")?.focus({ preventScroll: true });
    }
    return () => clearTimeout(copyTimer.current);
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
      inset={inset}
      width={width}
      onMaximize={() => setMaximized((v) => !v)}
      onClose={() => {
        restoreOnUnmount.current = true;
        onClose();
      }}
      onWidth={setWidth}
      actions={
        <button
          type="button"
          className="panel-btn"
          onClick={() => {
            void copyText(block.raw).then((ok) => {
              if (!ok || !scrollRef.current || viewRef.current !== view) return;
              setCopied(true);
              clearTimeout(copyTimer.current);
              copyTimer.current = setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      }
    >
      <div className="code-view raw-text-view" ref={scrollRef}>
        <pre className="raw-text-pre" onCopy={copySelectionAsMarkdown}>
          <code className={block.language ? `language-${block.language}` : undefined}>
            <PlainText text={block.raw} wrap />
          </code>
        </pre>
      </div>
    </SidePanel>
  );
}
