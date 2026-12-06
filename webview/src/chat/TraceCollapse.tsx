import { useLayoutEffect, useRef } from "react";
import { telemetryTarget } from "../ui/telemetryEvents";

export function useBottomCollapse(open: boolean, close: () => void) {
  const toggle = useRef<HTMLButtonElement>(null);
  const pending = useRef<{ scroller: HTMLElement | null; clipped: boolean } | null>(null);
  const topOfViewport = (scroller: HTMLElement | null) =>
    scroller ? scroller.getBoundingClientRect().top + scroller.clientTop : 0;

  useLayoutEffect(() => {
    const el = toggle.current;
    if (open || !pending.current || !el) return;
    const { scroller, clipped } = pending.current;
    pending.current = null;
    toggle.current?.focus({ preventScroll: true });
    if (!clipped) return;
    // Measure again after the body is removed: the browser may already have
    // clamped the scroll offset, particularly at the end of the transcript.
    const delta = el.getBoundingClientRect().top - topOfViewport(scroller);
    if (delta < 0) (scroller ?? window).scrollBy({ top: delta, behavior: "instant" });
  }, [open]);

  return {
    toggle,
    collapse: () => {
      const el = toggle.current;
      if (el) {
        let scroller = el.parentElement;
        while (scroller && !/^(auto|scroll|overlay)$/.test(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement;
        }
        pending.current = {
          scroller,
          clipped: el.getBoundingClientRect().top < topOfViewport(scroller),
        };
      }
      close();
    },
  };
}

export function BottomCollapse({
  onClick,
  label,
  action,
}: {
  onClick: () => void;
  label: string;
  action: "trace.step_toggle" | "trace.subagent_toggle" | "trace.tool_toggle";
}) {
  const tool = action === "trace.tool_toggle";
  const button = (
    <button
      type="button"
      className={tool ? "btn-inline tool-collapse" : "trace-collapse"}
      {...telemetryTarget(action)}
      onClick={onClick}
    >
      <span aria-hidden="true">▴</span> {label}
    </button>
  );
  return tool ? button : <div className="trace-collapse-footer">{button}</div>;
}
