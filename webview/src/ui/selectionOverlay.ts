import {
  createContext,
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from "react";

export const SELECTION_OVERLAY_SELECTOR =
  ".btn-pick-toggle, .pick-shell, .box-capture-overlay, .page-box-layer, [data-box-capture-trigger]";

export function isSelectionOverlayTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  const el = target instanceof Element ? target : target.parentElement;
  return Boolean(el?.closest(SELECTION_OVERLAY_SELECTOR));
}

export function isSelectionOverlayActive(): boolean {
  return Boolean(
    document.querySelector(".pick-shell:not(.is-typing), .pick-tray, .box-capture-overlay"),
  );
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
  onDismiss?: () => void;
};

const openManagedPopovers: ManagedPopoverEntry[] = [];
let popoverListenersActive = false;

// hidePopover() closes synchronously, but its toggle notification runs in a later task.
function* liveManagedPopovers() {
  const modal = document.querySelector('[aria-modal="true"]');
  for (const entry of [...openManagedPopovers].reverse()) {
    const { panel } = entry;
    // A confirmation portaled out of its owner takes pointer and Escape first.
    if (modal && !modal.contains(panel)) continue;
    let live = panel.isConnected;
    if (live && panel.hasAttribute("popover") && typeof panel.showPopover === "function") {
      try {
        live = panel.matches(":popover-open");
      } catch {}
    }
    if (live) yield entry;
    else removeManagedPopover(panel);
  }
}

function dismissManagedEntry(entry: ManagedPopoverEntry) {
  if (entry.panel.hasAttribute("popover") && typeof entry.panel.hidePopover === "function") {
    try {
      entry.panel.hidePopover();
    } catch {}
  } else {
    removeManagedPopover(entry.panel);
    entry.onDismiss?.();
  }
}

export function dismissManagedPopovers() {
  for (const entry of liveManagedPopovers()) dismissManagedEntry(entry);
}

function onDocumentPointerDown(event: PointerEvent) {
  if (isSelectionOverlayTarget(event.target)) return;
  const target = event.target instanceof Node ? event.target : null;
  for (const entry of liveManagedPopovers()) {
    if (target && (entry.panel.contains(target) || entry.trigger?.contains(target))) continue;
    dismissManagedEntry(entry);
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
    (entry.panel.contains(document.activeElement) ||
      Boolean(entry.trigger?.contains(document.activeElement)));
  event.preventDefault();
  event.stopImmediatePropagation();
  dismissManagedEntry(entry);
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
  onDismiss?: () => void,
) {
  if (!panel) return;
  if (!open) {
    removeManagedPopover(panel);
    return;
  }
  for (const other of [...openManagedPopovers]) {
    if (other.panel.contains(panel)) continue;
    removeManagedPopover(other.panel);
    dismissManagedEntry(other);
  }
  removeManagedPopover(panel);
  openManagedPopovers.push({ panel, trigger, restoreFocusOnEscape, onDismiss });
  syncManagedPopoverListeners();
  if (isSelectionOverlayActive()) promoteSelectionLayers();
}

export function useManagedPopover(
  panelRef: RefObject<HTMLElement | null>,
  triggerRef: RefObject<HTMLElement | null>,
  {
    restoreFocusOnEscape = false,
    onDismiss,
  }: { restoreFocusOnEscape?: boolean; onDismiss?: () => void } = {},
) {
  const mountedPanel = useRef<HTMLElement | null>(null);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  useEffect(() => {
    mountedPanel.current = panelRef.current;
    return () => {
      if (mountedPanel.current) removeManagedPopover(mountedPanel.current);
    };
  }, [panelRef]);
  return useCallback(
    (open: boolean) => {
      mountedPanel.current = panelRef.current;
      setManagedPopoverOpen(
        panelRef.current,
        triggerRef.current,
        open,
        restoreFocusOnEscape,
        dismissRef.current,
      );
    },
    [panelRef, restoreFocusOnEscape, triggerRef],
  );
}

export const PanelPenContext = createContext<((available: boolean) => void) | null>(null);

type BoxCaptureListener = (mode: "box" | "pen") => void;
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

// More than one surface can cover the composer, e.g. an image over a board.
const composerRevealListeners = new Set<() => void>();

export function revealSelectionComposer() {
  dismissManagedPopovers();
  for (const reveal of composerRevealListeners) reveal();
}

export function useOnSelectionTyping(onType?: () => void) {
  useEffect(() => {
    if (!onType) return;
    composerRevealListeners.add(onType);
    return () => {
      composerRevealListeners.delete(onType);
    };
  }, [onType]);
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

export function requestBoxCapture(mode: "box" | "pen" = "box"): boolean {
  if (boxCaptureListeners.size === 0) return false;
  for (const listener of boxCaptureListeners) listener(mode);
  return true;
}
