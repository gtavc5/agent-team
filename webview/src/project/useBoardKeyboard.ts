import { useLayoutEffect, useRef, type RefObject } from "react";
import { isSelectionOverlayActive } from "../ui/selectionOverlay";

const FOCUSABLE =
  ':is(button, input, textarea, select):not(:disabled), a[href], summary, [tabindex="0"]';

export function useBoardKeyboard(
  pageRef: RefObject<HTMLDivElement | null>,
  onEscape: (target: Node | null) => void,
) {
  const state = useRef(onEscape);
  state.current = onEscape;

  // Pick up the opener restored by the loading dialog before the page is interactive.
  useLayoutEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    pageRef.current?.focus();
    return () => opener?.focus?.();
  }, [pageRef]);

  // Trap the first Tab after the focus handoff, before the board paints.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const target = e.target as Node | null;
      if (target instanceof Element && target.closest(".dialog-overlay")) return;
      if (isSelectionOverlayActive()) return;
      if (e.key === "Tab") {
        const page = pageRef.current;
        if (!page) return;
        const items = [...page.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
          (element) =>
            element.tabIndex >= 0 &&
            !element.closest("[hidden], [inert]") &&
            (typeof element.checkVisibility !== "function" || element.checkVisibility()),
        );
        const active = document.activeElement as HTMLElement | null;
        const index = items.indexOf(active as HTMLElement);
        const outside = !active || active === page || !page.contains(active);
        if (outside || (e.shiftKey ? index === 0 : index === items.length - 1)) {
          e.preventDefault();
          (items.at(e.shiftKey ? -1 : 0) ?? page).focus();
        }
        return;
      }
      if (e.key !== "Escape") return;
      state.current(target);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pageRef]);
}
