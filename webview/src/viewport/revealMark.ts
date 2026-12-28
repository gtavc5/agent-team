// Coordinates are relative to the current viewport. A mark may be painted only
// after the transcript window has committed the destination row.
export interface ScrollMark {
  locate: () => { x?: number; y: number; avoid?: DOMRect } | null;
  arrive: () => void;
  signal: AbortSignal;
}

export function revealMark(
  host: Element,
  { locate, arrive, signal }: ScrollMark,
  behavior: ScrollBehavior = "smooth",
) {
  if (signal.aborted) return;
  let frame = requestAnimationFrame(land);
  let observer: MutationObserver | undefined;
  let timeout = window.setTimeout(cleanup, 5000);
  let moving = false;
  function cleanup() {
    cancelAnimationFrame(frame);
    observer?.disconnect();
    clearTimeout(timeout);
    host.removeEventListener("scrollend", finish);
    signal.removeEventListener("abort", cancel);
  }
  function cancel() {
    cleanup();
    if (moving) host.scrollTo({ top: host.scrollTop, left: host.scrollLeft, behavior: "instant" });
  }
  function finish() {
    cleanup();
    arrive();
  }
  function land() {
    const target = locate();
    if (!target) {
      observer ??= new MutationObserver(() => {
        observer?.disconnect();
        frame = requestAnimationFrame(land);
      });
      observer.observe(host, { childList: true, subtree: true });
      return;
    }
    const rect = host.getBoundingClientRect();
    let top = rect.top + host.clientTop;
    let bottom = top + host.clientHeight;
    const avoid = target.avoid;
    if (avoid && avoid.bottom > top && avoid.top < bottom) {
      if (avoid.top - top >= bottom - avoid.bottom) bottom = avoid.top;
      else top = avoid.bottom;
    }
    const dy = target.y - (top + bottom) / 2;
    const dx = target.x == null ? 0 : target.x - rect.left - host.clientLeft - host.clientWidth / 2;
    moving =
      behavior === "smooth" &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      (Math.abs(dy) >= 1 || Math.abs(dx) >= 1);
    host.scrollBy({ top: dy, left: dx, behavior: moving ? "smooth" : "instant" });
    if (!moving) return finish();
    host.addEventListener("scrollend", finish);
    clearTimeout(timeout);
    // Clamped requests need not produce a scrollend event.
    timeout = window.setTimeout(finish, 750);
  }
  signal.addEventListener("abort", cancel, { once: true });
}
