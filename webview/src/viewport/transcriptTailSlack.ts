const readers = new WeakMap<HTMLElement, ReturnType<typeof attachTranscriptTailSlack>>();
const noop = () => {};

// External reading actions (Jump, quote, search) do not bubble through the
// disclosure. Let the reader finish its motion before choosing a new offset.
export function trackFoldMotion(host: HTMLElement, settle: () => void): () => void {
  const motions = readers.get(host)?.motions;
  motions?.add(settle);
  return () => motions?.delete(settle);
}

export function hasTranscriptTailSlack(host: HTMLElement): boolean {
  return readers.get(host)?.active ?? false;
}

// Keep the clicked header, rather than the streaming tail, as the reader's
// target. A collapse can also need extra scroll range before its first frame.
export function beginTopFold(host: HTMLElement, collapseBy: number): () => void {
  return readers.get(host)?.begin(collapseBy) ?? noop;
}

// Local downward skip near the bottom must keep the reader off the tail instead
// of clamping onto the last pixel and silently re-engaging follow.
export function reserveTranscriptTailSlack(host: HTMLElement, targetTop: number): boolean {
  return readers.get(host)?.reserve(targetTop) ?? false;
}

export function attachTranscriptTailSlack(
  host: HTMLElement,
  content: HTMLElement,
  onPin: () => void,
) {
  // App's last child marks the end of real transcript content.
  const tail = content.lastElementChild!;
  let hold: { top: number; pending: boolean } | null = null;

  function setFloor(top: number) {
    // A height floor, not a fixed-height spacer: real content consumes the
    // blank space during the same layout, even mid-animation or on resize.
    content.style.minBlockSize = `calc(100% + ${top}px)`;
  }

  function clear() {
    if (!hold) return;
    hold = null;
    content.style.removeProperty("min-block-size");
  }

  function reconcile() {
    if (!hold || hold.pending) return;
    if (tail.getBoundingClientRect().top >= content.getBoundingClientRect().bottom) clear();
  }

  function trim(top: number) {
    if (!hold || top >= hold.top) return;
    if (top <= 0) {
      clear();
      return;
    }
    hold.top = top;
    setFloor(top);
    reconcile();
  }

  const motions = new Set<() => void>();
  const reader = {
    motions,
    finishMotions() {
      for (const settle of motions) settle();
    },
    get active() {
      return hold !== null;
    },
    get pending() {
      return hold?.pending ?? false;
    },
    begin(collapseBy: number) {
      const top = host.scrollTop;
      onPin();
      if (top <= 0 || collapseBy <= 0) return noop;
      if (!hold && top + collapseBy <= host.scrollHeight - host.clientHeight) return noop;
      const reservation = { top, pending: true };
      hold = reservation;
      setFloor(top);
      return () => {
        if (hold !== reservation || !hold.pending) return;
        hold.pending = false;
        trim(host.scrollTop);
        reconcile();
        onPin();
      };
    },
    reserve(top: number) {
      if (top <= 0 || hold?.pending) return false;
      hold = { top, pending: false };
      setFloor(top);
      onPin();
      return true;
    },
    clear,
    trim,
    reconcile,
    dispose() {
      clear();
      readers.delete(host);
    },
  };
  readers.set(host, reader);
  return reader;
}

export function watchForwardTranscriptScroll(
  host: HTMLElement,
  shouldHandle: () => boolean,
  onForward: () => void,
) {
  function forward(event: Event) {
    if (event.defaultPrevented || !shouldHandle()) return;
    // A gesture still owned by a nested scroller isn't transcript input.
    for (let el = event.target as Element | null; el && el !== host; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (
        /^(auto|scroll)$/.test(style.overflowY) &&
        el.scrollHeight > el.clientHeight &&
        (el.scrollTop + el.clientHeight < el.scrollHeight || style.overscrollBehaviorY !== "auto")
      )
        return;
    }
    onForward();
  }

  const input = new AbortController();
  const options = { signal: input.signal, passive: true };
  host.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey && event.deltaY > Math.abs(event.deltaX)) forward(event);
    },
    options,
  );

  let touchY: number | undefined;
  host.addEventListener(
    "touchstart",
    (event) => {
      touchY = event.touches.length === 1 ? event.touches[0].clientY : undefined;
    },
    options,
  );
  host.addEventListener(
    "touchmove",
    (event) => {
      if (event.touches.length !== 1 || touchY === undefined) return;
      const y = event.touches[0].clientY;
      if (touchY - y > 2) forward(event);
      if (Math.abs(touchY - y) > 2) touchY = y;
    },
    options,
  );

  // Run after descendant handlers have had a chance to consume the key.
  window.addEventListener(
    "keydown",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element) || !host.contains(target) || event.altKey || event.metaKey)
        return;
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (
        event.key === "ArrowDown" ||
        event.key === "PageDown" ||
        event.key === "End" ||
        (event.key === " " && !event.shiftKey && !target.closest("button, summary, [role=button]"))
      )
        forward(event);
    },
    options,
  );
  return () => input.abort();
}
