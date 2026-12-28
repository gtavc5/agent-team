import { indexText, offsetToDomPoint, type TextGeometry } from "../ui/textGeometry";
import { selectionToMarkdown, fencedCode, cloneSelection } from "../ui/clipboard";

export const MESSAGE_ROW = ".message, .aside-turn";

export function rowMessageId(row: Element) {
  return row.id.replace(/^(?:msg-|aside-msg:)/, "");
}

export function rowAsideId(row: Element) {
  return row.closest<HTMLElement>(".aside-card")?.dataset.asideId;
}

export function findMessageRow(messageId: string, asideId?: string) {
  const row = document.getElementById((asideId ? "aside-msg:" : "msg-") + messageId);
  return row && rowAsideId(row) === asideId && !row.closest("[inert]") ? row : null;
}

export type Intent = "ask" | "adopt" | "fix";

export interface TextAnchor {
  messageId: string;
  start: number;
  end: number;
  exact: string;
  prefix: string;
  suffix: string;
  blockPath?: string;
}

export interface TextIndex extends TextGeometry {
  messageId: string;
}

export interface InkStripRect {
  left: number;
  top: number;
  width: number;
  height: number;
  surface: "prose" | "code" | "table-head";
  cell: Element | null;
}

export interface InkOverlayItem {
  message: Element | null;
  key: string;
  messageId: string;
  intent: Intent;
  anchor?: TextAnchor;
  blockPath?: string | null;
  regionRect?: { left: number; top: number; width: number; height: number };
  wholeMessage?: boolean;
  editing?: boolean;
  dimmed?: boolean;
  live?: boolean;
}

export interface PaintedHit {
  key: string;
  messageId: string;
  rects: Array<{ left: number; top: number; right: number; bottom: number }>;
}

const CONTEXT_LEN = 24;
const SAME_LINE_Y_TOL = 2;
const SAME_LINE_H_TOL = 3;
const SAME_LINE_GAP = 4;
const STRIP_PAD_X = 1;
const STRIP_PAD_Y = 0.5;

export const INK_EXCLUDED_SELECTOR = [
  ".copy-btn",
  ".code-card-bar",
  ".code-card-actions",
  ".code-block-actions",
  ".diagram-preview-status",
  ".md-heading-anchor",
  ".step-group",
  ".subagent-item",
  ".banner",
  ".forward-ref",
  ".message-status",
  ".working-indicator",
  ".history-hint",
  ".ink-layer",
  "annotation",
  ".katex-mathml",
  "script",
  "style",
  "button:not(.md-image-btn, .msg-image-btn)",
  "input",
  "textarea",
  "select",
].join(", ");

export function buildTextIndex(msgEl: Element): TextIndex | null {
  const root = msgEl.querySelector(".message-content");
  if (!root) return null;
  return {
    messageId: rowMessageId(msgEl),
    ...indexText(root, (parent) => !parent.closest(INK_EXCLUDED_SELECTOR)),
  };
}

export function createTextAnchor(
  index: TextIndex,
  rawStart: number,
  rawEnd: number,
  blockPath?: string,
): TextAnchor | null {
  let start = Math.max(0, Math.min(index.text.length, Math.min(rawStart, rawEnd)));
  let end = Math.max(0, Math.min(index.text.length, Math.max(rawStart, rawEnd)));
  while (start < end && (index.text[start] === "\n" || index.text[start] === "\t")) start++;
  while (end > start && (index.text[end - 1] === "\n" || index.text[end - 1] === "\t")) end--;
  if (end <= start) return null;
  const exact = index.text.slice(start, end);
  if (!exact.trim()) return null;
  return {
    messageId: index.messageId,
    start,
    end,
    exact,
    prefix: index.text.slice(Math.max(0, start - CONTEXT_LEN), start),
    suffix: index.text.slice(end, Math.min(index.text.length, end + CONTEXT_LEN)),
    ...(blockPath ? { blockPath } : {}),
  };
}

function commonSuffixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function commonPrefixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

export function restoreTextAnchor(
  index: TextIndex,
  anchor: TextAnchor,
): { start: number; end: number } | null {
  if (!anchor.exact) return null;
  const { text } = index;
  if (
    anchor.start >= 0 &&
    anchor.end <= text.length &&
    text.slice(anchor.start, anchor.end) === anchor.exact
  ) {
    const preOk =
      !anchor.prefix ||
      commonSuffixLen(
        text.slice(Math.max(0, anchor.start - CONTEXT_LEN), anchor.start),
        anchor.prefix,
      ) >= Math.min(4, anchor.prefix.length);
    const sufOk =
      !anchor.suffix ||
      commonPrefixLen(text.slice(anchor.end, anchor.end + CONTEXT_LEN), anchor.suffix) >=
        Math.min(4, anchor.suffix.length);
    if (preOk || sufOk) return { start: anchor.start, end: anchor.end };
  }

  const hits: number[] = [];
  let from = 0;
  while (from <= text.length - anchor.exact.length) {
    const at = text.indexOf(anchor.exact, from);
    if (at < 0) break;
    hits.push(at);
    from = at + 1;
  }
  if (hits.length === 0) return null;
  if (hits.length === 1) return { start: hits[0], end: hits[0] + anchor.exact.length };

  let bestPos = -1;
  let bestScore = -1;
  let tied = false;
  for (const pos of hits) {
    const pre = text.slice(Math.max(0, pos - CONTEXT_LEN), pos);
    const suf = text.slice(pos + anchor.exact.length, pos + anchor.exact.length + CONTEXT_LEN);
    const score = commonSuffixLen(pre, anchor.prefix) + commonPrefixLen(suf, anchor.suffix);
    if (score > bestScore) {
      bestScore = score;
      bestPos = pos;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  if (bestPos < 0 || tied || bestScore === 0) return null;
  return { start: bestPos, end: bestPos + anchor.exact.length };
}

export function extractAnchorMarkdown(
  index: TextIndex,
  start: number,
  end: number,
): { markdown: string; preview: string } {
  const exact = index.text.slice(start, end);
  const trimmed = exact.trim();
  const preview = trimmed.replace(/\s+/g, " ").slice(0, 80);

  const startPt = offsetToDomPoint(index, start, true);
  const endPt = offsetToDomPoint(index, end, false);
  if (!startPt || !endPt) return { markdown: trimmed, preview };

  const startPre = startPt.node.parentElement?.closest("pre");
  const endPre = endPt.node.parentElement?.closest("pre");
  if (startPre && startPre === endPre) {
    const codeEl = startPre.querySelector("code");
    const lang =
      (codeEl ? [...codeEl.classList].find((c) => c.startsWith("language-"))?.slice(9) : "") ?? "";
    const codeStr = exact.replace(/^\n+|\n+$/g, "");
    return {
      markdown: fencedCode(codeStr, lang),
      preview: lang ? `[${lang}] ${preview}` : preview,
    };
  }

  const startCell = startPt.node.parentElement?.closest("td, th");
  const endCell = endPt.node.parentElement?.closest("td, th");
  if (startCell && endCell && startCell.closest("table") === endCell.closest("table")) {
    const table = startCell.closest("table")!;
    const headRow = table.querySelector("thead tr");
    const headers = headRow
      ? [...headRow.children]
          .filter((c) => c.tagName === "TD" || c.tagName === "TH")
          .map((c) => (c.textContent ?? "").trim())
      : [];
    if (startCell === endCell) {
      const row = startCell.closest("tr");
      const cells = row
        ? [...row.children].filter((c) => c.tagName === "TD" || c.tagName === "TH")
        : [];
      const colIdx = cells.indexOf(startCell);
      const colHead = colIdx >= 0 ? headers[colIdx] : "";
      if (colHead && startCell.tagName === "TD") {
        return {
          markdown: `| ${colHead} |\n| --- |\n| ${trimmed.replace(/\|/g, "\\|")} |`,
          preview,
        };
      }
      return { markdown: trimmed, preview };
    }
    const rows = exact
      .split("\n")
      .map((r) => r.split("\t").map((c) => c.trim().replace(/\|/g, "\\|")));
    const colCount = rows[0]?.length ?? 0;
    if (headers.length > 0 && headers.length === colCount) {
      const mdRows = [
        `| ${headers.join(" | ")} |`,
        `| ${headers.map(() => "---").join(" | ")} |`,
        ...rows.map((r) => `| ${r.join(" | ")} |`),
      ];
      return { markdown: mdRows.join("\n"), preview };
    }
    return {
      markdown: rows.map((r) => `| ${r.join(" | ")} |`).join("\n"),
      preview,
    };
  }

  const range = document.createRange();
  range.setStart(startPt.node, startPt.offset);
  range.setEnd(endPt.node, endPt.offset);
  const frag = cloneSelection(range);
  const div = document.createElement("div");
  div.appendChild(frag);
  for (const el of div.querySelectorAll(INK_EXCLUDED_SELECTOR)) el.remove();
  const hasFormatting = Boolean(
    div.querySelector(
      "strong, b, em, i, code, pre, a, ul, ol, li, h1, h2, h3, h4, h5, h6, blockquote",
    ),
  );
  if (!hasFormatting) return { markdown: trimmed, preview };
  const md = selectionToMarkdown(div.innerHTML)?.trim();
  return { markdown: md || trimmed, preview };
}

function intersectRect(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): { left: number; top: number; right: number; bottom: number } | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right - left < 0.5 || bottom - top < 0.5) return null;
  return { left, top, right, bottom };
}

export function mergeInkStrips(raw: InkStripRect[]): InkStripRect[] {
  if (raw.length <= 1) return raw;
  const sorted = [...raw].sort((a, b) =>
    Math.abs(a.top - b.top) <= SAME_LINE_Y_TOL ? a.left - b.left : a.top - b.top,
  );
  const merged: InkStripRect[] = [];
  for (const strip of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.surface === strip.surface &&
      prev.cell === strip.cell &&
      Math.abs(prev.top - strip.top) <= SAME_LINE_Y_TOL &&
      Math.abs(prev.height - strip.height) <= SAME_LINE_H_TOL &&
      strip.left <= prev.left + prev.width + SAME_LINE_GAP
    ) {
      const right = Math.max(prev.left + prev.width, strip.left + strip.width);
      const top = Math.min(prev.top, strip.top);
      const bottom = Math.max(prev.top + prev.height, strip.top + strip.height);
      prev.left = Math.min(prev.left, strip.left);
      prev.top = top;
      prev.width = right - prev.left;
      prev.height = bottom - top;
    } else {
      merged.push({ ...strip });
    }
  }
  return merged;
}

export function measureAnchorRects(
  layerEl: Element,
  index: TextIndex,
  start: number,
  end: number,
): InkStripRect[] {
  if (end <= start) return [];
  const origin = layerEl.getBoundingClientRect();
  const range = document.createRange();
  const raw: InkStripRect[] = [];

  for (const run of index.runs) {
    if (run.end <= start) continue;
    if (run.start >= end) break;
    const localStart = Math.max(0, start - run.start);
    const localEnd = Math.min(run.end - run.start, end - run.start);
    if (localEnd <= localStart) continue;

    range.setStart(run.node, localStart);
    range.setEnd(run.node, localEnd);
    const clientRects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
    const scrollClipEl = run.node.parentElement?.closest(
      "pre, .table-scroll-wrapper, .mermaid-diagram",
    );
    const clipRect = scrollClipEl ? scrollClipEl.getBoundingClientRect() : null;

    for (let i = 0; i < clientRects.length; i++) {
      const rect = clientRects[i];
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      const box = clipRect ? intersectRect(rect, clipRect) : rect;
      if (!box) continue;
      raw.push({
        left: box.left - origin.left,
        top: box.top - origin.top,
        width: box.right - box.left,
        height: box.bottom - box.top,
        surface: run.surface,
        cell: run.cell,
      });
    }
  }

  return mergeInkStrips(raw).map((s) => ({
    ...s,
    left: s.left - STRIP_PAD_X,
    top: s.top - STRIP_PAD_Y,
    width: s.width + STRIP_PAD_X * 2,
    height: s.height + STRIP_PAD_Y * 2,
  }));
}

export function measureElementRects(layerEl: Element, targetEl: Element): InkStripRect[] {
  const origin = layerEl.getBoundingClientRect();
  const rect = targetEl.getBoundingClientRect();
  if (rect.width < 0.5 || rect.height < 0.5) return [];
  const scrollClipEl = targetEl.parentElement?.closest("pre, .table-scroll-wrapper");
  const box = scrollClipEl ? intersectRect(rect, scrollClipEl.getBoundingClientRect()) : rect;
  if (!box) return [];
  return [
    {
      left: box.left - origin.left,
      top: box.top - origin.top,
      width: box.right - box.left,
      height: box.bottom - box.top,
      surface: "prose",
      cell: null,
    },
  ];
}

export function paintInkLayers(
  container: Element | null,
  items: InkOverlayItem[],
  resolveElement?: (msgEl: Element, blockPath: string) => Element | null,
): PaintedHit[] {
  if (!container) return [];
  const byMsg = new Map<Element, InkOverlayItem[]>();
  for (const item of items) {
    if (!item.message || !container.contains(item.message)) continue;
    const list = byMsg.get(item.message);
    if (list) list.push(item);
    else byMsg.set(item.message, [item]);
  }

  const hits: PaintedHit[] = [];
  for (const message of byMsg.keys()) {
    if (message.querySelector(".ink-layer")) continue;
    const layer = document.createElement("div");
    layer.className = "ink-layer";
    layer.setAttribute("aria-hidden", "true");
    message.append(layer);
  }
  const layers = container.querySelectorAll<HTMLElement>(".ink-layer");

  // Read phase: measure every strip before mutating overlay DOM.
  const plan: Array<{
    layer: HTMLElement;
    strips: Array<{
      item: InkOverlayItem;
      rect: InkStripRect;
    }>;
  }> = [];

  for (const layer of layers) {
    const msgEl = layer.parentElement;
    const msgItems = msgEl ? byMsg.get(msgEl) : undefined;
    if (!msgEl || !msgItems || msgItems.length === 0) {
      plan.push({ layer, strips: [] });
      continue;
    }

    const index = msgItems.some((it) => it.anchor) ? buildTextIndex(msgEl) : null;
    const origin = layer.getBoundingClientRect();
    const strips: Array<{ item: InkOverlayItem; rect: InkStripRect }> = [];

    for (const item of msgItems) {
      let rects: InkStripRect[] = [];
      if (item.anchor && index) {
        const restored = restoreTextAnchor(index, item.anchor);
        if (restored) {
          rects = measureAnchorRects(layer, index, restored.start, restored.end);
        }
      } else if (item.regionRect) {
        rects = [
          {
            ...item.regionRect,
            surface: "prose",
            cell: null,
          },
        ];
      } else if (item.wholeMessage) {
        const body = msgEl.querySelector(".message-body, .aside-turn-body");
        if (body) rects = measureElementRects(layer, body);
      } else if (item.blockPath && resolveElement) {
        const target = resolveElement(msgEl, item.blockPath);
        if (target) rects = measureElementRects(layer, target);
      }
      if (rects.length > 0) {
        for (const rect of rects) strips.push({ item, rect });
        if (!item.live) {
          hits.push({
            key: item.key,
            messageId: item.messageId,
            rects: rects.map((r) => ({
              left: origin.left + r.left,
              top: origin.top + r.top,
              right: origin.left + r.left + r.width,
              bottom: origin.top + r.top + r.height,
            })),
          });
        }
      }
    }
    plan.push({ layer, strips });
  }

  // Write phase: update dedicated .ink-layer children only.
  for (const { layer, strips } of plan) {
    if (strips.length === 0) {
      layer.remove();
      continue;
    }
    // Keep each pick's strips mounted across scroll repaints so a jump pulse cannot restart.
    const previous = new Map<string, HTMLElement[]>();
    for (const el of layer.children as HTMLCollectionOf<HTMLElement>) {
      const key = el.dataset.pickKey!;
      const siblings = previous.get(key);
      if (siblings) siblings.push(el);
      else previous.set(key, [el]);
    }
    for (const [i, { item, rect }] of strips.entries()) {
      const el = previous.get(item.key)?.shift() ?? document.createElement("div");
      el.classList.add("ink-strip");
      el.dataset.pickKey = item.key;
      el.dataset.intent = item.intent;
      el.dataset.surface = rect.surface;
      if (item.editing) el.dataset.editing = "true";
      else delete el.dataset.editing;
      if (item.dimmed) el.dataset.dimmed = "true";
      else delete el.dataset.dimmed;
      if (item.live) el.dataset.live = "true";
      el.style.left = `${rect.left}px`;
      el.style.top = `${rect.top}px`;
      el.style.width = `${rect.width}px`;
      el.style.height = `${rect.height}px`;
      const current = layer.children[i];
      if (current !== el) layer.insertBefore(el, current ?? null);
    }
    for (const unused of previous.values()) {
      for (const el of unused) el.remove();
    }
  }

  return hits;
}

export function hitTestPaintedInk(hits: PaintedHit[], x: number, y: number): PaintedHit | null {
  for (let i = hits.length - 1; i >= 0; i--) {
    const hit = hits[i];
    for (const r of hit.rects) {
      if (x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 3 && y <= r.bottom + 3) {
        return hit;
      }
    }
  }
  return null;
}
