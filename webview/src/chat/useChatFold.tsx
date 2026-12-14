import { useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { beginTopFold, trackFoldMotion } from "../viewport/transcriptTailSlack";
import "./chatFold.css";

type Edge = "top" | "bottom";
const rect = (el: Element) => el.getBoundingClientRect();

type Gesture = {
  edge: Edge;
  host: HTMLElement | null;
  anchor: number;
  headerHeight: number;
  height: number;
  offset: number;
  animate: boolean;
  visible: boolean;
  release?: () => void;
};

type BodyRef = RefObject<HTMLDivElement | null>;

export function ChatFoldBody({
  body,
  inner,
  open,
  className,
  children,
}: {
  body: BodyRef;
  inner: BodyRef;
  open: boolean;
  className: string;
  children: ReactNode;
}) {
  return (
    <div className="chat-fold-body" ref={body} inert={!open}>
      <div className="chat-fold-slice">
        <div ref={inner} className={className}>
          {children}
        </div>
      </div>
    </div>
  );
}

// A gesture, not a change in intrinsic height, starts the motion. Restored
// choices, trace pages and virtual window remounts use their settled layout.
export function useChatFold(open: boolean) {
  const header = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [exiting, setExiting] = useState(false);
  const gesture = useRef<Gesture | null>(null);

  function prepare(edge: Edge) {
    const head = header.current!;
    const host = head.closest<HTMLElement>(".messages");
    const bounds = rect(head);
    const viewport = host && rect(host);
    const visible = !viewport || (bounds.bottom > viewport.top && bounds.top < viewport.bottom);
    const animate =
      typeof head.animate === "function" &&
      (edge === "bottom" || visible) &&
      parseFloat(getComputedStyle(head).getPropertyValue("--motion-panel")) > 0;
    const clip = body.current;
    const content = inner.current;
    const height = clip ? rect(clip).height : 0;
    gesture.current = {
      edge,
      host,
      animate,
      visible,
      anchor: edge === "bottom" ? rect(head.parentElement!).bottom : bounds.top,
      headerHeight: bounds.height,
      height,
      release:
        visible && host && edge === "top" ? beginTopFold(host, open ? height : 0) : undefined,
      offset: clip && content ? rect(content).top - rect(clip).top : 0,
    };
    setExiting(open && animate);
  }

  useLayoutEffect(() => {
    const action = gesture.current;
    gesture.current = null;
    const head = header.current;
    if (!action || !head) return;
    const { edge, host, anchor, animate, release } = action;
    const group = head.parentElement!;
    const bottom = edge === "bottom";
    const pin = () => {
      if (!host) return;
      const delta = (bottom ? rect(group).bottom : rect(head).top) - anchor;
      if (Math.abs(delta) >= 0.5) host.scrollTop += delta;
    };
    // Transfer keyboard ownership on activation, not after an asynchronous
    // finish that could steal it back from the composer or another control.
    if (bottom) toggle.current?.focus({ preventScroll: true });
    const clip = body.current;
    const content = inner.current;
    if (!animate || !clip || !content) {
      if (bottom || action.visible) pin();
      release?.();
      return;
    }
    clip.style.removeProperty("height");
    const gap = parseFloat(getComputedStyle(content).marginTop) || 0;
    const full = rect(content).height + gap;
    const limit = host?.clientHeight || window.innerHeight;
    const cap = Math.min(full, limit);
    const start = Math.min(action.height, cap);
    // Dropping the invisible prefix must keep the *same trailing slice* in
    // front of the reader. A reversed gesture starts at its painted offset.
    const offset = action.offset - gap;
    const from = bottom ? offset - (action.height - start) : action.height ? offset : -cap;
    const to = bottom ? from : open ? 0 : -start;
    group.dataset.folding = "";
    clip.style.setProperty("--fold-viewport", `${limit}px`);
    // Fractional tracks follow the intrinsic size if summary details arrive
    // during the reveal. At 1fr the visible viewport is already fully laid out.
    const styles = getComputedStyle(head);
    const timing = {
      duration: parseFloat(styles.getPropertyValue(open ? "--motion-panel" : "--motion-exit")),
      easing: styles.getPropertyValue(open ? "--ease-out" : "--ease-exit").trim(),
      fill: "both",
    } as const;
    const size = clip.animate(
      { gridTemplateRows: [`${cap ? start / cap : 0}fr`, open ? "1fr" : "0fr"] },
      timing,
    );
    const slide = content.animate(
      [from, to].map((y) => ({ transform: `translateY(${y}px)` })),
      timing,
    );
    const height = rect(head).height;
    const chips =
      height !== action.headerHeight
        ? head.animate({ height: [`${action.headerHeight}px`, `${height}px`] }, timing)
        : null;
    pin();
    // Pin before ResizeObserver delivery. In particular the virtualizer must
    // see the corrected reading offset before it measures a moving boundary.
    let frame = 0;
    const pinFrame = () => {
      pin();
      frame = requestAnimationFrame(pinFrame);
    };
    if (bottom) frame = requestAnimationFrame(pinFrame);
    const input = new AbortController();
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    preference.addEventListener(
      "change",
      () => {
        if (preference.matches) size.finish();
      },
      { signal: input.signal },
    );
    const untrack = host && trackFoldMotion(host, settle);
    function cancel() {
      untrack?.();
      input.abort();
      cancelAnimationFrame(frame);
      size.onfinish = null;
      size.cancel();
      slide.cancel();
      chips?.cancel();
      delete group.dataset.folding;
      clip!.style.removeProperty("--fold-viewport");
    }
    function settle() {
      // Keep zero height until React removes the exiting subtree.
      if (!open) clip!.style.height = "0px";
      cancel();
      pin();
      release?.();
      setExiting(false);
    }
    size.onfinish = settle;
    // Settle before native input moves the viewport. In particular, no later
    // trace response or finish handler may take scrolling back from the reader.
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"])
      host?.addEventListener(event, settle, { capture: true, passive: true, signal: input.signal });
    return () => {
      cancel();
      release?.();
    };
  }, [open]);

  return { header, toggle, body, inner, mounted: open || exiting, prepare };
}
