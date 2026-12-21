import type { KeyboardEvent, RefObject } from "react";
import type { Message } from "../domain/client";
import { CHAT_AGGREGATE_CAP, MAX_MD_BLOCK_CHARS, planSource } from "../ui/planSource";
import { rememberReadingPosition, type ReadingPosition } from "./readingAnchor";

// Leave room inside the 45-row DOM budget for focus, a selection's endpoints,
// and the synthetic Starting row attached to a pending input.
export const WINDOW_ROWS = 40;
export const WINDOW_OVERSCAN = 360;

export interface TranscriptRange {
  start: number;
  end: number;
}

export interface TranscriptGeometry {
  ids: string[];
  offsets: number[];
  indexById: Map<string, number>;
}

export interface WindowRestore {
  workspaceId: string;
  position: ReadingPosition;
  backfill: boolean;
}

export type WindowAnchor = { id?: string; offset?: number };

export const sameKey = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

const plannedLengths = new WeakMap<Message, number>();

function estimatedContentLength(msg: Message): number {
  if (msg.content.length <= MAX_MD_BLOCK_CHARS) return msg.content.length;
  let length = plannedLengths.get(msg);
  if (length === undefined) {
    length = planSource(msg.content, { aggregateCap: CHAT_AGGREGATE_CAP }).text.length;
    plannedLengths.set(msg, length);
  }
  return length;
}

export function transcriptGeometry(
  messages: readonly Message[],
  width: number,
  measured: WeakMap<Message, { width: number; height: number }>,
  mounted?: ReadonlyMap<string, Message>,
): TranscriptGeometry {
  const ids: string[] = [];
  const offsets = [0];
  const indexById = new Map<string, number>();
  const columns = Math.max(24, Math.floor((width - 76) / 8));
  for (const [i, msg] of messages.entries()) {
    const id = `msg-${msg.id}`;
    ids.push(id);
    indexById.set(id, i);
    // A mounted row keeps its last layout until the new revision commits.
    // Unmounted revisions only reuse measurements of the same object.
    const previous = mounted?.get(id);
    const cached = measured.get(msg) ?? (previous && measured.get(previous));
    const height =
      cached?.width === width
        ? cached.height
        : 42 +
          Math.ceil(estimatedContentLength(msg) / columns) * 18 +
          Math.min(msg.events?.length ?? 0, 12) * 8 +
          (msg.images?.length ? 180 : 0);
    offsets.push(offsets[i] + height);
  }
  return { ids, offsets, indexById };
}

export function rowAt(offsets: readonly number[], top: number): number {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  while (low < high) {
    const i = (low + high) >>> 1;
    if (offsets[i + 1] <= top) low = i + 1;
    else high = i;
  }
  return low;
}

export function transcriptRange(
  offsets: number[],
  height: number,
  anchor?: number,
  offset = 0,
): TranscriptRange {
  const count = offsets.length - 1;
  if (count <= WINDOW_ROWS) return { start: 0, end: count };
  if (anchor === undefined) {
    const top = offsets[count] - height - 2 * WINDOW_OVERSCAN;
    return { start: Math.max(rowAt(offsets, top), count - WINDOW_ROWS), end: count };
  }
  // Reading offsets are row top minus viewport top. An estimate or a resize
  // can put that point outside the row; keep the anchor mounted either way.
  const top = Math.min(offsets[anchor + 1], Math.max(offsets[anchor], offsets[anchor] - offset));
  const visibleEnd = rowAt(offsets, top + height) + 1;
  const start = Math.min(
    anchor,
    Math.max(rowAt(offsets, top - 2 * WINDOW_OVERSCAN), anchor - 15, visibleEnd - WINDOW_ROWS),
  );
  return {
    start,
    end: Math.min(start + WINDOW_ROWS, rowAt(offsets, top + height + 2 * WINDOW_OVERSCAN) + 1),
  };
}

export function selectWindowAnchor(
  indexById: ReadonlyMap<string, number>,
  jumpId: string | undefined,
  prepend: WindowAnchor | undefined,
  request: WindowAnchor | null,
  restoring: boolean,
  saved: { following: boolean; id?: string; offset?: number } | undefined,
): WindowAnchor | undefined {
  if (jumpId && indexById.has(jumpId)) return { id: jumpId, offset: 0 };
  if (prepend?.id && indexById.has(prepend.id)) return prepend;
  if (restoring && request && (request.id === undefined || indexById.has(request.id)))
    return request;
  return saved?.following === false ? saved : undefined;
}

function heldRows(el: HTMLElement): string[] {
  const row = (n: Node | null | undefined) => {
    const r = (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>(
      "[data-transcript-row]",
    );
    return r && el.contains(r) ? r.dataset.transcriptRow : undefined;
  };
  const sel = window.getSelection();
  const nodes = [
    document.activeElement,
    el.querySelector("[data-search-target]"),
    ...(!sel?.isCollapsed ? [sel?.anchorNode, sel?.focusNode] : []),
  ];
  return [...new Set(nodes.map(row).filter((id): id is string => !!id))];
}

function tabStops(row: HTMLElement): HTMLElement[] {
  return [
    ...row.querySelectorAll<HTMLElement>(
      'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]',
    ),
  ].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);
}

// Owns mounted row selection, measured heights, spacer tracking, and Tab across spacers.
export class TranscriptWindow {
  readonly contentRef: RefObject<HTMLDivElement | null> = { current: null };
  geometry: TranscriptGeometry = { ids: [], offsets: [0], indexById: new Map() };
  range: TranscriptRange = { start: 0, end: 0 };
  indices: number[] = [];
  rev = 0;

  private readonly measured = new WeakMap<Message, { width: number; height: number }>();
  private box = { width: 800, height: 720 };
  private observedBox = this.box;
  private committedWidth = this.box.width;
  private request: { workspaceId: string; id?: string; offset?: number } | null = null;
  private pendingRestore: WindowRestore | null = null;
  private keyboard: { workspaceId: string; id: string; backwards: boolean } | null = null;
  private mounted = {
    workspaceId: undefined as string | undefined,
    byId: new Map<string, Message>(),
  };
  private observedRows = new Set<Element>();
  private geoKey: readonly unknown[] = [];
  private winKey: readonly unknown[] = [];

  constructor(private readonly scrollerRef: RefObject<HTMLDivElement | null>) {}

  reflowing(): boolean {
    const w = this.contentRef.current?.clientWidth;
    return !!w && w !== this.committedWidth;
  }

  select(
    wsId: string | undefined,
    msgs: readonly Message[],
    jumpId: string | undefined,
    prepend: WindowAnchor | undefined,
    saved: ReadingPosition | undefined,
  ): void {
    const gKey = [msgs, this.box.width, this.request, wsId];
    if (!sameKey(gKey, this.geoKey)) {
      this.geoKey = gKey;
      const prev = this.mounted.workspaceId === wsId ? this.mounted.byId : undefined;
      this.geometry = transcriptGeometry(msgs, this.box.width, this.measured, prev);
    }
    const wKey = [this.geometry, wsId, msgs[0]?.id, this.box.height, jumpId, this.request];
    if (!sameKey(wKey, this.winKey)) {
      this.winKey = wKey;
      const { indexById, offsets } = this.geometry;
      const restoring =
        this.pendingRestore?.workspaceId === wsId || this.keyboard?.workspaceId === wsId;
      const req = this.request?.workspaceId === wsId ? this.request : null;
      const anchor = selectWindowAnchor(indexById, jumpId, prepend, req, restoring, saved);
      this.range = transcriptRange(
        offsets,
        this.box.height,
        indexById.get(anchor?.id ?? ""),
        anchor?.offset,
      );
      const set = new Set<number>();
      for (let i = this.range.start; i < this.range.end; i++) set.add(i);
      // A stream update can move the window without a new scroll request.
      const host = this.scrollerRef.current;
      if (host && this.mounted.workspaceId === wsId) {
        for (const id of heldRows(host)) {
          const i = indexById.get(id);
          if (i !== undefined) set.add(i);
        }
      }
      this.indices = [...set].sort((a, b) => a - b);
    }
    this.committedWidth = this.box.width;
  }

  moveTo(wsId: string | undefined, position: ReadingPosition, backfill = false): void {
    if (!wsId) return;
    this.pendingRestore = { workspaceId: wsId, position, backfill };
    this.request = {
      workspaceId: wsId,
      ...(!position.following && { id: position.id, offset: position.offset }),
    };
    this.rev++;
  }

  consumeRestore(wsId: string): WindowRestore | null {
    const pending = this.pendingRestore?.workspaceId === wsId ? this.pendingRestore : null;
    if (pending) this.pendingRestore = null;
    return pending;
  }

  clearRestore(): void {
    this.pendingRestore = null;
  }

  resetRowObserver(): void {
    this.observedRows.clear();
  }

  measureRows(): void {
    const list = this.contentRef.current;
    const width = list?.clientWidth;
    if (!list || !width) return;
    for (const row of list.querySelectorAll<HTMLElement>("[data-transcript-row]")) {
      const msg = this.mounted.byId.get(row.dataset.transcriptRow ?? "");
      const height = row.getBoundingClientRect().height;
      if (msg && height > 0) this.measured.set(msg, { width, height });
    }
  }

  syncMounted(wsId: string | undefined, msgs: readonly Message[], observer?: ResizeObserver): void {
    const byId = new Map<string, Message>();
    for (const i of this.indices) byId.set(this.geometry.ids[i], msgs[i]);
    this.mounted = { workspaceId: wsId, byId };
    const list = this.contentRef.current;
    if (observer && list) {
      const live = new Set(list.querySelectorAll("[data-transcript-row]"));
      for (const r of this.observedRows) if (!live.has(r)) observer.unobserve(r);
      for (const r of live) if (!this.observedRows.has(r)) observer.observe(r);
      this.observedRows = live;
    }
    this.measureRows();
    const move = this.keyboard;
    if (!move || move.workspaceId !== wsId) return;
    this.keyboard = null;
    const start = this.geometry.indexById.get(move.id);
    if (start === undefined) return;
    const step = move.backwards ? -1 : 1;
    for (let i = start; i >= this.range.start && i < this.range.end; i += step) {
      const row = document
        .getElementById(this.geometry.ids[i])
        ?.closest<HTMLElement>("[data-transcript-row]");
      const focus = row && tabStops(row).at(move.backwards ? -1 : 0);
      if (focus) return focus.focus();
    }
    // A run of system/text-only rows still has a reading location for the next Tab.
    document.getElementById(move.id)?.focus();
  }

  observeResize(
    host: HTMLElement,
    list: HTMLElement,
    entries: ResizeObserverEntry[],
    wsId: string | undefined,
    msgs: readonly Message[],
    saved: ReadingPosition | undefined,
  ): void {
    const width = list.clientWidth;
    const height = host.clientHeight;
    if (
      width > 0 &&
      height > 0 &&
      (this.observedBox.width !== width || this.observedBox.height !== height)
    ) {
      const widthChanged = this.observedBox.width !== width;
      this.observedBox = { width, height };
      if (wsId && (msgs.length > WINDOW_ROWS || widthChanged))
        this.moveTo(wsId, saved ?? { following: true });
      this.measureRows();
      this.box = { width, height };
      this.rev++;
      return;
    }
    for (const e of entries) {
      if (!(e.target instanceof HTMLElement) || !list.contains(e.target)) continue;
      const msg = this.mounted.byId.get(e.target.dataset.transcriptRow ?? "");
      const h = e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height;
      if (msg && width > 0 && h > 0) this.measured.set(msg, { width, height: h });
    }
    if (wsId) this.track(host, wsId, msgs, saved?.following ?? true);
  }

  track(
    el: HTMLElement,
    wsId: string | undefined,
    msgs: readonly Message[],
    following: boolean,
    backfill = false,
  ): boolean {
    const { start, end } = this.range;
    if (
      !el.clientHeight ||
      this.pendingRestore?.workspaceId === wsId ||
      start === end ||
      (start === 0 && end === msgs.length)
    )
      return false;
    const first = this.contentRef.current?.querySelector<HTMLElement>("[data-window-first]");
    const last = this.contentRef.current?.querySelector<HTMLElement>("[data-window-last]");
    if (!first || !last) return false;
    const view = el.getBoundingClientRect();
    const firstTop = first.getBoundingClientRect().top;
    const lastBottom = last.getBoundingClientRect().bottom;
    const nearStart = start > 0 && view.top < firstTop + WINDOW_OVERSCAN / 2;
    const nearEnd = end < msgs.length && view.bottom > lastBottom - WINDOW_OVERSCAN / 2;
    if (!nearStart && !nearEnd) return false;
    // ResizeObserver may not have delivered the latest layout yet.
    this.measureRows();
    const { offsets } = transcriptGeometry(msgs, this.committedWidth, this.measured);
    const { ids, offsets: prevOffsets, indexById } = this.geometry;
    const h = this.box.height;
    if (following) {
      const next = transcriptRange(offsets, h);
      if (next.start >= start && next.end <= end) return false;
      this.moveTo(wsId, { following: true });
      return true;
    }
    const at = (y: number, off: number[]): ReadingPosition => {
      const i = rowAt(off, y);
      return { following: false, id: ids[i], offset: off[i] - y, top: el.scrollTop };
    };
    let pos = rememberReadingPosition(el, false);
    // A scrollbar drag can land entirely in a spacer. Resolve against the spacer's geometry.
    if (start > 0 && view.bottom <= firstTop)
      pos = at(prevOffsets[start] + view.top - firstTop, prevOffsets);
    else if (end < msgs.length && view.top >= lastBottom)
      pos = at(prevOffsets[end] + view.top - lastBottom, prevOffsets);
    const advances = (c: ReadingPosition) => {
      const anchor = !c.following && c.id ? indexById.get(c.id) : undefined;
      if (anchor === undefined || c.following) return false;
      const next = transcriptRange(offsets, h, anchor, c.offset);
      return (nearStart && next.start < start) || (nearEnd && next.end > end);
    };
    if (!advances(pos)) {
      // Fall back to the window DOM boundary when a spacer shows despite held rows.
      if (
        !(start > 0 && firstTop - view.top > 1) &&
        !(end < msgs.length && view.bottom - lastBottom > 1)
      )
        return false;
      pos = at(offsets[start] + view.top - firstTop, offsets);
      if (!advances(pos)) return false;
    }
    this.moveTo(wsId, pos, backfill);
    return true;
  }

  tabAcrossWindow(
    event: KeyboardEvent<HTMLDivElement>,
    wsId: string | undefined,
    msgs: readonly Message[],
  ): void {
    if (!wsId || event.key !== "Tab" || event.defaultPrevented) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const el = this.scrollerRef.current;
    const focus = document.activeElement;
    if (!el || !focus || !el.contains(focus)) return;
    const row = focus.closest<HTMLElement>("[data-transcript-row]");
    const index = this.geometry.indexById.get(row?.dataset.transcriptRow ?? "");
    if (!row || index === undefined) return;
    const backwards = event.shiftKey;
    const dir = backwards ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    if (tabStops(row).some((stop) => Boolean(focus.compareDocumentPosition(stop) & dir))) return;
    const step = backwards ? -1 : 1;
    const mounted = new Set(this.indices);
    for (let i = index + step; i >= 0 && i < msgs.length; i += step) {
      const id = this.geometry.ids[i];
      if (!mounted.has(i)) {
        // At a spacer, mount the next rows before transferring focus so Tab doesn't jump to the composer.
        event.preventDefault();
        this.keyboard = { workspaceId: wsId, id, backwards };
        this.request = { workspaceId: wsId, id };
        this.rev++;
        return;
      }
      const target = document.getElementById(id)?.closest<HTMLElement>("[data-transcript-row]");
      if (target && tabStops(target).length > 0) return;
    }
  }
}
