import { useLayoutEffect, useRef, useState } from "react";
import "./stepFold.css";

type Edge = "top" | "bottom";
const rect = (el: Element) => el.getBoundingClientRect();
const timing = { duration: 280, easing: "ease", fill: "both" } as const;

type Gesture = {
  edge: Edge;
  host: HTMLElement | null;
  anchor: number;
  headerHeight: number;
  height: number;
  offset: number;
  animate: boolean;
  visible: boolean;
};

// Only reader gestures animate. Restored choices, streaming steps and virtual
// window remounts always start at their intrinsic, settled height.
export function useStepFold(open: boolean) {
  const header = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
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
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const clip = body.current;
    const list = clip?.querySelector(".events-list");
    gesture.current = {
      edge,
      host,
      animate,
      visible,
      anchor: edge === "bottom" ? rect(head.parentElement!).bottom : bounds.top,
      headerHeight: bounds.height,
      height: clip ? rect(clip).height : 0,
      offset: clip && list ? rect(list).top - rect(clip).top : 0,
    };
    setExiting(open && animate);
  }

  useLayoutEffect(() => {
    const action = gesture.current;
    gesture.current = null;
    const head = header.current;
    if (!action || !head) return;
    const { edge, host, anchor, animate } = action;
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
    if (!animate || !clip) {
      if (bottom || action.visible) pin();
      return;
    }
    clip.style.removeProperty("height");
    const list = clip.querySelector<HTMLElement>(".events-list")!;
    const gap = parseFloat(getComputedStyle(list).marginTop) || 0;
    const full = rect(list).height + gap;
    const limit = host?.clientHeight || window.innerHeight;
    const cap = Math.min(full, limit);
    const start = Math.min(action.height, cap);
    // Dropping the invisible prefix must keep the *same trailing slice* in
    // front of the reader. A reversed gesture starts at its painted offset.
    const offset = action.offset - gap;
    const from = bottom ? offset - (action.height - start) : action.height ? offset : -cap;
    const to = bottom ? from : open ? 0 : -start;
    group.dataset.folding = "";
    clip.style.setProperty("--step-viewport", `${limit}px`);
    // Fractional tracks follow the intrinsic size if summary details arrive
    // during the reveal. At 1fr the visible viewport is already fully laid out.
    const size = clip.animate(
      { gridTemplateRows: [`${cap ? start / cap : 0}fr`, open ? "1fr" : "0fr"] },
      timing,
    );
    const slide = list.animate(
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
    let anchored = true;
    const release = () => {
      anchored = false;
      cancelAnimationFrame(frame);
    };
    if (bottom && host) {
      for (const event of ["wheel", "pointerdown", "keydown"])
        host.addEventListener(event, release, { passive: true, signal: input.signal });
    }
    function cancel() {
      input.abort();
      cancelAnimationFrame(frame);
      size.onfinish = null;
      size.cancel();
      slide.cancel();
      chips?.cancel();
      delete group.dataset.folding;
      clip!.style.removeProperty("--step-viewport");
    }
    size.onfinish = () => {
      // Keep zero height until React removes the exiting subtree.
      if (!open) clip.style.height = "0px";
      cancel();
      if (bottom && anchored) pin();
      setExiting(false);
    };
    return cancel;
  }, [open]);

  return { header, toggle, body, mounted: open || exiting, prepare };
}
