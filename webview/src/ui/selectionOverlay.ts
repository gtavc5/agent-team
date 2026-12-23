import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";

export const SELECTION_OVERLAY_SELECTOR =
  ".btn-pick-toggle, .pick-shell, .box-capture-overlay, .page-box-layer, [data-box-capture-trigger]";

export function isSelectionOverlayTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  const el = target instanceof Element ? target : target.parentElement;
  return Boolean(el?.closest(SELECTION_OVERLAY_SELECTOR));
}

export function isSelectionOverlayActive(): boolean {
  return Boolean(document.querySelector(".pick-shell, .box-capture-overlay"));
}

function promoteTopLayer(el: HTMLElement) {
  if (typeof el.showPopover !== "function") return;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const keepFocus = active && el.contains(active) ? active : null;
  try {
    if (el.matches(":popover-open")) el.hidePopover();
    el.showPopover();
  } catch {}
  if (keepFocus && document.activeElement !== keepFocus) {
    keepFocus.focus({ preventScroll: true });
  }
}

// Re-assert top-layer stacking order: open popovers < .page-box-layer < .box-capture-overlay < .pick-shell.
export function promoteSelectionLayers() {
  for (const selector of [".page-box-layer", ".box-capture-overlay", ".pick-shell"]) {
    const el = document.querySelector<HTMLElement>(`${selector}[popover]`);
    if (el) promoteTopLayer(el);
  }
}

type ManagedPopoverEntry = {
  panel: HTMLElement;
  trigger: HTMLElement | null;
  restoreFocusOnEscape: boolean;
};

const openManagedPopovers: ManagedPopoverEntry[] = [];
let popoverListenersActive = false;

// hidePopover() closes synchronously, but its toggle notification runs in a later task.
function* liveManagedPopovers() {
  for (const entry of [...openManagedPopovers].reverse()) {
    const { panel } = entry;
    let live = panel.isConnected;
    if (live && typeof panel.showPopover === "function") {
      try {
        live = panel.matches(":popover-open");
      } catch {}
    }
    if (live) yield entry;
    else removeManagedPopover(panel);
  }
}

function onDocumentPointerDown(event: PointerEvent) {
  if (isSelectionOverlayTarget(event.target)) return;
  const target = event.target instanceof Node ? event.target : null;
  for (const entry of liveManagedPopovers()) {
    if (target && (entry.panel.contains(target) || entry.trigger?.contains(target))) continue;
    try {
      entry.panel.hidePopover?.();
    } catch {}
  }
}

function onWindowKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
  if (isSelectionOverlayActive()) return;
  const [entry] = liveManagedPopovers();
  if (!entry) return;
  const shouldRestore =
    entry.restoreFocusOnEscape &&
    document.activeElement instanceof Node &&
    entry.panel.contains(document.activeElement);
  event.preventDefault();
  event.stopImmediatePropagation();
  try {
    entry.panel.hidePopover?.();
  } catch {}
  if (shouldRestore) entry.trigger?.focus({ preventScroll: true });
}

function syncManagedPopoverListeners() {
  const needed = openManagedPopovers.length > 0;
  if (needed === popoverListenersActive) return;
  popoverListenersActive = needed;
  if (needed) {
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
  } else {
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    window.removeEventListener("keydown", onWindowKeyDown, true);
  }
}

function removeManagedPopover(panel: HTMLElement) {
  const index = openManagedPopovers.findIndex((entry) => entry.panel === panel);
  if (index !== -1) openManagedPopovers.splice(index, 1);
  syncManagedPopoverListeners();
}

export function setManagedPopoverOpen(
  panel: HTMLElement | null,
  trigger: HTMLElement | null,
  open: boolean,
  restoreFocusOnEscape = false,
) {
  if (!panel) return;
  if (!open) {
    removeManagedPopover(panel);
    return;
  }
  for (const other of [...openManagedPopovers]) {
    if (other.panel === panel) continue;
    removeManagedPopover(other.panel);
    try {
      other.panel.hidePopover?.();
    } catch {}
  }
  removeManagedPopover(panel);
  openManagedPopovers.push({ panel, trigger, restoreFocusOnEscape });
  syncManagedPopoverListeners();
  if (isSelectionOverlayActive()) promoteSelectionLayers();
}

export function useManagedPopover(
  panelRef: RefObject<HTMLElement | null>,
  triggerRef: RefObject<HTMLElement | null>,
  { restoreFocusOnEscape = false }: { restoreFocusOnEscape?: boolean } = {},
) {
  const mountedPanel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    mountedPanel.current = panelRef.current;
    return () => {
      if (mountedPanel.current) removeManagedPopover(mountedPanel.current);
    };
  }, [panelRef]);
  return (open: boolean) => {
    mountedPanel.current = panelRef.current;
    setManagedPopoverOpen(panelRef.current, triggerRef.current, open, restoreFocusOnEscape);
  };
}

type BoxCaptureListener = () => void;
const boxCaptureListeners = new Set<BoxCaptureListener>();
const availabilityListeners = new Set<() => void>();

function notifyAvailability() {
  for (const listener of availabilityListeners) listener();
}

export function subscribeBoxCapture(listener: BoxCaptureListener): () => void {
  const had = boxCaptureListeners.size > 0;
  boxCaptureListeners.add(listener);
  if (!had) notifyAvailability();
  return () => {
    boxCaptureListeners.delete(listener);
    if (boxCaptureListeners.size === 0) notifyAvailability();
  };
}

export function useBoxCaptureAvailable(): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      availabilityListeners.add(onStoreChange);
      return () => availabilityListeners.delete(onStoreChange);
    },
    () => boxCaptureListeners.size > 0,
    () => false,
  );
}

export function requestBoxCapture(): boolean {
  if (boxCaptureListeners.size === 0) return false;
  for (const listener of boxCaptureListeners) listener();
  return true;
}
