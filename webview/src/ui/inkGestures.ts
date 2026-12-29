export type InkShortcut = "1" | "2" | "3" | "b" | "Escape" | "undo";

export function inkShortcut(e: KeyboardEvent): InkShortcut | null {
  if (e.defaultPrevented || e.isComposing) return null;
  if (e.key === "Escape") return "Escape";
  if (e.altKey || isEditable(e.target)) return null;
  const key = e.key.toLowerCase();
  if (e.metaKey || e.ctrlKey) return !e.shiftKey && key === "z" ? "undo" : null;
  return key === "1" || key === "2" || key === "3" || key === "b" ? key : null;
}

export function isEditable(target: EventTarget | null) {
  const el =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return (
    (el instanceof HTMLElement && el.isContentEditable) || !!el?.closest("input, textarea, select")
  );
}

interface InkSurface<T> {
  hit: (target: Element, x: number, y: number) => T | null;
  tap: (hit: T, target: Element, x: number, y: number) => void;
  begin: (hit: T, x: number, y: number) => boolean;
  move: (x: number, y: number) => void;
  finish: () => void;
  cancel: () => void;
}

// A touch belongs to the browser until a sideways slide or a hold claims it.
// Desktop input takes pointer capture only when dragging, leaving taps intact.
export function bindInkGestures<T>(host: HTMLElement, ink: InkSurface<T>, signal: AbortSignal) {
  let gesture: {
    id: number;
    touch: boolean;
    target: Element;
    hit: T;
    x: number;
    y: number;
    phase: "pending" | "held" | "painting";
  } | null = null;
  let hold = 0,
    raf = 0,
    lastTime = 0,
    scrollTop = 0,
    x = 0,
    y = 0;
  const page = host === document.documentElement;
  const stop = () => {
    clearTimeout(hold);
    cancelAnimationFrame(raf);
    const active = gesture;
    gesture = null;
    if (active && !active.touch && host.hasPointerCapture?.(active.id))
      host.releasePointerCapture(active.id);
    return active;
  };
  const cancel = () => {
    const active = stop();
    if (active && active.phase !== "pending") ink.cancel();
  };
  const followEdge = (time: number) => {
    const rect = page ? { top: 0, bottom: innerHeight } : host.getBoundingClientRect();
    const distance = y < rect.top + 28 ? y - rect.top - 28 : Math.max(0, y - rect.bottom + 28);
    const dt = lastTime ? Math.min(0.05, (time - lastTime) / 1000) : 0.016;
    lastTime = time;
    if (distance) {
      host.scrollTop += Math.max(-1, Math.min(1, distance / 28)) * 260 * dt;
      scrollTop = host.scrollTop;
      ink.move(x, y);
    }
    raf = requestAnimationFrame(followEdge);
  };
  function down(point: Touch | PointerEvent) {
    const target =
      point.target instanceof Element
        ? point.target
        : point.target instanceof Node
          ? point.target.parentElement
          : null;
    if (!target || gesture) return;
    const hit = ink.hit(target, point.clientX, point.clientY);
    if (!hit) return;
    const touch = "identifier" in point;
    x = point.clientX;
    y = point.clientY;
    scrollTop = host.scrollTop;
    gesture = {
      id: touch ? point.identifier : point.pointerId,
      touch,
      target,
      hit,
      x,
      y,
      phase: "pending",
    };
    if (touch)
      hold = window.setTimeout(() => {
        if (gesture && ink.begin(hit, gesture.x, gesture.y)) gesture.phase = "held";
      }, 180);
    else if (page) point.preventDefault();
  }
  function move(point: Touch | PointerEvent, event: Event) {
    const g = gesture;
    if (!g) return;
    x = point.clientX;
    y = point.clientY;
    const dx = Math.abs(x - g.x),
      dy = Math.abs(y - g.y);
    if (g.touch && !event.cancelable && Math.abs(host.scrollTop - scrollTop) > 12) return cancel();
    if (g.phase === "pending") {
      if (g.touch) {
        if (dx < 3 || dx < dy * 0.7) {
          if (dy >= 8 && dy > dx * 1.35) cancel();
          return;
        }
      } else if (Math.hypot(dx, dy) < 4) return;
      clearTimeout(hold);
      if (!ink.begin(g.hit, g.x, g.y)) return cancel();
      if (!g.touch) {
        try {
          host.setPointerCapture?.(g.id);
        } catch {
          /* Synthetic pointer sequences have no capture target. */
        }
      }
    }
    if (event.cancelable) event.preventDefault();
    if (g.phase === "held" && Math.hypot(dx, dy) < 4) return;
    if (g.phase !== "painting") {
      g.phase = "painting";
      lastTime = 0;
      raf = requestAnimationFrame(followEdge);
    }
    scrollTop = host.scrollTop;
    ink.move(x, y);
  }
  function up(point: PointerEvent | Touch) {
    const g = stop();
    if (!g) return;
    if (g.phase === "pending") ink.tap(g.hit, g.target, point.clientX, point.clientY);
    else ink.finish();
  }
  const capture = { signal, capture: page };
  host.addEventListener(
    "touchstart",
    (e) => {
      if (page && !e.isTrusted) return;
      if (e.touches.length !== 1) cancel();
      else down(e.touches[0]);
    },
    { ...capture, passive: true },
  );
  host.addEventListener(
    "touchmove",
    (e) => {
      if (!gesture?.touch) return;
      const point = Array.from(e.touches).find((t) => t.identifier === gesture?.id);
      if (point) move(point, e);
    },
    { ...capture, passive: false },
  );
  host.addEventListener(
    "touchend",
    (e) => {
      if (!gesture?.touch) return;
      const point = Array.from(e.changedTouches).find((t) => t.identifier === gesture?.id);
      if (point) up(point);
    },
    capture,
  );
  host.addEventListener("touchcancel", cancel, capture);
  host.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType !== "touch" && e.button === 0 && (!page || e.isTrusted)) down(e);
    },
    capture,
  );
  const owns = (e: PointerEvent) => gesture && !gesture.touch && gesture.id === e.pointerId;
  host.addEventListener(
    "pointermove",
    (e) => {
      if (owns(e)) move(e, e);
    },
    capture,
  );
  host.addEventListener(
    "pointerup",
    (e) => {
      if (owns(e)) up(e);
    },
    capture,
  );
  host.addEventListener(
    "pointercancel",
    (e) => {
      if (owns(e)) cancel();
    },
    capture,
  );
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) cancel();
    },
    { signal },
  );
  signal.addEventListener("abort", cancel, { once: true });
  return cancel;
}
