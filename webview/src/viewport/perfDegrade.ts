// CPU pressure is only a hint. It must never hide the wallpaper on its own.
type Pressure = {
  observe(source: "cpu"): Promise<void>;
  disconnect(): void;
};
type PressureConstructor = new (notify: (records: { state: string }[]) => void) => Pressure;

export function watchScrollLag(scroller: HTMLElement, onChange: (degraded: boolean) => void) {
  let ignoreUntil = 0;
  let activeUntil = 0;
  let lastFrame = 0;
  let wallOffset = Date.now() - performance.now();
  let frame: number | undefined;
  let pressure: Pressure | undefined;
  let stressed = false;
  const gaps: number[] = [];
  const delays: number[] = [];

  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    pressure?.disconnect();
    pressure = undefined;
    stressed = false;
    frames?.disconnect();
    gaps.length = delays.length = 0;
  }

  function resume() {
    stop();
    ignoreUntil = Math.max(ignoreUntil, performance.now() + 2000);
  }

  function eligible(now: number) {
    // On macOS the monotonic clock can pause during sleep. Compare clocks
    // even on the first scroll after an idle tab wakes without a focus event.
    const offset = Date.now() - now;
    const slept = offset - wallOffset > 1000;
    wallOffset = offset;
    if (slept || (frame !== undefined && now - lastFrame > 1000)) resume();
    return (
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      document.body.hasAttribute("data-wallpaper") &&
      !document.body.hasAttribute("data-peek") &&
      now >= ignoreUntil
    );
  }

  // Keep the two sources independent: one missed frame can appear in both.
  function record(samples: number[], time: number) {
    while (samples.length && time - samples[0] > 1500) samples.shift();
    samples.push(time);
    if (samples.length < 4) return;
    stop();
    ignoreUntil = Infinity;
    onChange(true);
  }

  function active(now: number) {
    if (!eligible(now) || now > activeUntil) {
      stop();
      return false;
    }
    return true;
  }

  const frames =
    typeof PerformanceObserver !== "undefined" &&
    PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")
      ? new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (frame === undefined || !active(performance.now())) return;
            const { renderStart, scripts } = entry as PerformanceEntry & {
              renderStart: number;
              scripts: unknown[];
            };
            if (
              entry.startTime >= ignoreUntil &&
              !scripts.length &&
              renderStart - entry.startTime >= 100
            )
              record(delays, entry.startTime);
          }
        })
      : undefined;

  function sample() {
    const now = performance.now();
    if (!active(now)) return;
    const gap = now - lastFrame;
    lastFrame = now;
    frame = requestAnimationFrame(sample);
    if (gap >= (stressed ? 80 : 100)) record(gaps, now);
  }

  function scroll() {
    const now = performance.now();
    if (!eligible(now)) return;
    activeUntil = now + 500;
    if (frame !== undefined) return;
    lastFrame = now;
    frame = requestAnimationFrame(sample);
    frames?.observe({ type: "long-animation-frame" });
    const Observer = (window as Window & { PressureObserver?: PressureConstructor })
      .PressureObserver;
    if (Observer) {
      const observer = new Observer((records) => {
        if (pressure !== observer) return;
        const state = records.at(-1)?.state;
        stressed = state === "critical" || state === "serious";
      });
      pressure = observer;
      void observer.observe("cpu").catch(() => {}); // May be disabled by Permissions Policy.
    }
  }

  const events = new AbortController();
  const options = { passive: true, signal: events.signal };
  scroller.addEventListener("scroll", scroll, options);
  scroller.addEventListener("wheel", scroll, options);
  document.addEventListener("visibilitychange", resume, options);
  window.addEventListener("pageshow", resume, options);
  window.addEventListener("blur", resume, options);
  window.addEventListener("focus", resume, options);
  return {
    restore: () => {
      ignoreUntil = performance.now() + 60_000;
      onChange(false);
    },
    disconnect() {
      events.abort();
      stop();
    },
  };
}
