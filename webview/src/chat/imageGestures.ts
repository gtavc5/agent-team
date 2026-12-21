type Point = { clientX: number; clientY: number };
const clamp = (value: number, bound: number) => Math.min(bound, Math.max(-bound, value));
const distance = (a: Point, b: Point) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
const midpoint = (a: Point, b: Point) => ({
  clientX: (a.clientX + b.clientX) / 2,
  clientY: (a.clientY + b.clientY) / 2,
});

export function attachGestures(
  stage: HTMLElement,
  image: HTMLImageElement,
  showPercent: (value: number) => void,
  close: () => void,
) {
  let scale = 1;
  let x = 0;
  let y = 0;
  let drop = 0;
  let frame = 0;
  let settle = false;
  const paint = () => {
    frame = 0;
    image.toggleAttribute("data-settle", settle);
    image.toggleAttribute("data-zoomed", scale > 1);
    image.style.transform = `translate3d(${x}px, ${y + drop}px, 0) scale(${scale})`;
    image.style.opacity = String(Math.max(0.45, 1 - drop / 260));
    showPercent(Math.round(scale * 100));
  };
  const update = (animate = false) => {
    x = clamp(x, Math.max(0, (image.offsetWidth * scale - stage.clientWidth) / 2));
    y = clamp(y, Math.max(0, (image.offsetHeight * scale - stage.clientHeight) / 2));
    settle = animate;
    if (!frame) frame = requestAnimationFrame(paint);
  };
  const resize =
    typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => update()) : undefined;
  resize?.observe(stage);
  resize?.observe(image);

  // Advance the baseline even at the walls so reversing direction responds immediately.
  function zoom(factor: number, from?: Point, to = from, animate = true) {
    const next = Math.min(6, Math.max(0.5, scale * factor));
    const ratio = next / scale;
    const rect = stage.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    x = (to?.clientX ?? cx) - cx + (x + cx - (from?.clientX ?? cx)) * ratio;
    y = (to?.clientY ?? cy) - cy + (y + drop + cy - (from?.clientY ?? cy)) * ratio;
    drop = 0;
    scale = next;
    update(animate);
  }
  function reset() {
    scale = 1;
    x = y = drop = 0;
    update(true);
  }
  function toggle(point: Point) {
    if (scale > 1) reset();
    else zoom(2.5 / scale, point);
  }

  const controller = new AbortController();
  const options = { signal: controller.signal, passive: false };
  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1;
      zoom(Math.exp(-clamp(e.deltaY * unit, 180) * 0.0025), e, e, false);
    },
    options,
  );
  stage.parentElement!.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") zoom(1.25);
      else if (e.key === "-") zoom(0.8);
      else if (e.key === "0") reset();
      else return;
      e.preventDefault();
    },
    options,
  );

  // Map insertion order keeps the same pinch pair across reordered TouchLists.
  const contacts = new Map<number, Point>();
  let start: Point;
  let started = 0;
  let lastTime = 0;
  let velocity = 0;
  let backdrop = false;
  let moved = false;
  let multi = false;
  let tap: { point: Point; time: number } | undefined;

  function begin(point: Point, event: Event) {
    start = point;
    started = lastTime = event.timeStamp;
    backdrop = event.target === stage;
    moved = multi = false;
    velocity = 0;
  }
  function move(previous: Point, point: Point, time: number) {
    if (!moved && !multi) {
      if (distance(start, point) <= 6) return;
      previous = start;
    }
    const dx = point.clientX - previous.clientX;
    const dy = point.clientY - previous.clientY;
    moved = true;
    tap = undefined;
    if (scale > 1) {
      x += dx;
      y += dy;
    } else if (!multi) {
      const total = point.clientY - start.clientY;
      if (!drop && (total < 8 || total < Math.abs(point.clientX - start.clientX))) return;
      velocity = dy / Math.max(1, time - lastTime);
      drop = Math.max(0, total);
    }
    lastTime = time;
    update();
  }
  function end(point: Point, time: number, cancelled: boolean, touch: boolean) {
    const flick = time - lastTime < 90 && velocity > 0.65 && drop > 30;
    if (!cancelled && !multi && (drop > Math.min(120, stage.clientHeight * 0.2) || flick)) {
      // Flush the final drag before React detaches the overlay for its exit.
      cancelAnimationFrame(frame);
      paint();
      stage
        .closest<HTMLElement>(".lightbox-overlay")!
        .style.setProperty("--exit-travel", `${Math.min(240, 80 + Math.max(0, velocity) * 100)}px`);
      close();
      return;
    }
    if (drop || (multi && scale < 1)) {
      drop = 0;
      if (multi) scale = Math.max(1, scale);
      update(true);
    }
    if (cancelled || moved || multi || distance(start, point) > 6 || time - started > 350) {
      tap = undefined;
      return;
    }
    if (backdrop) close();
    else if (!touch || (tap && time - tap.time < 320 && distance(tap.point, point) < 32)) {
      tap = undefined;
      toggle(point);
    } else tap = { point, time };
  }

  stage.addEventListener(
    "touchstart",
    (e) => {
      if (e.cancelable) e.preventDefault();
      if (!contacts.size) begin(e.changedTouches[0], e);
      for (const t of e.changedTouches) contacts.set(t.identifier, t);
      if (contacts.size > 1) {
        multi = true;
        tap = undefined;
      }
    },
    options,
  );
  stage.addEventListener(
    "touchmove",
    (e) => {
      if (e.cancelable) e.preventDefault();
      const [a, b] = contacts.values();
      for (const t of e.changedTouches) {
        if (contacts.has(t.identifier)) contacts.set(t.identifier, t);
      }
      const [c, d] = contacts.values();
      if (b)
        zoom(
          Math.max(1, distance(c, d)) / Math.max(1, distance(a, b)),
          midpoint(a, b),
          midpoint(c, d),
          false,
        );
      else if (a) move(a, c, e.timeStamp);
    },
    options,
  );
  const release = (e: TouchEvent) => {
    for (const t of e.changedTouches) contacts.delete(t.identifier);
    if (!contacts.size) end(e.changedTouches[0], e.timeStamp, e.type === "touchcancel", true);
  };
  stage.addEventListener("touchend", release, options);
  stage.addEventListener("touchcancel", release, options);

  let pointer: PointerEvent | undefined;
  stage.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType === "touch" || pointer || e.button !== 0) return;
      stage.setPointerCapture(e.pointerId);
      pointer = e;
      begin(e, e);
    },
    options,
  );
  stage.addEventListener(
    "pointermove",
    (e) => {
      if (pointer?.pointerId !== e.pointerId) return;
      move(pointer, e, e.timeStamp);
      pointer = e;
    },
    options,
  );
  const releasePointer = (e: PointerEvent) => {
    if (pointer?.pointerId !== e.pointerId) return;
    pointer = undefined;
    end(e, e.timeStamp, e.type !== "pointerup", false);
  };
  stage.addEventListener("pointerup", releasePointer, options);
  stage.addEventListener("lostpointercapture", releasePointer, options);

  return {
    zoom,
    reset,
    dispose() {
      controller.abort();
      resize?.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
