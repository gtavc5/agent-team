import { useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { motionMs } from "../ui/useExitMotion";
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
  simple: boolean;
  visible: boolean;
  pinAfterLayout: boolean;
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
export function useChatFold(open: boolean, toolRow?: BodyRef, simple = false) {
  const ownHeader = useRef<HTMLDivElement>(null);
  const header = toolRow ?? ownHeader;
  const toggle = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [exiting, setExiting] = useState(false);
  const gesture = useRef<Gesture | null>(null);

  function prepare(edge: Edge, pin: "always" | "overflow" = "always") {
    const head = header.current!;
    const host = head.closest<HTMLElement>(".messages");
    const bounds = rect(head);
    const viewport = host && rect(host);
    const visible = !viewport || (bounds.bottom > viewport.top && bounds.top < viewport.bottom);
    // A sliver of the row can remain onscreen while its control is clipped.
    // Hold the top only when the reader can still see the focused control.
    if (
      toolRow &&
      edge === "bottom" &&
      toggle.current &&
      visible &&
      (!host || rect(toggle.current).top >= rect(host).top + host.clientTop)
    ) {
      toggle.current.focus({ preventScroll: true });
      edge = "top";
    }
    const animate =
      typeof head.animate === "function" &&
      (edge === "bottom" || visible) &&
      motionMs(getComputedStyle(head), simple ? "--motion-fast" : "--motion-panel") > 0;
    const clip = body.current;
    const content = inner.current;
    const height = clip ? rect(clip).height : 0;
    // Async details must pin before their first page arrives. Only a known
    // body can keep following the tail if it fits after expansion.
    const topHost = visible && edge === "top" ? host : null;
    const pinNow = topHost && (pin === "always" || topHost.scrollHeight > topHost.clientHeight);
    gesture.current = {
      edge,
      host,
      animate,
      simple,
      visible,
      anchor: edge === "bottom" ? rect(head.parentElement!).bottom : bounds.top,
      headerHeight: bounds.height,
      height,
      pinAfterLayout: !!topHost && !open && !pinNow,
      release: pinNow ? beginTopFold(topHost, open ? height : 0) : undefined,
      offset: !simple && clip && content ? rect(content).top - rect(clip).top : 0,
    };
    // A length-only summary has nothing to animate yet. Closing it must
    // not mount a late result under an already-collapsed toggle.
    setExiting(open && animate && !simple && !!clip);
  }

  useLayoutEffect(() => {
    const action = gesture.current;
    gesture.current = null;
    const head = header.current;
    if (!action || !head) return;
    const { edge, host, anchor, animate, release } = action;
    const group = head.parentElement!;
    const bottom = edge === "bottom";
    if (action.pinAfterLayout && host && host.scrollHeight > host.clientHeight)
      beginTopFold(host, 0);
    const pin = (settled = false) => {
      // Tool content opens below its row. A delayed reply must never scroll
      // back to the position where the reader requested it.
      if (!host || (toolRow && open)) return;
      const delta = (bottom ? rect(group).bottom : rect(head).top) - anchor;
      if (Math.abs(delta) >= 0.5) host.scrollTop += delta;
      // A tall input can still separate the output footer from its trigger.
      if (settled && toolRow && bottom && toggle.current) {
        const clipped = rect(toggle.current).top - rect(host).top - host.clientTop;
        if (clipped < 0) host.scrollTop += clipped;
      }
    };
    // Transfer keyboard ownership on activation, not after an asynchronous
    // finish that could steal it back from the composer or another control.
    if (bottom) toggle.current?.focus({ preventScroll: true });
    const clip = body.current;
    const content = inner.current;
    if (action.simple) {
      if (bottom || action.visible) pin(true);
      if (!open || !animate || !clip || !content) {
        release?.();
        if (!open) setExiting(false);
        return;
      }
      clip.style.removeProperty("height");
      const styles = getComputedStyle(head);
      clip.dataset.folding = "fade";
      const fade = clip.animate(
        { opacity: [0, 1] },
        {
          duration: motionMs(styles, "--motion-fast"),
          easing: styles.getPropertyValue("--ease-out").trim(),
          fill: "both",
        },
      );
      const unwatch = watchMotion(fade, settle);
      function settle() {
        unwatch();
        fade.cancel();
        delete clip!.dataset.folding;
        release?.();
      }
      return settle;
    }
    if (!animate || !clip || !content) {
      if (bottom || action.visible) pin(true);
      release?.();
      return;
    }
    clip.style.removeProperty("height");
    const gap = parseFloat(getComputedStyle(content).marginTop) || 0;
    // Measure intrinsic height, not the off-screen rows' estimated sizes.
    clip.dataset.folding = "slide";
    const full = rect(content).height + gap;
    const limit = host?.clientHeight || window.innerHeight;
    const cap = Math.min(full, limit);
    const start = Math.min(action.height, cap);
    // Dropping the invisible prefix must keep the *same trailing slice* in
    // front of the reader. A reversed gesture starts at its painted offset.
    const offset = action.offset - gap;
    const from = bottom ? offset - (action.height - start) : action.height ? offset : -cap;
    const to = bottom ? from : open ? 0 : -start;
    clip.style.setProperty("--fold-viewport", `${limit}px`);
    // Fractional tracks follow the intrinsic size if summary details arrive
    // during the reveal. At 1fr the visible viewport is already fully laid out.
    const styles = getComputedStyle(head);
    const timing = {
      duration: motionMs(styles, open ? "--motion-panel" : "--motion-exit"),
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
    const unwatch = watchMotion(size, settle);
    function cancel() {
      unwatch();
      cancelAnimationFrame(frame);
      size.cancel();
      slide.cancel();
      chips?.cancel();
      delete clip!.dataset.folding;
      clip!.style.removeProperty("--fold-viewport");
    }
    function settle() {
      // Keep zero height until React removes the exiting subtree.
      if (!open) clip!.style.height = "0px";
      cancel();
      pin(true);
      release?.();
      setExiting(false);
    }
    return () => {
      cancel();
      release?.();
    };

    function watchMotion(animation: Animation, settle: () => void) {
      const input = new AbortController();
      const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
      preference.addEventListener(
        "change",
        () => {
          if (preference.matches) animation.finish();
        },
        { signal: input.signal },
      );
      const untrack = host && trackFoldMotion(host, settle);
      animation.onfinish = settle;
      // Settle before native input moves the viewport so the finish handler
      // cannot take scrolling back from the reader.
      for (const event of ["wheel", "touchstart", "pointerdown", "keydown"])
        host?.addEventListener(event, settle, {
          capture: true,
          passive: true,
          signal: input.signal,
        });
      return () => {
        untrack?.();
        input.abort();
        animation.onfinish = null;
      };
    }
  }, [open, header, toolRow]);

  return { header, toggle, body, inner, mounted: open || exiting, prepare };
}
