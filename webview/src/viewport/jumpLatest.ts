import { TAIL_DETACH_DISTANCE } from "./readingAnchor";

export interface ViewportRect {
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export function isMessageRectVisible(
  scrollerRect: ViewportRect,
  messageRect: ViewportRect,
): boolean {
  if (scrollerRect.height <= 0 || (messageRect.height <= 0 && messageRect.width <= 0)) {
    return false;
  }
  return messageRect.top < scrollerRect.bottom && messageRect.bottom > scrollerRect.top;
}

// Read once when opening the activity list. The sidebar needs message
// identities, not the DOM layout or the reader's anchor ID convention.
export function visibleAsideReplies() {
  const host = document.querySelector("[data-transcript-scroller]");
  const replies = new Set<string>();
  if (!host) return replies;
  const bounds = host.getBoundingClientRect();
  for (const el of host.querySelectorAll<HTMLElement>("[data-aside-reply]")) {
    if (isMessageRectVisible(bounds, el.getBoundingClientRect()))
      replies.add(el.dataset.asideReply!);
  }
  return replies;
}

export function isTranscriptTailAhead(
  scroller: HTMLElement,
  tail: Element,
  latestMessageId: string,
): boolean {
  // If the latest message is unmounted, the marker follows an estimated spacer.
  if (!scroller.contains(document.getElementById(`msg-${latestMessageId}`))) return true;
  // Match Jump's scroll destination: include any trailing Aside, but ignore
  // the blank floor held below this marker by a top-anchored fold collapse.
  return (
    tail.getBoundingClientRect().top - scroller.getBoundingClientRect().bottom >
    TAIL_DETACH_DISTANCE
  );
}
