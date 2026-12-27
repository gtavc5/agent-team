import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import { Icon } from "../ui/Icon";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

// Mounted only while LocalWallpaper owns an image. A hold leaves the native
// popover open. Hands-free viewing uses a modal hit surface so the click
// that restores the workspace cannot also activate a control underneath.
export function WallpaperPeek({ details }: { details: string }) {
  const phone = useMedia(PHONE);
  const label = phone ? "Preview wallpaper" : "Hold to preview";
  const preview = useRef<HTMLButtonElement>(null);
  const curtain = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = curtain.current!;
    const button = preview.current!;
    let pointer: PointerEvent | undefined;
    const exit = () => {
      pointer = undefined;
      delete document.body.dataset.peek;
      dialog.close();
    };
    const blocked = () => document.querySelector('[aria-modal="true"], dialog[open]');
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
      if (!event.isPrimary || event.button !== 0 || pointer || blocked()) return;
      pointer = event;
      // The popover stops receiving hits as it fades. Capture the release.
      button.setPointerCapture(event.pointerId);
      document.body.dataset.peek = "held";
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
    if (!phone) {
      button.addEventListener("pointerdown", down, options);
      button.addEventListener("pointerup", release, options);
      button.addEventListener("pointercancel", release, options);
      button.addEventListener("lostpointercapture", release, options);
      button.addEventListener("touchend", endTouch, { ...options, passive: false });
      button.addEventListener("touchcancel", endTouch, options);
      window.addEventListener("dblclick", doubleClick, options);
      window.addEventListener("pagehide", interrupted, options);
      document.addEventListener(
        "visibilitychange",
        () => {
          if (document.hidden) interrupted();
        },
        options,
      );
    }
    window.addEventListener("blur", exit, { signal: listeners.signal });
    window.addEventListener("keydown", key, options);
    dialog.addEventListener("click", exit, options);
    dialog.addEventListener("cancel", exit, options);
    button.addEventListener(
      "click",
      (event) => {
        if (phone || event.detail === 0) lock();
      },
      options,
    );
    return () => {
      listeners.abort();
      exit();
    };
  }, [phone]);
  return (
    <>
      <button
        ref={preview}
        type="button"
        className="wallpaper-preview"
        title={`${label}${phone ? "" : " · Alt+P"}\n${details}`}
        aria-label={label}
        aria-description={details}
      >
        <span className="wallpaper-thumb" />
        <Icon name="eye" />
      </button>
      {createPortal(
        <>
          <span className="toast wallpaper-hint">Release to return</span>
          <dialog ref={curtain} className="wallpaper-curtain" aria-label="Wallpaper preview">
            <button type="button" className="toast">
              {phone ? "Tap anywhere to return" : "Return to workspace · Esc"}
            </button>
          </dialog>
        </>,
        document.body,
      )}
    </>
  );
}
