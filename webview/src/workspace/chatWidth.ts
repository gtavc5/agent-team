import { readSetting, writeSetting } from "./viewSettings";

export const CHAT_WIDTH_STORAGE_KEY = "yaat-chat-width";
export const CHAT_MIN_WIDTH = 420;
export const CHAT_FULL_SNAP_PX = 16;
export const CHAT_WIDTH_STEP = 24;
export const CHAT_DEFAULT_READING_WIDTH = "56rem";

/** null: CSS default (56rem); "full": track available width; number: preferred px. */
export type ChatWidthPreference = number | "full" | null;

export interface ChatLaneGeometry {
  /** Viewport x of .chat-column's content-box left edge. */
  colLeft: number;
  /** Content-box width of .chat-column. */
  colWidth: number;
  /** Computed --float-inset in px. */
  floatInset: number;
  /** Computed --reserve in px. */
  reserve: number;
}

export function normalizeChatWidth(value: unknown): ChatWidthPreference {
  if (value === "full") return "full";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "full") return "full";
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
    value = Number(trimmed);
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : null;
}

export function parseChatWidth(raw: string | null): ChatWidthPreference {
  return normalizeChatWidth(raw);
}

export function readChatWidth(): ChatWidthPreference {
  return parseChatWidth(readSetting(CHAT_WIDTH_STORAGE_KEY));
}

export function writeChatWidth(preference: ChatWidthPreference): void {
  writeSetting(CHAT_WIDTH_STORAGE_KEY, preference === null ? null : String(preference));
}

export function chatReadingWidthValue(preference: ChatWidthPreference): string {
  if (preference === "full") return "100%";
  if (preference === null) return CHAT_DEFAULT_READING_WIDTH;
  return `${preference}px`;
}

export function readChatLaneGeometry(column: HTMLElement): ChatLaneGeometry {
  const style = getComputedStyle(column);
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingRight = parseFloat(style.paddingRight) || 0;
  const floatInset = parseFloat(style.getPropertyValue("--float-inset")) || 6;
  // --reserve is an unregistered calc() token on .app; its resolved px length is the
  // computed margin-left of .workspace-body, which declares margin-left: var(--reserve).
  const reserve = parseFloat(getComputedStyle(column.parentElement ?? column).marginLeft) || 0;
  return {
    colLeft: column.getBoundingClientRect().left + paddingLeft,
    colWidth: Math.max(0, column.clientWidth - paddingLeft - paddingRight),
    floatInset,
    reserve,
  };
}

export function chatLaneMetrics(geometry: ChatLaneGeometry) {
  const maxW = Math.max(0, geometry.colWidth - geometry.floatInset);
  const K = geometry.colWidth + geometry.floatInset - geometry.reserve;
  const minW = Math.min(CHAT_MIN_WIDTH, maxW);
  return { maxW, K, minW };
}

export function clampChatPixelWidth(rawWidth: number, maxW: number): number {
  const max = Math.max(0, maxW);
  const min = Math.min(CHAT_MIN_WIDTH, max);
  return Math.min(max, Math.max(min, Math.round(rawWidth)));
}

function snapChatWidth(rawWidth: number, maxW: number): ChatWidthPreference {
  if (maxW > 0 && rawWidth >= maxW - CHAT_FULL_SNAP_PX) return "full";
  return clampChatPixelWidth(rawWidth, maxW);
}

// marginLeft(W) = max(0, (K - W) / 2) in shell.css, so the lane's left offset is
// l(W) = max(0, (K - W) / 2) and its right offset from colLeft is r(W) = max(W, (K + W) / 2).
export function chatLaneMarginLeft(width: number, K: number): number {
  return Math.max(0, (K - width) / 2);
}

export function chatLaneRightOffset(width: number, K: number): number {
  return width + chatLaneMarginLeft(width, K);
}

export function rightChatDragWidth(
  pointerX: number,
  geometry: ChatLaneGeometry,
): ChatWidthPreference {
  const { maxW, K } = chatLaneMetrics(geometry);
  const targetRight = pointerX - geometry.colLeft;
  const rawW = targetRight <= K ? 2 * targetRight - K : targetRight;
  return snapChatWidth(rawW, maxW);
}

export function leftChatDragWidth(
  pointerX: number,
  startWidth: number,
  startPointerX: number,
  geometry: ChatLaneGeometry,
): ChatWidthPreference {
  const { maxW, K } = chatLaneMetrics(geometry);
  const targetLeft = pointerX - geometry.colLeft;
  // Centered starts invert l(W) directly, which stays linear across targetLeft = 0.
  // Flush-left starts (marginLeft = 0 and startWidth > K) track pointer delta so the
  // initial grab never jumps from startWidth down to K.
  const rawW =
    startWidth <= K
      ? K - 2 * targetLeft
      : startWidth - (targetLeft - (startPointerX - geometry.colLeft));
  return snapChatWidth(rawW, maxW);
}

export function stepChatWidth(
  currentPx: number,
  deltaPx: number,
  maxW: number,
): ChatWidthPreference {
  const next = clampChatPixelWidth(currentPx + deltaPx, maxW);
  return next >= maxW && maxW > 0 ? "full" : next;
}
