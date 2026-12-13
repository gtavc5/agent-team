import { useEffect, type RefObject } from "react";
import { fitComposer } from "./fitComposer";
import {
  viewportVars,
  fullHeight,
  keyboardOpen,
  readSafeTop,
  type ViewportMetrics,
} from "./viewport";
import { isStandalone } from "../ui/viewportFacts";
import { ViewportTracker, isTextInput } from "./viewportHeal";

export function useVisualViewport(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  beforeResize: (composerFocused: boolean) => (keyboardChanged: boolean) => void,
  onHeal: () => void,
) {
  // iOS Safari overlays the keyboard on top of a 100vh layout instead of
  // resizing it, hiding the input row and the newest messages. Track the
  // visual viewport and size the app to it; keep the bottom in view while
  // the composer is focused. In a standalone home-screen app the layout
  // viewport can also stay stuck ~60px short of the screen, which is why the
  // facts below carry the screen height and the top safe-area inset.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    // Safe-area insets only change on rotation, so probe them there rather
    // than on every visual-viewport scroll event.
    let safeTop = readSafeTop();
    const facts = (): ViewportMetrics => ({
      vvHeight: vv.height,
      vvOffsetTop: vv.offsetTop,
      innerHeight: window.innerHeight,
      screenHeight: window.screen.height,
      safeTop,
      standalone: isStandalone(),
    });
    const tracker = new ViewportTracker(Math.max(window.innerHeight, fullHeight(facts()) ?? 0));
    let healTimer: ReturnType<typeof setTimeout> | undefined;
    const heal = () => {
      const f = facts();
      // A focused field means the keyboard is up or animating in, whatever
      // the viewport numbers say at this instant; the focusout heal follows.
      const keyboard = keyboardOpen(f) || isTextInput(document.activeElement);
      if (!tracker.needsHeal(window.innerHeight, keyboard)) return;
      onHeal();
    };
    const scheduleHeal = () => {
      clearTimeout(healTimer);
      healTimer = setTimeout(heal, 140);
    };
    const onFocusOut = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT")) scheduleHeal();
    };
    document.addEventListener("focusout", onFocusOut);
    const onWindowResize = () => {
      safeTop = readSafeTop();
      const input = textareaRef.current;
      if (input) fitComposer(input);
      tracker.observe(window.innerHeight);
      scheduleHeal();
    };
    window.addEventListener("resize", onWindowResize);
    let keyboardWasOpen = keyboardOpen(facts());
    const apply = () => {
      // Pin the app to the keyboard-free visible strip: size it to the
      // visual viewport AND follow its pan offset. (Never call scrollTo here
      // — that fights the browser's own scroll-into-view and pushes the
      // composer back under the keyboard.)
      const el = document.documentElement;
      const f = facts();
      const keyboard = keyboardOpen(f);
      const afterResize = beforeResize(document.activeElement === textareaRef.current);
      el.toggleAttribute("data-keyboard", keyboard);
      const vars = viewportVars(f);
      if (vars.height) el.style.setProperty("--app-height", vars.height);
      else el.style.removeProperty("--app-height");
      if (vars.offset) el.style.setProperty("--app-offset", vars.offset);
      else el.style.removeProperty("--app-offset");
      afterResize(keyboard !== keyboardWasOpen);
      keyboardWasOpen = keyboard;
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    return () => {
      document.documentElement.removeAttribute("data-keyboard");
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      window.removeEventListener("resize", onWindowResize);
      document.removeEventListener("focusout", onFocusOut);
      clearTimeout(healTimer);
    };
  }, [textareaRef, beforeResize, onHeal]);
}
