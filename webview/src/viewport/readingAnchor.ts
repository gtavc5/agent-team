export type ReadingPosition =
  | { following: true }
  | { following: false; id?: string; offset: number; top: number; timestamp?: number };

export interface PrependAnchor {
  wsId: string;
  firstId: string;
  height: number;
  top: number;
  position: ReadingPosition;
}

export function rememberReadingPosition(el: HTMLElement, following: boolean): ReadingPosition {
  if (following) return { following: true };
  const top = el.getBoundingClientRect().top;
  const items = el.querySelectorAll<HTMLElement>(
    ".message[id], .system-message[id], .message-render-error[id]",
  );
  // Rows are stacked in DOM order. Do not measure every row on scroll.
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (items[mid].getBoundingClientRect().bottom > top) high = mid;
    else low = mid + 1;
  }
  const item = items[low];
  return item
    ? {
        following: false,
        id: item.id,
        offset: item.getBoundingClientRect().top - top,
        top: el.scrollTop,
      }
    : { following: false, offset: 0, top: el.scrollTop };
}

export function readingAnchorElement(el: HTMLElement, id?: string): HTMLElement | undefined {
  const item = id && document.getElementById(id);
  return item && el.contains(item) ? item : undefined;
}

export function restoreReadingPosition(el: HTMLElement, position: ReadingPosition): void {
  if (position.following) {
    el.scrollTop = el.scrollHeight;
    return;
  }
  const item = readingAnchorElement(el, position.id);
  if (!item) {
    el.scrollTop = position.top;
    return;
  }
  const row = item.getBoundingClientRect();
  // Reflow can shorten the row past its old in-row offset. Stop at its
  // end rather than skipping unread messages or landing in a spacer.
  el.scrollTop += row.top - el.getBoundingClientRect().top - Math.max(position.offset, -row.height);
}

export const TAIL_DETACH_DISTANCE = 150;

// Upward or far-off-bottom motion releases following; reaching bottom reattaches unless trimming slack.
export function scrollFollowsTail(
  following: boolean,
  scrollTop: number,
  lastTop: number,
  distFromBottom: number,
  atBottom: boolean,
  hadSlack: boolean,
): boolean {
  const upward = scrollTop < lastTop;
  if (!(hadSlack && upward) && atBottom) return true;
  return scrollTop !== lastTop && (upward || distFromBottom > TAIL_DETACH_DISTANCE)
    ? false
    : following;
}

export type ResizeAction = "reattach-bottom" | "pin-bottom" | "restore-anchor" | "none";

export function classifyResizeAction(
  following: boolean,
  hadSlack: boolean,
  slackPending: boolean,
  prevH: number,
  nextH: number,
  prevRange: number,
  nextRange: number,
  scrollTop: number,
  lastTop: number,
): ResizeAction {
  const gap = nextRange - scrollTop;
  // A collapse or taller viewport can reach the end without a scroll event.
  // Never reattach a historical reader because content grew.
  if (!hadSlack && !following && nextRange < prevRange && gap <= 8) return "reattach-bottom";
  // Composer growth takes room from below: stay at bottom without chasing 1px jitter.
  if (following && nextH < prevH && nextRange + nextH - scrollTop - prevH <= 8 && gap > 1)
    return "pin-bottom";
  // Safari may not anchor a row when a deferred detail, font, or spacer above it changes height.
  if (!following && !slackPending && Math.abs(scrollTop - lastTop) < 1) return "restore-anchor";
  return "none";
}
