import { PHONE } from "../ui/viewportFacts";
import { Icon } from "../ui/Icon";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

const PHONE_GUTTER_SELECTOR =
  ".chat-lane, .messages, .messages-content, .message, .system-message, .empty-state";

// Include the empty chat gutter without putting a hit surface over scrollable content.
function inPhoneGutter(target: Element, event: PointerEvent) {
  const lane = target.closest(".chat-lane");
  if (!lane || !window.matchMedia(PHONE).matches) return false;
  const { left, right, top, bottom } = lane.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  if (Math.min(x - left, right - x, y - top, bottom - y) > 9) return false;
  if (target.closest("button, a, input, textarea, select, [role='button']")) return false;
  // Touch hit-testing can retarget an edge-gutter press to an adjacent full-width <pre>;
  // check the exact touch center so phone edge-hold still works in the 10px gutter.
  const hit = target.matches(PHONE_GUTTER_SELECTOR) ? target : document.elementFromPoint(x, y);
  return Boolean(hit?.matches(PHONE_GUTTER_SELECTOR));
}

// Mounted only while LocalWallpaper owns an image. A hold leaves the native
// popover open. Hands-free viewing uses a modal hit surface so the click
// that restores the workspace cannot also activate a control underneath.
export function WallpaperPeek({ details }: { details: string }) {
  const preview = useRef<HTMLButtonElement>(null);
  const curtain = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = curtain.current!;
    const button = preview.current!;
    let pointer: PointerEvent | undefined;
    let timer: number | undefined;
    const exit = () => {
      clearTimeout(timer);
      timer = undefined;
      pointer = undefined;
      delete document.body.dataset.peek;
      dialog.close();
    };
    const blocked = () => document.querySelector('[aria-modal="true"], dialog[open]');
    const hold = () => {
      timer = undefined;
      if (blocked()) return exit();
      document.body.dataset.peek = "held";
    };
    const lock = () => {
      if (blocked() || pointer !== undefined) return;
      dialog.showModal();
      document.body.dataset.peek = "locked";
    };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const shortcut =
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.code === "KeyP" || event.key.toLowerCase() === "p");
      const active = document.body.hasAttribute("data-peek");
      if (!shortcut && !(active && event.key === "Escape")) return;
      if (!active && blocked()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) {
        if (active) exit();
        else lock();
      }
    };
    const doubleClick = (event: MouseEvent) => {
      if (
        event.target instanceof Element &&
        event.target.matches(".chat-header, .chat-identity, .chat-meta-zone, .ws-info-spacer")
      )
        lock();
    };
    const down = (event: PointerEvent) => {
      if (!event.isPrimary) {
        if (timer !== undefined) exit();
        return;
      }
      if (event.button !== 0 || pointer) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const direct = button.contains(target);
      if (
        !direct &&
        !target.matches(".app, .main-panel, .workspace-body, .chat-column") &&
        !inPhoneGutter(target, event)
      )
        return;
      if (blocked()) return;
      pointer = event;
      // The surface stops receiving hits as it fades. Keep the release on
      // the initiating element, even when the pointer leaves the window.
      target.setPointerCapture(event.pointerId);
      if (direct) hold();
      else timer = window.setTimeout(hold, event.pointerType === "touch" ? 420 : 320);
    };
    const move = (event: PointerEvent) => {
      if (timer === undefined || pointer?.pointerId !== event.pointerId) return;
      if (Math.hypot(event.clientX - pointer.clientX, event.clientY - pointer.clientY) > 8) exit();
    };
    const release = (event: PointerEvent) => {
      if (pointer?.pointerId === event.pointerId) exit();
    };
    // A system gesture can interrupt pointer capture. Once the last touch
    // ends, no touch can still own the preview, regardless of pointer IDs.
    const endTouch = (event: TouchEvent) => {
      if (pointer?.pointerType !== "touch" || event.touches.length) return;
      if (document.body.dataset.peek === "held" && event.cancelable) event.preventDefault();
      exit();
    };
    const interrupted = () => {
      if (pointer) exit();
    };
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    window.addEventListener("pointerdown", down, options);
    window.addEventListener("pointermove", move, options);
    window.addEventListener("pointerup", release, options);
    window.addEventListener("pointercancel", release, options);
    window.addEventListener("lostpointercapture", release, options);
    window.addEventListener("touchend", endTouch, { ...options, passive: false });
    window.addEventListener("touchcancel", endTouch, options);
    window.addEventListener("pagehide", interrupted, options);
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) interrupted();
      },
      options,
    );
    window.addEventListener("blur", exit, { signal: listeners.signal });
    window.addEventListener("dblclick", doubleClick, options);
    window.addEventListener("keydown", key, options);
    dialog.addEventListener("click", exit, options);
    dialog.addEventListener("cancel", exit, options);
    button.addEventListener(
      "click",
      (event) => {
        if (event.detail === 0) lock();
      },
      options,
    );
    return () => {
      listeners.abort();
      exit();
    };
  }, []);
  return (
    <>
      <button
        ref={preview}
        type="button"
        className="wallpaper-preview"
        title={`Hold to preview · Alt+P\n${details}`}
        aria-label="Hold to preview"
        aria-description={details}
      >
        <span className="wallpaper-thumb" />
        <Icon name="eye" />
      </button>
      {createPortal(
        <>
          <span className="wallpaper-hint">Release to return</span>
          <dialog ref={curtain} className="wallpaper-curtain" aria-label="Wallpaper preview">
            <button type="button">Return to workspace · Esc</button>
          </dialog>
        </>,
        document.body,
      )}
    </>
  );
}
