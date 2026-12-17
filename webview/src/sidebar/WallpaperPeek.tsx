import { Icon } from "../ui/Icon";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

// Mounted only while LocalWallpaper owns an image. A hold leaves the native
// popover open. Hands-free viewing uses a modal hit surface so the click
// that restores the workspace cannot also activate a control underneath.
export function WallpaperPeek({ details }: { details: string }) {
  const preview = useRef<HTMLButtonElement>(null);
  const curtain = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = curtain.current!;
    const button = preview.current!;
    let pointer: number | undefined;
    let timer: number | undefined;
    const hold = () => {
      document.body.dataset.peek = "held";
    };
    const exit = () => {
      clearTimeout(timer);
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
      if (event.button !== 0 || pointer !== undefined) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const direct = button.contains(target);
      if (!direct && !target.matches(".app, .main-panel, .workspace-body, .chat-column")) return;
      if (blocked()) return;
      pointer = event.pointerId;
      // The surface stops receiving hits as it fades. Keep the release on
      // the initiating element, even when the pointer leaves the window.
      target.setPointerCapture(event.pointerId);
      if (direct) hold();
      else timer = window.setTimeout(hold, 320);
    };
    const release = (event: PointerEvent) => {
      if (pointer === event.pointerId) exit();
    };
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    window.addEventListener("pointerdown", down, options);
    window.addEventListener("lostpointercapture", release, options);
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
