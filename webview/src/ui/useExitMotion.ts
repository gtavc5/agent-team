import { useLayoutEffect, type RefObject } from "react";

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
      const easing = style.getPropertyValue("--ease-exit");
      queueMicrotask(() => {
        if (node.isConnected || !root.isConnected) return;
        node.inert = true;
        node.dataset.exiting = "";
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
        const motion = node.animate([{ opacity }, { opacity: 0, ...end }], { duration, easing });
        motion.finished.then(
          () => node.remove(),
          () => node.remove(),
        );
      });
    };
  };
}
