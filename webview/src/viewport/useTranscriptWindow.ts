import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { Message } from "../state/useServer";
import { rememberReadingPosition, type ReadingPosition } from "./readingAnchor";
import {
  rowAt,
  transcriptGeometry,
  transcriptRange,
  WINDOW_OVERSCAN,
  WINDOW_ROWS,
} from "./transcriptWindow";

const EMPTY_MESSAGES: Message[] = [];

type Request = { workspaceId: string; id?: string; offset?: number };
export interface WindowRestore {
  workspaceId: string;
  position: ReadingPosition;
  backfill: boolean;
}

function heldRows(el: HTMLElement): string[] {
  const row = (node: Node | null | undefined) => {
    const element = node instanceof Element ? node : node?.parentElement;
    const result = element?.closest<HTMLElement>("[data-transcript-row]");
    return result && el.contains(result) ? result.dataset.transcriptRow : undefined;
  };
  const selection = window.getSelection();
  return [
    ...new Set(
      [
        row(document.activeElement),
        ...(!selection?.isCollapsed ? [row(selection?.anchorNode), row(selection?.focusNode)] : []),
      ].filter((id): id is string => !!id),
    ),
  ];
}

function tabStops(row: HTMLElement): HTMLElement[] {
  return [
    ...row.querySelectorAll<HTMLElement>(
      'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]',
    ),
  ].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);
}

export function useTranscriptWindow({
  workspaceId,
  messages: supplied,
  getReadingPosition,
  prependAnchor,
  jumpId,
  scroller,
  onRowsResize,
}: {
  workspaceId: string | undefined;
  messages: Message[] | undefined;
  getReadingPosition: (workspaceId: string) => ReadingPosition | undefined;
  prependAnchor: Extract<ReadingPosition, { following: false }> | undefined;
  jumpId: string | undefined;
  scroller: RefObject<HTMLDivElement | null>;
  onRowsResize: () => void;
}) {
  const messages = supplied ?? EMPTY_MESSAGES;
  const measured = useRef(new WeakMap<Message, { width: number; height: number }>());
  const [box, setBox] = useState({ width: 800, height: 720 });
  const observedBox = useRef(box);
  const [request, setRequest] = useState<Request | null>(null);
  if (request && request.workspaceId !== workspaceId) setRequest(null);
  const pendingRestore = useRef<WindowRestore | null>(null);
  const keyboard = useRef<{ workspaceId: string; id: string; backwards: boolean } | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const mounted = useRef<{ workspaceId: string | undefined; byId: Map<string, Message> }>({
    workspaceId: undefined,
    byId: new Map(),
  });
  const geometry = useMemo(
    () =>
      transcriptGeometry(
        messages,
        box.width,
        measured.current,
        mounted.current.workspaceId === workspaceId ? mounted.current.byId : undefined,
      ),
    // Refresh geometry for a requested window without rendering on every resize.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, box.width, request, workspaceId],
  );
  const current = request?.workspaceId === workspaceId ? request : null;
  const range = useMemo(() => {
    const saved = workspaceId ? getReadingPosition(workspaceId) : undefined;
    const restoring =
      pendingRestore.current?.workspaceId === workspaceId ||
      keyboard.current?.workspaceId === workspaceId;
    const anchor =
      jumpId && geometry.indexById.has(jumpId)
        ? { id: jumpId, offset: 0 }
        : prependAnchor?.id && geometry.indexById.has(prependAnchor.id)
          ? prependAnchor
          : restoring && current && (current.id === undefined || geometry.indexById.has(current.id))
            ? current
            : saved?.following === false
              ? saved
              : undefined;
    return transcriptRange(
      geometry.offsets,
      box.height,
      geometry.indexById.get(anchor?.id ?? ""),
      anchor?.offset,
    );
  }, [geometry, box.height, workspaceId, getReadingPosition, jumpId, prependAnchor, current]);
  const indices = useMemo(() => {
    const result = new Set<number>();
    for (let i = range.start; i < range.end; i++) result.add(i);
    // A stream update can move the window without a new scroll request.
    const host = scroller.current;
    const held = host && mounted.current.workspaceId === workspaceId ? heldRows(host) : [];
    for (const id of held) {
      const index = geometry.indexById.get(id);
      if (index !== undefined) result.add(index);
    }
    return [...result].sort((a, b) => a - b);
  }, [geometry.indexById, range.start, range.end, scroller, workspaceId]);
  const windowed = messages.length > WINDOW_ROWS;
  const reflowing = useCallback(() => {
    const list = content.current;
    return windowed && !!list && list.clientWidth !== box.width;
  }, [box.width, windowed]);
  const measureRows = useCallback(() => {
    const list = content.current;
    if (!list?.clientWidth) return;
    const width = list.clientWidth;
    for (const row of list.querySelectorAll<HTMLElement>("[data-transcript-row]")) {
      const msg = mounted.current.byId.get(row.dataset.transcriptRow ?? "");
      const height = row.getBoundingClientRect().height;
      if (msg && height > 0) measured.current.set(msg, { width, height });
    }
  }, []);
  useLayoutEffect(() => {
    const byId = new Map<string, Message>();
    for (const index of indices) byId.set(geometry.ids[index], messages[index]);
    mounted.current = { workspaceId, byId };
    measureRows();
  }, [geometry.ids, indices, messages, workspaceId, measureRows]);

  const moveTo = useCallback(
    (position: ReadingPosition, backfill = false) => {
      if (!workspaceId) return;
      pendingRestore.current = { workspaceId, position, backfill };
      setRequest({
        workspaceId,
        ...(!position.following && { id: position.id, offset: position.offset }),
      });
    },
    [setRequest, workspaceId],
  );

  const checkAfterResize = useRef<(el: HTMLElement) => void>(() => {});
  useLayoutEffect(() => {
    const list = content.current;
    const host = scroller.current;
    if (!list || !host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      onRowsResize();
      const width = list.clientWidth;
      const height = host.clientHeight;
      const previous = observedBox.current;
      if (width > 0 && height > 0 && (previous.width !== width || previous.height !== height)) {
        observedBox.current = { width, height };
        if (workspaceId && messages.length > WINDOW_ROWS) {
          // A size change can reflow rows or move either end of the window.
          // Carry the latest reading position into the spacer commit.
          moveTo(getReadingPosition(workspaceId) ?? { following: true });
        }
        measureRows();
        setBox({ width, height });
        return;
      }
      for (const entry of entries) {
        if (!(entry.target instanceof HTMLElement) || !list.contains(entry.target)) continue;
        const msg = mounted.current.byId.get(entry.target.dataset.transcriptRow ?? "");
        const rowHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        if (msg && width > 0 && rowHeight > 0)
          measured.current.set(msg, { width, height: rowHeight });
      }
      checkAfterResize.current(host);
    });
    observer.observe(host);
    for (const row of list.querySelectorAll("[data-transcript-row]")) observer.observe(row);
    return () => observer.disconnect();
  }, [
    workspaceId,
    scroller,
    indices,
    messages.length,
    getReadingPosition,
    measureRows,
    moveTo,
    onRowsResize,
  ]);

  function track(el: HTMLElement, following: boolean, backfill = false): boolean {
    const { start, end } = range;
    if (
      el.clientHeight === 0 ||
      pendingRestore.current?.workspaceId === workspaceId ||
      start === end ||
      (start === 0 && end === messages.length)
    )
      return false;
    const first = content.current?.querySelector<HTMLElement>("[data-window-first]");
    const last = content.current?.querySelector<HTMLElement>("[data-window-last]");
    if (!first || !last) return false;
    const view = el.getBoundingClientRect();
    const firstTop = first.getBoundingClientRect().top;
    const lastBottom = last.getBoundingClientRect().bottom;
    const nearStart = start > 0 && view.top < firstTop + WINDOW_OVERSCAN / 2;
    const nearEnd = end < messages.length && view.bottom > lastBottom - WINDOW_OVERSCAN / 2;
    if (!nearStart && !nearEnd) return false;
    // ResizeObserver may not have delivered the latest layout yet.
    measureRows();
    const { offsets } = transcriptGeometry(messages, box.width, measured.current);
    if (following) {
      const next = transcriptRange(offsets, box.height);
      if (next.start >= start && next.end <= end) return false;
      moveTo({ following: true });
      return true;
    }
    const positionAt = (virtualTop: number, rowOffsets: number[]): ReadingPosition => {
      const index = rowAt(rowOffsets, virtualTop);
      return {
        following: false,
        id: geometry.ids[index],
        offset: rowOffsets[index] - virtualTop,
        top: el.scrollTop,
      };
    };
    let position = rememberReadingPosition(el, false);
    // A scrollbar drag can land entirely in a spacer. Resolve it against
    // the geometry that produced the spacer, before re-estimating it.
    if (start > 0 && view.bottom <= firstTop) {
      position = positionAt(geometry.offsets[start] + view.top - firstTop, geometry.offsets);
    } else if (end < messages.length && view.top >= lastBottom) {
      position = positionAt(geometry.offsets[end] + view.top - lastBottom, geometry.offsets);
    }
    const advances = (position: ReadingPosition) => {
      if (position.following || !position.id) return false;
      const anchor = geometry.indexById.get(position.id);
      if (anchor === undefined) return false;
      const next = transcriptRange(offsets, box.height, anchor, position.offset);
      return (nearStart && next.start < start) || (nearEnd && next.end > end);
    };
    if (!advances(position)) {
      // A message's anchor can differ from its row wrapper, and held rows
      // can sit outside the main window. Use the contiguous window's DOM
      // boundary when a spacer is visible despite the first calculation.
      if (
        !(start > 0 && firstTop - view.top > 1) &&
        !(end < messages.length && view.bottom - lastBottom > 1)
      )
        return false;
      position = positionAt(offsets[start] + view.top - firstTop, offsets);
      if (!advances(position)) return false;
    }
    moveTo(position, backfill);
    return true;
  }

  useLayoutEffect(() => {
    checkAfterResize.current = (el) => {
      if (workspaceId) track(el, getReadingPosition(workspaceId)?.following ?? true);
    };
  });

  function tabAcrossWindow(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.key !== "Tab" ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !workspaceId
    )
      return;
    const el = scroller.current;
    const focus = document.activeElement;
    if (!el || !focus || !el.contains(focus)) return;
    const row = focus.closest<HTMLElement>("[data-transcript-row]");
    const index = geometry.indexById.get(row?.dataset.transcriptRow ?? "");
    if (!row || index === undefined) return;
    const backwards = event.shiftKey;
    const direction = backwards
      ? Node.DOCUMENT_POSITION_PRECEDING
      : Node.DOCUMENT_POSITION_FOLLOWING;
    if (tabStops(row).some((stop) => Boolean(focus.compareDocumentPosition(stop) & direction)))
      return;
    const step = backwards ? -1 : 1;
    const mounted = new Set(indices);
    for (let i = index + step; i >= 0 && i < messages.length; i += step) {
      const id = geometry.ids[i];
      if (!mounted.has(i)) {
        // Native Tab handles visible controls. At a spacer, mount the next
        // rows before transferring focus so a keyboard reader doesn't skip
        // straight from a partially mounted transcript into the composer.
        event.preventDefault();
        keyboard.current = { workspaceId, id, backwards };
        setRequest({ workspaceId, id });
        return;
      }
      const target = document.getElementById(id)?.closest<HTMLElement>("[data-transcript-row]");
      if (target && tabStops(target).length > 0) return;
    }
  }

  useLayoutEffect(() => {
    const move = keyboard.current;
    if (!move || move.workspaceId !== workspaceId) return;
    keyboard.current = null;
    const start = geometry.indexById.get(move.id);
    if (start === undefined) return;
    const step = move.backwards ? -1 : 1;
    for (let i = start; i >= range.start && i < range.end; i += step) {
      const row = document
        .getElementById(geometry.ids[i])
        ?.closest<HTMLElement>("[data-transcript-row]");
      const focus = row && tabStops(row).at(move.backwards ? -1 : 0);
      if (focus) {
        focus.focus();
        return;
      }
    }
    // A run of system/text-only rows still has a reading location, from
    // which the next Tab can enter the next mounted controls.
    document.getElementById(move.id)?.focus();
  }, [geometry, range.start, range.end, workspaceId]);

  return {
    content,
    geometry,
    indices,
    range,
    pendingRestore,
    reflowing,
    moveTo,
    track,
    tabAcrossWindow,
  };
}
