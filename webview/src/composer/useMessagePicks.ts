import { useState, useRef, useCallback, useEffect, useLayoutEffect } from "react";
import type { Workspace, AsideJumpTarget } from "../domain/client";
import type { ComposerDraftStore } from "./draftStore";
import {
  applyTextHighlight,
  buildBlockPick,
  buildTextPick,
  buildWholeMessagePick,
  movePick,
  recolorPick,
  resolveDomPath,
  resolveMediaPickTarget,
  resolvePickTarget,
  type Intent,
  type PickItem,
} from "./multiSelect";
import {
  buildTextIndex,
  findMessageRow,
  rowAsideId,
  rowMessageId,
  MESSAGE_ROW,
  endpointExcerpt,
  hitTestPaintedInk,
  INK_EXCLUDED_SELECTOR,
  paintInkLayers,
  resolveOffsetAtPoint,
  restoreTextAnchor,
  snapToGrapheme,
  wordRangeAt,
  type InkOverlayItem,
  type PaintedHit,
  type TextIndex,
} from "./textInk";
import type { ViewportRect } from "./regionTypes";
import { capturePageRegion } from "./regionCapture";

const HOLD_ARM_MS = 180;
const SCROLL_SLOP_PX = 8;
const SLIDE_PAINT_DX_PX = 3;
const PAINT_DRAG_PX = 4;
const NATIVE_SCROLL_ABORT_PX = 12;
const AUTOSCROLL_EDGE_PX = 28;
const AUTOSCROLL_MAX_PX_S = 260;

const DRAG_EXCLUDED_SELECTOR =
  ".aside-turn-header, .message-header, .compact-header, .step-header, .subagent-header, .banner-toggle, .history-hint";

function isPickableDragTarget(target: Element | null): Element | null {
  if (!target) return null;
  if (
    target.closest(INK_EXCLUDED_SELECTOR) ||
    target.closest(DRAG_EXCLUDED_SELECTOR) ||
    target.closest("summary")
  ) {
    return null;
  }
  const msgEl = target.closest(MESSAGE_ROW);
  return msgEl && msgEl.querySelector(".message-content, .msg-images") ? msgEl : null;
}

interface LiveStroke {
  messageId: string;
  msgEl: Element;
  index: TextIndex;
  anchorOffset: number;
  headOffset: number;
  start: number;
  end: number;
  intent: Intent;
  snapWords: boolean;
}

type TouchPhase = "idle" | "pending" | "armed" | "paint" | "scroll" | "cancelled";

export type MessagePicks = ReturnType<typeof useMessagePicks>;

export function useMessagePicks(
  activeWs: Workspace,
  store: ComposerDraftStore,
  annotations: PickItem[],
  messagesContainerRef: React.RefObject<HTMLDivElement | null>,
  asides: readonly Workspace[],
  onJumpToAside?: (target: AsideJumpTarget) => void,
) {
  const draftKey = store.getSnapshot().target?.key;
  const sources = useRef(new Map<string, Workspace>());
  sources.current = new Map([activeWs, ...asides].map((ws) => [ws.id, ws]));

  const rowFor = useCallback(
    (item: PickItem) =>
      findMessageRow(item.messageId, item.sourceWsId === activeWs.id ? undefined : item.sourceWsId),
    [activeWs.id],
  );
  const sourceFor = useCallback(
    (row: Element) => sources.current.get(rowAsideId(row) ?? activeWs.id),
    [activeWs.id],
  );

  const [pickMode, setPickMode] = useState(false);
  const [activeIntent, setActiveIntent] = useState<Intent>("ask");
  const [boxArmed, setBoxArmed] = useState(false);
  const [undoStack, setUndoStack] = useState<PickItem[][]>([]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [adjustEdge, setAdjustEdge] = useState<"start" | "end" | null>(null);
  const [liveExcerpt, setLiveExcerpt] = useState<string | null>(null);
  const [pickTrayOpen, setPickTrayOpen] = useState(false);
  const activeIntentRef = useRef(activeIntent);
  activeIntentRef.current = activeIntent;
  const boxArmedRef = useRef(boxArmed);
  boxArmedRef.current = boxArmed;
  const editingKeyRef = useRef(editingKey);
  editingKeyRef.current = editingKey;
  const adjustEdgeRef = useRef(adjustEdge);
  adjustEdgeRef.current = adjustEdge;
  const liveStrokeRef = useRef<LiveStroke | null>(null);
  const isPaintingRef = useRef(false);
  const generation = useRef(0);
  const paintedHitsRef = useRef<PaintedHit[]>([]);
  const rafPaintRef = useRef<number | null>(null);
  const lastGestureHandledAtRef = useRef(0);

  const blurActiveInput = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
      active.blur();
    }
    window.getSelection()?.removeAllRanges();
  }, []);

  const commitPicks = useCallback(
    (updater: (prev: PickItem[]) => PickItem[]) => {
      const { target, annotations: prev } = store.getSnapshot();
      if (!target || target.key !== draftKey) return;
      const next = updater(prev);
      if (next === prev) return;
      setUndoStack((stack) => [...stack.slice(-24), prev]);
      store.attachAnnotations(target.key, next);
    },
    [draftKey, store],
  );

  const paintNow = useCallback(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    if (!pickMode) {
      paintedHitsRef.current = paintInkLayers(container, [], resolveDomPath);
      return;
    }
    const items: InkOverlayItem[] = store.getSnapshot().annotations.map((p) => ({
      key: p.key,
      message: p.region?.viewportRect ? null : rowFor(p),
      messageId: p.messageId,
      intent: p.intent,
      anchor: p.anchor,
      blockPath: p.blockPath,
      regionRect: p.region?.messageRect,
      wholeMessage: p.kind === "message",
      editing: p.key === editingKeyRef.current,
    }));
    const live = liveStrokeRef.current;
    if (live && live.end > live.start) {
      items.push({
        key: "__live__",
        message: live.msgEl,
        messageId: live.messageId,
        intent: live.intent,
        anchor: {
          messageId: live.messageId,
          start: live.start,
          end: live.end,
          exact: live.index.text.slice(live.start, live.end),
          prefix: live.index.text.slice(Math.max(0, live.start - 24), live.start),
          suffix: live.index.text.slice(live.end, Math.min(live.index.text.length, live.end + 24)),
        },
        live: true,
      });
    }
    paintedHitsRef.current = paintInkLayers(container, items, resolveDomPath);
  }, [messagesContainerRef, pickMode, rowFor, store]);

  const schedulePaint = useCallback(() => {
    if (rafPaintRef.current != null) return;
    rafPaintRef.current = requestAnimationFrame(() => {
      rafPaintRef.current = null;
      paintNow();
    });
  }, [paintNow]);

  const clearLiveStroke = useCallback(() => {
    liveStrokeRef.current = null;
    isPaintingRef.current = false;
    setLiveExcerpt(null);
    schedulePaint();
  }, [isPaintingRef, schedulePaint]);

  const enterPickMode = useCallback(() => {
    blurActiveInput();
    setUndoStack([]);
    setBoxArmed(false);
    setEditingKey(null);
    setAdjustEdge(null);
    setLiveExcerpt(null);
    setPickTrayOpen(false);
    setPickMode(true);
  }, [blurActiveInput]);

  const enterBoxMode = useCallback(() => {
    enterPickMode();
    setBoxArmed(true);
  }, [enterPickMode]);

  const exitPickMode = useCallback(() => {
    liveStrokeRef.current = null;
    isPaintingRef.current = false;
    generation.current++;
    setPickMode(false);
    setBoxArmed(false);
    setUndoStack([]);
    setEditingKey(null);
    setAdjustEdge(null);
    setLiveExcerpt(null);
    setPickTrayOpen(false);
  }, [isPaintingRef]);

  useLayoutEffect(() => {
    exitPickMode();
  }, [draftKey, exitPickMode]);

  useLayoutEffect(() => {
    const list = messagesContainerRef.current;
    if (!list || !pickMode) return;
    list.classList.add("is-pick-mode");
    return () => {
      list.classList.remove("is-pick-mode");
      paintInkLayers(list, []);
    };
  }, [messagesContainerRef, pickMode]);
  useLayoutEffect(() => {
    paintNow();
  }, [paintNow, pickMode, annotations, editingKey, activeWs.messages, asides]);

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!pickMode || !container) return;

    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => schedulePaint()) : null;
    if (ro) {
      ro.observe(container);
      for (const msg of container.querySelectorAll(MESSAGE_ROW)) ro.observe(msg);
    }

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            for (const rec of records) {
              const t = rec.target;
              if (t instanceof Element && t.closest(".ink-layer")) continue;
              if (
                rec.type === "childList" &&
                [...rec.addedNodes, ...rec.removedNodes].every(
                  (n) => n instanceof Element && n.matches(".ink-layer"),
                )
              )
                continue;
              schedulePaint();
              break;
            }
          })
        : null;
    mo?.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: ["inert"],
    });

    const onNestedScroll = () => schedulePaint();
    container.addEventListener("scroll", onNestedScroll, true);
    window.addEventListener("resize", schedulePaint);
    window.addEventListener("orientationchange", schedulePaint);
    const fonts = document.fonts;
    fonts?.addEventListener?.("loadingdone", schedulePaint);
    void fonts?.ready?.then(() => schedulePaint());

    return () => {
      ro?.disconnect();
      mo?.disconnect();
      container.removeEventListener("scroll", onNestedScroll, true);
      window.removeEventListener("resize", schedulePaint);
      window.removeEventListener("orientationchange", schedulePaint);
      fonts?.removeEventListener?.("loadingdone", schedulePaint);
      if (rafPaintRef.current != null) {
        cancelAnimationFrame(rafPaintRef.current);
        rafPaintRef.current = null;
      }
    };
  }, [pickMode, messagesContainerRef, schedulePaint, activeWs.messages.length]);

  const computeRange = (
    index: TextIndex,
    anchorOffset: number,
    headOffset: number,
  ): { start: number; end: number } => {
    const rawStart = snapToGrapheme(index.text, Math.min(anchorOffset, headOffset));
    const rawEnd = snapToGrapheme(index.text, Math.max(anchorOffset, headOffset));
    const aWord = wordRangeAt(index.text, anchorOffset);
    const bWord = wordRangeAt(index.text, headOffset);
    // Always expand outward to include touched word boundaries; never shrink inward mid-drag.
    const start = Math.min(
      rawStart,
      aWord ? aWord.start : rawStart,
      bWord ? bWord.start : rawStart,
    );
    const end = Math.max(rawEnd, aWord ? aWord.end : rawEnd, bWord ? bWord.end : rawEnd);
    return { start, end };
  };

  const commitLiveStroke = useCallback(() => {
    const live = liveStrokeRef.current;
    liveStrokeRef.current = null;
    isPaintingRef.current = false;
    setLiveExcerpt(null);
    if (!live || live.end <= live.start) {
      schedulePaint();
      return;
    }
    const ws = sourceFor(live.msgEl);
    const msg = ws?.messages.find((m) => m.id === live.messageId);
    if (!ws || !msg) {
      schedulePaint();
      return;
    }
    const item = buildTextPick(msg, ws, live.index, live.start, live.end, live.intent);
    if (!item) {
      schedulePaint();
      return;
    }
    setEditingKey(null);
    setAdjustEdge(null);
    commitPicks((prev) => applyTextHighlight(prev, item, live.index));
  }, [commitPicks, isPaintingRef, schedulePaint, sourceFor]);

  const adjustEditedBoundary = useCallback(
    (msgEl: Element, x: number, y: number, target: Element | null) => {
      const key = editingKeyRef.current;
      const edge = adjustEdgeRef.current;
      if (!key || !edge) return false;
      const current = store.getSnapshot().annotations.find((p) => p.key === key);
      if (!current?.anchor) return false;
      const msgId = rowMessageId(msgEl);
      if (msgEl !== rowFor(current)) return false;
      const ws = sourceFor(msgEl);
      const msg = ws?.messages.find((m) => m.id === msgId);
      if (!ws || !msg) return false;
      const index = buildTextIndex(msgEl);
      if (!index) return false;
      const restored = restoreTextAnchor(index, current.anchor);
      if (!restored) return false;

      let offset = resolveOffsetAtPoint(index, x, y)?.offset ?? null;
      if (offset == null && target) {
        const run = index.runs.find((r) => target.contains(r.node));
        if (run) offset = edge === "start" ? run.start : run.end;
      }
      if (offset == null) return false;

      let nextStart = restored.start;
      let nextEnd = restored.end;
      if (edge === "start") {
        nextStart = Math.min(offset, nextEnd - 1);
      } else {
        nextEnd = Math.max(offset, nextStart + 1);
      }
      if (nextEnd <= nextStart) return false;
      const updated = buildTextPick(msg, ws, index, nextStart, nextEnd, current.intent);
      if (!updated) return false;
      commitPicks((prev) => {
        const rest = prev.filter((p) => p.key !== key);
        return applyTextHighlight(rest, updated, index);
      });
      setEditingKey(updated.key);
      return true;
    },
    [commitPicks, rowFor, sourceFor, store],
  );

  const handleTapOnContent = useCallback(
    (target: Element, x: number, y: number) => {
      const msgEl = target.closest(MESSAGE_ROW);
      if (!msgEl) return false;
      if (target.closest(INK_EXCLUDED_SELECTOR) || target.closest("summary")) return false;
      const msgId = rowMessageId(msgEl);
      const ws = sourceFor(msgEl);
      const msg = ws?.messages.find((m) => m.id === msgId);
      if (!ws || !msg) return false;

      if (editingKeyRef.current && adjustEdgeRef.current) {
        if (adjustEditedBoundary(msgEl, x, y, target)) return true;
      }

      const hit = hitTestPaintedInk(paintedHitsRef.current, x, y);
      if (hit) {
        setAdjustEdge(null);
        setEditingKey(hit.key);
        return true;
      }

      if (editingKeyRef.current) {
        setEditingKey(null);
        setAdjustEdge(null);
        return true;
      }

      const mediaTarget = resolveMediaPickTarget(target, msgEl);
      if (mediaTarget) {
        const item = buildBlockPick(msg, ws, mediaTarget, activeIntentRef.current);
        const existing = store.getSnapshot().annotations.find((p) => p.key === item.key);
        if (existing) {
          setEditingKey(existing.key);
          return true;
        }
        commitPicks((prev) => [...prev, item]);
        return true;
      }

      const index = buildTextIndex(msgEl);
      if (!index || !index.text.trim()) return false;
      const pt = resolveOffsetAtPoint(index, x, y);
      let range: { start: number; end: number } | null = null;
      if (pt) {
        range = wordRangeAt(index.text, pt.offset);
      } else {
        // Fallback when layout rects are unavailable (e.g. jsdom synthetic click).
        const resolved = resolvePickTarget(target, msgEl);
        const host = resolved?.element ?? target;
        const matchingRuns = index.runs.filter((r) => host.contains(r.node));
        if (matchingRuns.length > 0) {
          const first = matchingRuns[0];
          const last = matchingRuns[matchingRuns.length - 1];
          range = { start: first.start, end: last.end };
        }
      }
      if (!range || range.end <= range.start) return false;
      const blockPath = resolvePickTarget(target, msgEl)?.blockPath ?? null;
      const item = buildTextPick(
        msg,
        ws,
        index,
        range.start,
        range.end,
        activeIntentRef.current,
        blockPath,
      );
      if (!item) return false;
      commitPicks((prev) => applyTextHighlight(prev, item, index));
      return true;
    },
    [adjustEditedBoundary, commitPicks, sourceFor, store],
  );

  // Native touch + pointer gesture arbitration & selection suppression while pickMode is active.
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!pickMode || !container) return;

    let touchPhase: TouchPhase = "idle";
    let touchId: number | null = null;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartScrollTop = 0;
    let lastPaintScrollTop = 0;
    let isAutoScrolling = false;
    let touchTarget: Element | null = null;
    let touchMsgEl: Element | null = null;
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    let autoScrollRaf: number | null = null;
    let lastTouchX = 0;
    let lastTouchY = 0;
    let lastFrameTs = 0;

    const stopAutoScroll = () => {
      if (autoScrollRaf != null) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
    };
    const clearHoldTimer = () => {
      if (holdTimer != null) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    };

    const updateStrokeAt = (x: number, y: number) => {
      const live = liveStrokeRef.current;
      if (!live) return;
      const msgRect = live.msgEl.getBoundingClientRect();
      let offset: number | null = null;
      if (msgRect.height > 0 && y < msgRect.top) {
        offset = 0;
      } else if (msgRect.height > 0 && y > msgRect.bottom) {
        offset = live.index.text.length;
      } else {
        offset = resolveOffsetAtPoint(live.index, x, y)?.offset ?? null;
      }
      if (offset == null) return;
      const { start, end } = computeRange(live.index, live.anchorOffset, offset);
      live.headOffset = offset;
      live.start = start;
      live.end = end;
      const nextExcerpt = endpointExcerpt(live.index.text, offset);
      setLiveExcerpt((prev) => (prev === nextExcerpt ? prev : nextExcerpt));
      schedulePaint();
    };

    const runAutoScroll = (ts: number) => {
      if (!isPaintingRef.current || !liveStrokeRef.current) {
        autoScrollRaf = null;
        return;
      }
      const rect = container.getBoundingClientRect();
      const dt = lastFrameTs ? Math.min(0.05, (ts - lastFrameTs) / 1000) : 0.016;
      lastFrameTs = ts;
      let delta = 0;
      if (lastTouchY < rect.top + AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (rect.top + AUTOSCROLL_EDGE_PX - lastTouchY) / AUTOSCROLL_EDGE_PX,
        );
        delta = -AUTOSCROLL_MAX_PX_S * ratio * dt;
      } else if (lastTouchY > rect.bottom - AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (lastTouchY - (rect.bottom - AUTOSCROLL_EDGE_PX)) / AUTOSCROLL_EDGE_PX,
        );
        delta = AUTOSCROLL_MAX_PX_S * ratio * dt;
      }
      if (delta !== 0) {
        isAutoScrolling = true;
        container.scrollTop += delta;
        lastPaintScrollTop = container.scrollTop;
        isAutoScrolling = false;
        updateStrokeAt(lastTouchX, lastTouchY);
      }
      autoScrollRaf = requestAnimationFrame(runAutoScroll);
    };

    const startAutoScroll = () => {
      if (autoScrollRaf != null) return;
      lastFrameTs = 0;
      autoScrollRaf = requestAnimationFrame(runAutoScroll);
    };

    const beginLiveStroke = (msgEl: Element, x: number, y: number): boolean => {
      const index = buildTextIndex(msgEl);
      if (!index) return false;
      const pt = resolveOffsetAtPoint(index, x, y);
      if (!pt) return false;
      const word = wordRangeAt(index.text, pt.offset);
      const start = word ? word.start : pt.offset;
      const end = word ? word.end : Math.min(index.text.length, pt.offset + 1);
      liveStrokeRef.current = {
        messageId: index.messageId,
        msgEl,
        index,
        anchorOffset: pt.offset,
        headOffset: pt.offset,
        start,
        end,
        intent: activeIntentRef.current,
        snapWords: true,
      };
      isPaintingRef.current = true;
      setLiveExcerpt(endpointExcerpt(index.text, end));
      schedulePaint();
      return true;
    };

    const cancelTouch = () => {
      clearHoldTimer();
      stopAutoScroll();
      touchPhase = "cancelled";
      touchId = null;
      touchTarget = null;
      touchMsgEl = null;
      clearLiveStroke();
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        if (touchPhase !== "idle") cancelTouch();
        return;
      }
      const touch = e.changedTouches[0];
      if (!touch) return;
      const target = touch.target instanceof Element ? touch.target : null;
      const msgEl = isPickableDragTarget(target);
      if (!target || !msgEl) return;

      touchId = touch.identifier;
      touchPhase = "pending";
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      touchStartScrollTop = container.scrollTop;
      lastPaintScrollTop = container.scrollTop;
      lastTouchX = touch.clientX;
      lastTouchY = touch.clientY;
      touchTarget = target;
      touchMsgEl = msgEl;

      clearHoldTimer();
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (touchPhase !== "pending" || !touchMsgEl) return;
        if (beginLiveStroke(touchMsgEl, touchStartX, touchStartY)) {
          touchPhase = "armed";
          lastPaintScrollTop = container.scrollTop;
        }
      }, HOLD_ARM_MS);
    };

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === id) return list[i];
      }
      return null;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchId == null) return;
      const touch = findTouch(e.touches, touchId);
      if (!touch) return;
      lastTouchX = touch.clientX;
      lastTouchY = touch.clientY;
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);
      const dist = Math.hypot(dx, dy);

      if (touchPhase === "pending") {
        // Horizontal or diagonal slide paints immediately (0ms) so marker dragging feels native,
        // while straight vertical swipes hand off cleanly to 60fps native scrolling.
        if (absDx >= SLIDE_PAINT_DX_PX && absDx >= absDy * 0.7) {
          clearHoldTimer();
          if (e.cancelable) e.preventDefault();
          if (touchMsgEl && beginLiveStroke(touchMsgEl, touchStartX, touchStartY)) {
            touchPhase = "paint";
            lastPaintScrollTop = container.scrollTop;
            startAutoScroll();
            updateStrokeAt(touch.clientX, touch.clientY);
          } else {
            touchPhase = "scroll";
          }
          return;
        }
        if (absDy >= SCROLL_SLOP_PX && absDy > absDx * 1.35) {
          clearHoldTimer();
          touchPhase = "scroll";
        }
        return;
      }

      if (touchPhase === "armed") {
        if (
          !e.cancelable &&
          Math.abs(container.scrollTop - touchStartScrollTop) > NATIVE_SCROLL_ABORT_PX
        ) {
          cancelTouch();
          touchPhase = "scroll";
          return;
        }
        if (e.cancelable) e.preventDefault();
        if (dist >= PAINT_DRAG_PX) {
          touchPhase = "paint";
          lastPaintScrollTop = container.scrollTop;
          startAutoScroll();
          updateStrokeAt(touch.clientX, touch.clientY);
        }
        return;
      }

      if (touchPhase === "paint") {
        if (
          !e.cancelable &&
          !isAutoScrolling &&
          Math.abs(container.scrollTop - lastPaintScrollTop) > NATIVE_SCROLL_ABORT_PX
        ) {
          cancelTouch();
          return;
        }
        if (e.cancelable) e.preventDefault();
        lastPaintScrollTop = container.scrollTop;
        updateStrokeAt(touch.clientX, touch.clientY);
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (touchId == null) return;
      const touch = findTouch(e.changedTouches, touchId);
      if (!touch) return;
      clearHoldTimer();
      stopAutoScroll();
      const phase = touchPhase;
      const target = touchTarget;
      touchPhase = "idle";
      touchId = null;
      touchTarget = null;
      touchMsgEl = null;

      if (phase === "paint" || phase === "armed") {
        lastGestureHandledAtRef.current = Date.now();
        commitLiveStroke();
        return;
      }
      if (
        phase === "pending" &&
        target &&
        (target.closest(".message-content, .msg-images") ||
          hitTestPaintedInk(paintedHitsRef.current, touch.clientX, touch.clientY))
      ) {
        lastGestureHandledAtRef.current = Date.now();
        handleTapOnContent(target, touch.clientX, touch.clientY);
      }
    };

    // Desktop Pointer Events (mouse / pen; touch is arbitrated by touch listeners above).
    let pointerId: number | null = null;
    let pointerStartX = 0;
    let pointerStartY = 0;
    let pointerTarget: Element | null = null;
    let pointerMsgEl: Element | null = null;
    let pointerDragging = false;

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.button !== 0) return;
      const target = e.target instanceof Element ? e.target : null;
      const msgEl = isPickableDragTarget(target);
      if (!target || !msgEl) return;

      pointerId = e.pointerId;
      pointerStartX = e.clientX;
      pointerStartY = e.clientY;
      lastTouchX = e.clientX;
      lastTouchY = e.clientY;
      pointerTarget = target;
      pointerMsgEl = msgEl;
      pointerDragging = false;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (pointerId == null || e.pointerId !== pointerId) return;
      lastTouchX = e.clientX;
      lastTouchY = e.clientY;
      if (!pointerDragging) {
        if (Math.hypot(e.clientX - pointerStartX, e.clientY - pointerStartY) < PAINT_DRAG_PX) {
          return;
        }
        if (!pointerMsgEl || !beginLiveStroke(pointerMsgEl, pointerStartX, pointerStartY)) {
          pointerId = null;
          return;
        }
        pointerDragging = true;
        try {
          container.setPointerCapture?.(e.pointerId);
        } catch {}
        startAutoScroll();
      }
      e.preventDefault();
      updateStrokeAt(e.clientX, e.clientY);
    };

    const endPointer = (e: PointerEvent, commit: boolean) => {
      if (pointerId == null || e.pointerId !== pointerId) return;
      stopAutoScroll();
      const wasDragging = pointerDragging;
      const target = pointerTarget;
      pointerId = null;
      pointerTarget = null;
      pointerMsgEl = null;
      pointerDragging = false;
      try {
        if (container.hasPointerCapture?.(e.pointerId)) {
          container.releasePointerCapture(e.pointerId);
        }
      } catch {}

      if (wasDragging) {
        lastGestureHandledAtRef.current = Date.now();
        if (commit) commitLiveStroke();
        else clearLiveStroke();
      } else if (
        commit &&
        target &&
        (target.closest(".message-content, .msg-images") ||
          hitTestPaintedInk(paintedHitsRef.current, e.clientX, e.clientY))
      ) {
        lastGestureHandledAtRef.current = Date.now();
        handleTapOnContent(target, e.clientX, e.clientY);
      }
    };

    const onPointerUp = (e: PointerEvent) => endPointer(e, true);
    const onPointerCancel = (e: PointerEvent) => endPointer(e, false);

    const onClickCapture = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      if (target.closest(".step-header, .subagent-header, .banner-toggle, .history-hint")) return;
      const inContent = target.closest(".message-content, .msg-images");
      if (!inContent) {
        if (target.closest(".message-avatar-btn, .from-author")) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      // If pointerup/touchend didn't precede this click (e.g. keyboard or synthetic click), handle tap now.
      if (Date.now() - lastGestureHandledAtRef.current > 350) {
        handleTapOnContent(target, e.clientX, e.clientY);
      }
    };

    const preventNativeSelection = (e: Event) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".message-content, .msg-images")) e.preventDefault();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") cancelTouch();
    };

    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd, { passive: true });
    container.addEventListener("touchcancel", cancelTouch, { passive: true });
    container.addEventListener("pointerdown", onPointerDown);
    container.addEventListener("pointermove", onPointerMove);
    container.addEventListener("pointerup", onPointerUp);
    container.addEventListener("pointercancel", onPointerCancel);
    container.addEventListener("click", onClickCapture, true);
    container.addEventListener("selectstart", preventNativeSelection);
    container.addEventListener("contextmenu", preventNativeSelection);
    container.addEventListener("dragstart", preventNativeSelection);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      clearHoldTimer();
      stopAutoScroll();
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", cancelTouch);
      container.removeEventListener("pointerdown", onPointerDown);
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerup", onPointerUp);
      container.removeEventListener("pointercancel", onPointerCancel);
      container.removeEventListener("click", onClickCapture, true);
      container.removeEventListener("selectstart", preventNativeSelection);
      container.removeEventListener("contextmenu", preventNativeSelection);
      container.removeEventListener("dragstart", preventNativeSelection);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [
    pickMode,
    messagesContainerRef,
    isPaintingRef,
    schedulePaint,
    commitLiveStroke,
    clearLiveStroke,
    handleTapOnContent,
  ]);

  const handleUndo = useCallback(() => {
    const prev = undoStack.at(-1);
    if (!prev || !draftKey || store.getSnapshot().target?.key !== draftKey) return;
    store.attachAnnotations(draftKey, prev);
    setUndoStack(undoStack.slice(0, -1));
    setEditingKey(null);
    setAdjustEdge(null);
    if (prev.length === 0) setPickTrayOpen(false);
  }, [draftKey, store, undoStack]);

  useEffect(() => {
    if (!pickMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target;
      if (
        e.key !== "Escape" &&
        target instanceof HTMLElement &&
        (target.isContentEditable || target.matches("input, textarea, select"))
      )
        return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (boxArmedRef.current) {
          setBoxArmed(false);
        } else if (liveStrokeRef.current) {
          clearLiveStroke();
        } else if (adjustEdgeRef.current) {
          setAdjustEdge(null);
        } else if (editingKeyRef.current) {
          setEditingKey(null);
        } else if (pickTrayOpen) {
          setPickTrayOpen(false);
        } else {
          exitPickMode();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (
          target instanceof Element &&
          target.closest(
            'button, a[href], summary, [tabindex="0"], [role="button"], [role="menuitem"]',
          )
        )
          return;
        if (e.key === "1") setActiveIntent("ask");
        else if (e.key === "2") setActiveIntent("adopt");
        else if (e.key === "3") setActiveIntent("fix");
        else if (e.key.toLowerCase() === "b") {
          e.preventDefault();
          setEditingKey(null);
          setAdjustEdge(null);
          setPickTrayOpen(false);
          setBoxArmed((v) => !v);
        }
      }
    };
    // Capture phase ensures Pick/Box handles Escape before underlying overlays or popovers.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pickMode, pickTrayOpen, clearLiveStroke, exitPickMode, handleUndo]);

  const handleRecolorPick = useCallback(
    (key: string, intent: Intent) => {
      const item = store.getSnapshot().annotations.find((p) => p.key === key);
      if (!item) return;
      const msgEl = rowFor(item);
      const index = msgEl ? buildTextIndex(msgEl) : null;
      commitPicks((prev) => recolorPick(prev, key, intent, index));
    },
    [commitPicks, rowFor, store],
  );

  const handleRemoveDraftPick = useCallback(
    (key: string) => {
      commitPicks((prev) => {
        const remaining = prev.filter((p) => p.key !== key);
        if (!remaining.length) setPickTrayOpen(false);
        return remaining;
      });
      if (editingKeyRef.current === key) {
        setEditingKey(null);
        setAdjustEdge(null);
      }
    },
    [commitPicks],
  );

  const handleMoveDraftPick = useCallback(
    (index: number, delta: -1 | 1) => {
      commitPicks((prev) => movePick(prev, index, delta));
    },
    [commitPicks],
  );

  const handleClearDraftPicks = useCallback(() => {
    commitPicks(() => []);
    setEditingKey(null);
    setAdjustEdge(null);
    setPickTrayOpen(false);
  }, [commitPicks]);

  const handleExpandPickToBlock = useCallback(
    (key: string) => {
      const item = store.getSnapshot().annotations.find((p) => p.key === key);
      const ws = item?.sourceWsId && sources.current.get(item.sourceWsId);
      const msg = ws ? ws.messages.find((m) => m.id === item?.messageId) : undefined;
      if (!item || !ws || !msg || !item.blockPath) return;
      const msgEl = rowFor(item);
      if (!msgEl) return;
      const target = resolveDomPath(msgEl, item.blockPath);
      if (!target) return;
      const resolved = resolvePickTarget(target, msgEl);
      if (!resolved) return;
      const expanded = buildBlockPick(msg, ws, resolved, item.intent);
      commitPicks((prev) => {
        const filtered = prev.filter((p) => p.key !== key && p.key !== expanded.key);
        const idx = prev.findIndex((p) => p.key === key);
        const next = [...filtered];
        next.splice(Math.max(0, Math.min(idx, next.length)), 0, expanded);
        return next;
      });
      if (editingKeyRef.current === key) setEditingKey(expanded.key);
    },
    [commitPicks, rowFor, store],
  );

  const handleExpandPickToWhole = useCallback(
    (key: string) => {
      const item = store.getSnapshot().annotations.find((p) => p.key === key);
      const ws = item?.sourceWsId && sources.current.get(item.sourceWsId);
      const msg = ws ? ws.messages.find((m) => m.id === item?.messageId) : undefined;
      if (!item || !ws || !msg) return;
      const whole = buildWholeMessagePick(msg, ws, item.intent);
      commitPicks((prev) => {
        const idx = prev.findIndex((p) => p.key === key);
        const filtered = prev.filter((p) => p.key !== key && p.key !== whole.key);
        const next = [...filtered];
        next.splice(Math.max(0, Math.min(idx, next.length)), 0, whole);
        return next;
      });
      if (editingKeyRef.current === key) setEditingKey(whole.key);
    },
    [commitPicks, store],
  );

  const handleJumpToPick = useCallback(
    (pick: PickItem) => {
      const ws = pick.sourceWsId ? sources.current.get(pick.sourceWsId) : undefined;
      if (ws?.aside && onJumpToAside) {
        onJumpToAside({
          rootWorkspaceId: ws.aside.parentWorkspaceId,
          messageId: ws.aside.anchorMessageId,
          asideId: ws.id,
          asideMessageId: pick.messageId,
        });
      } else {
        rowFor(pick)?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      setEditingKey(pick.key);
      setPickTrayOpen(false);
    },
    [onJumpToAside, rowFor],
  );

  const toggleBoxArmed = useCallback(() => {
    setEditingKey(null);
    setAdjustEdge(null);
    setPickTrayOpen(false);
    setBoxArmed((v) => !v);
  }, []);

  const handleCaptureBox = useCallback(
    async (box: ViewportRect) => {
      const appRoot = document.querySelector(".app") ?? document.body;
      const epoch = generation.current;
      const item = await capturePageRegion(
        box,
        appRoot,
        activeIntentRef.current,
        activeWs.agents,
        activeWs.messages,
        activeWs.id,
        asides,
      );
      if (!item || epoch !== generation.current) return;
      commitPicks((prev) => [...prev, item]);
    },
    [activeWs, asides, commitPicks],
  );

  const editingPick = editingKey ? (annotations.find((p) => p.key === editingKey) ?? null) : null;

  return {
    pickMode,
    activeIntent,
    setActiveIntent,
    boxArmed,
    setBoxArmed,
    toggleBoxArmed,
    handleCaptureBox,
    editingKey,
    editingPick,
    setEditingKey,
    adjustEdge,
    setAdjustEdge,
    liveExcerpt,
    canUndo: undoStack.length > 0,
    handleUndo,
    pickTrayOpen,
    setPickTrayOpen,
    isPaintingRef,
    enterPickMode,
    enterBoxMode,
    exitPickMode,
    handleRecolorPick,
    handleRemoveDraftPick,
    handleMoveDraftPick,
    handleClearDraftPicks,
    handleExpandPickToBlock,
    handleExpandPickToWhole,
    handleJumpToPick,
  };
}
