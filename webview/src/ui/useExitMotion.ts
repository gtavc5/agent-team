import { useLayoutEffect, type RefObject } from "react";

const motionSuppressionCounts = new WeakMap<HTMLElement, number>();

// Toggle a ref-counted attribute on <body> instead of `body:has(...) *`: a root
// :has() paired with a universal descendant selector invalidates the whole
// document on every DOM mutation, turning Mermaid's SVG text measurements into
// a multi-second main-thread freeze.
export function suppressMotion(root: HTMLElement | null = document.body): () => void {
  if (!root) return () => {};
  let active = true;
  const next = (motionSuppressionCounts.get(root) ?? 0) + 1;
  motionSuppressionCounts.set(root, next);
  if (next === 1) root.setAttribute("data-motion-off", "");
  return () => {
    if (!active) return;
    active = false;
    const remaining = (motionSuppressionCounts.get(root) ?? 1) - 1;
    if (remaining <= 0) {
      motionSuppressionCounts.delete(root);
      root.removeAttribute("data-motion-off");
    } else {
      motionSuppressionCounts.set(root, remaining);
    }
  };
}

// Keep motion suppressed for the lifetime of a pointer press/drag even when
// pointer capture is unavailable or the resize handle unmounts mid-drag.
export function suppressMotionUntilPointerEnd(
  target: HTMLElement,
  pointerId?: number,
  onEnd?: () => void,
): () => void {
  const doc = target.ownerDocument;
  const win = doc.defaultView;
  const releaseMotion = suppressMotion(doc.body);
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    win?.removeEventListener("pointerup", onPointerEnd, true);
    win?.removeEventListener("pointercancel", onPointerEnd, true);
    win?.removeEventListener("blur", cleanup);
    releaseMotion();
    onEnd?.();
  };
  const onPointerEnd = (event: PointerEvent) => {
    if (pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== pointerId)
      return;
    cleanup();
  };
  win?.addEventListener("pointerup", onPointerEnd, true);
  win?.addEventListener("pointercancel", onPointerEnd, true);
  win?.addEventListener("blur", cleanup);
  return cleanup;
}

// CSS minification may rewrite milliseconds as seconds. Web Animations
// always interprets a numeric duration as milliseconds.
export function motionMs(style: CSSStyleDeclaration, token: string) {
  const time = style.getPropertyValue(token).trim();
  const value = parseFloat(time) || 0;
  return time.endsWith("ms") ? value : value * 1000;
}

export const exitPanel = exitRef("--motion-exit", { translate: "0 5px" });
export const exitPopup = exitRef("--motion-dismiss", { scale: "0.97" });

// A surface already using a ref for focus or measurement can keep it.
export function useExitMotion(ref: RefObject<HTMLElement | null>, exit: typeof exitPanel) {
  useLayoutEffect(() => exit(ref.current), [ref, exit]);
}

// Keep the outgoing surface out of layout, focus order and dialog ownership.
// React can detach and immediately reattach a ref without unmounting the node.
function exitRef(token: string, end: Keyframe) {
  return (node: HTMLElement | null) => {
    if (!node) return;
    return () => {
      if (!node.animate || node.closest("[inert]") || !node.getClientRects().length) return;
      const style = getComputedStyle(node);
      const duration = motionMs(style, token);
      if (!duration) return;
      const root = document.getElementById("root") ?? document.body;
      const { x, y, width, height } = node.getBoundingClientRect();
      const { opacity, zIndex } = style;
      // Keep the full-screen scrim stationary while its content settles.
      const scale = style.getPropertyValue("--exit-scale").trim();
      const travel = style.getPropertyValue("--exit-travel").trim();
      const offset = style.getPropertyValue("--exit-y").trim();
      const settle = { ...end, ...(offset && { translate: `0 ${offset}` }) };
      const easing = style.getPropertyValue("--ease-exit");
      queueMicrotask(() => {
        if (node.isConnected || !root.isConnected) return;
        node.inert = true;
        node.dataset.exiting = "";
        delete node.dataset.uiBusy;
        node.setAttribute("aria-hidden", "true");
        node.removeAttribute("id");
        for (const el of node.querySelectorAll("[id], [aria-modal]")) {
          el.removeAttribute("id");
          el.removeAttribute("aria-modal");
        }
        Object.assign(node.style, {
          position: "fixed",
          inset: `${y}px auto auto ${x}px`,
          margin: "0",
          width: `${width}px`,
          height: `${height}px`,
          maxWidth: "none",
          maxHeight: "none",
          transition: "none",
          translate: "none",
          transform: "none",
          scale: "none",
          zIndex,
          pointerEvents: "none",
        });
        root.append(node);
        const options = { duration, easing };
        if (travel) node.firstElementChild?.animate({ translate: ["0 0", `0 ${travel}`] }, options);
        else if (scale) node.firstElementChild?.animate({ scale: ["1", scale] }, options);
        const motion = node.animate(
          [{ opacity }, { opacity: 0, ...(scale ? {} : settle) }],
          options,
        );
        motion.finished.then(
          () => node.remove(),
          () => node.remove(),
        );
      });
    };
  };
}
