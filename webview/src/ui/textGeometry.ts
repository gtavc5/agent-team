export interface TextRun {
  node: Text;
  start: number;
  end: number;
  block: Element | null;
  cell: Element | null;
  surface: "prose" | "code" | "table-head";
}

export interface TextGeometry {
  root: Element;
  text: string;
  runs: TextRun[];
}

const BLOCK_TAGS = new Set([
  "P",
  "LI",
  "TD",
  "TH",
  "PRE",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "DT",
  "DD",
  "FIGCAPTION",
]);

const INTER_BLOCK_CONTAINERS = new Set([
  "DIV",
  "SECTION",
  "ARTICLE",
  "BLOCKQUOTE",
  "UL",
  "OL",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
]);

let cachedWordSegmenter: Intl.Segmenter | null | undefined;
let cachedGraphemeSegmenter: Intl.Segmenter | null | undefined;

function getWordSegmenter(): Intl.Segmenter | null {
  if (cachedWordSegmenter !== undefined) return cachedWordSegmenter;
  cachedWordSegmenter =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter("zh", { granularity: "word" })
      : null;
  return cachedWordSegmenter;
}

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (cachedGraphemeSegmenter !== undefined) return cachedGraphemeSegmenter;
  cachedGraphemeSegmenter =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter("zh", { granularity: "grapheme" })
      : null;
  return cachedGraphemeSegmenter;
}

function closestBlockOf(el: Element, root: Element): Element | null {
  let cur: Element | null = el;
  while (cur && cur !== root) {
    if (BLOCK_TAGS.has(cur.tagName)) return cur;
    cur = cur.parentElement;
  }
  return root;
}

function surfaceOf(el: Element): "prose" | "code" | "table-head" {
  if (el.closest("pre, code")) return "code";
  if (el.closest("th")) return "table-head";
  return "prose";
}

export function indexText(root: Element, include: (parent: Element) => boolean): TextGeometry {
  const runs: TextRun[] = [];
  let text = "";
  let prevBlock: Element | null = null;
  let prevRow: Element | null = null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    const value = textNode.nodeValue ?? "";
    const parent = textNode.parentElement;
    if (value.length > 0 && parent && include(parent)) {
      const inPre = Boolean(parent.closest("pre"));
      const skipInterBlockWs =
        !inPre && !value.trim() && INTER_BLOCK_CONTAINERS.has(parent.tagName);
      if (!skipInterBlockWs) {
        const block = closestBlockOf(parent, root);
        const cell = parent.closest("td, th");
        const row = cell?.closest("tr") ?? null;
        if (prevBlock && block !== prevBlock) {
          text += prevRow && row && prevRow === row ? "\t" : "\n";
        }
        const start = text.length;
        text += value;
        runs.push({
          node: textNode,
          start,
          end: text.length,
          block,
          cell,
          surface: surfaceOf(parent),
        });
        prevBlock = block;
        prevRow = row;
      }
    }
    node = walker.nextNode();
  }
  return { root, text, runs };
}

export function snapToGrapheme(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, Math.round(offset)));
  const seg = getGraphemeSegmenter();
  if (!seg || text.length === 0) return clamped;
  const winStart = Math.max(0, clamped - 16);
  const winEnd = Math.min(text.length, clamped + 16);
  const slice = text.slice(winStart, winEnd);
  const local = clamped - winStart;
  let best = 0;
  let bestDist = local;
  for (const part of seg.segment(slice)) {
    const start = part.index;
    const end = start + part.segment.length;
    if (local >= start && local <= end) {
      return winStart + (local - start <= end - local ? start : end);
    }
    const d = Math.abs(local - end);
    if (d < bestDist) {
      bestDist = d;
      best = end;
    }
  }
  return winStart + best;
}

export function wordRangeAt(text: string, offset: number): { start: number; end: number } | null {
  if (!text.length) return null;
  const pos = Math.max(0, Math.min(text.length, offset));
  let lineStart = text.lastIndexOf("\n", Math.max(0, pos - 1));
  const tabBefore = text.lastIndexOf("\t", Math.max(0, pos - 1));
  lineStart = Math.max(lineStart, tabBefore) + 1;
  let lineEnd = text.length;
  const nextNl = text.indexOf("\n", pos);
  const nextTab = text.indexOf("\t", pos);
  if (nextNl >= 0) lineEnd = Math.min(lineEnd, nextNl);
  if (nextTab >= 0) lineEnd = Math.min(lineEnd, nextTab);

  const slice = text.slice(lineStart, lineEnd);
  if (!slice.trim()) return null;
  const localPos = Math.max(0, Math.min(slice.length, pos - lineStart));
  const seg = getWordSegmenter();
  if (!seg) {
    const left = slice.slice(0, localPos).search(/\S+$/);
    const rightMatch = slice.slice(localPos).match(/^\S+/);
    const s = left >= 0 ? left : localPos;
    const e = rightMatch ? localPos + rightMatch[0].length : localPos;
    return e > s ? { start: lineStart + s, end: lineStart + e } : null;
  }

  const segments = [...seg.segment(slice)];
  let wordLikeBest: { start: number; end: number; dist: number } | null = null;
  let fallbackBest: { start: number; end: number; dist: number } | null = null;

  for (const part of segments) {
    const s = part.index;
    const e = s + part.segment.length;
    if (!part.segment.trim()) continue;
    const dist = localPos < s ? s - localPos : localPos > e ? localPos - e : 0;
    if (part.isWordLike) {
      if (localPos >= s && localPos < e) {
        return { start: lineStart + s, end: lineStart + e };
      }
      if (!wordLikeBest || dist < wordLikeBest.dist) {
        wordLikeBest = { start: s, end: e, dist };
      }
    } else if (!fallbackBest || dist < fallbackBest.dist) {
      fallbackBest = { start: s, end: e, dist };
    }
  }
  const chosen = wordLikeBest ?? fallbackBest;
  return chosen ? { start: lineStart + chosen.start, end: lineStart + chosen.end } : null;
}

export function offsetToDomPoint(
  index: TextGeometry,
  offset: number,
  preferStart = true,
): { node: Text; offset: number } | null {
  const { runs } = index;
  if (!runs.length) return null;
  const target = Math.max(0, Math.min(index.text.length, offset));
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const run = runs[mid];
    if (target < run.start) {
      hi = mid - 1;
    } else if (target > run.end) {
      lo = mid + 1;
    } else {
      if (
        target === run.end &&
        preferStart &&
        mid + 1 < runs.length &&
        runs[mid + 1].start === target
      ) {
        return { node: runs[mid + 1].node, offset: 0 };
      }
      return { node: run.node, offset: target - run.start };
    }
  }
  if (preferStart && lo < runs.length) return { node: runs[lo].node, offset: 0 };
  if (hi >= 0) {
    const run = runs[hi];
    return { node: run.node, offset: run.end - run.start };
  }
  return { node: runs[0].node, offset: 0 };
}

function domPointToOffset(index: TextGeometry, node: Node, nodeOffset: number): number | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const run = index.runs.find((r) => r.node === node);
    if (!run) return null;
    const clamped = Math.max(0, Math.min(run.end - run.start, nodeOffset));
    return run.start + clamped;
  }
  if (node instanceof Element && index.root.contains(node)) {
    const child = node.childNodes[nodeOffset] ?? node.childNodes[nodeOffset - 1] ?? node;
    for (const run of index.runs) {
      if (child === run.node || child.contains(run.node)) {
        return nodeOffset >= node.childNodes.length ? run.end : run.start;
      }
    }
  }
  return null;
}

function pointRectDist(
  x: number,
  y: number,
  r: { left: number; top: number; right: number; bottom: number },
): number {
  const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
  const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
  return dy * 4 + dx;
}

function resolveOffsetInRun(run: TextRun, x: number, y: number): { offset: number; dist: number } {
  const text = run.node.nodeValue ?? "";
  const len = text.length;
  if (len === 0) return { offset: run.start, dist: Number.POSITIVE_INFINITY };
  const range = document.createRange();
  const seg = getGraphemeSegmenter();
  const boundaries = [0];
  if (seg) {
    for (const part of seg.segment(text)) {
      boundaries.push(part.index + part.segment.length);
    }
  } else {
    for (let i = 1; i <= len; i++) boundaries.push(i);
  }

  let lo = 0;
  let hi = boundaries.length - 2;
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;

  const measureAt = (idx: number) => {
    const a = boundaries[idx];
    const b = boundaries[idx + 1];
    range.setStart(run.node, a);
    range.setEnd(run.node, b);
    const rects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
    let chosen: DOMRect | null = null;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r.width > 0 || r.height > 0) {
        chosen = r;
        break;
      }
    }
    const rect =
      chosen ??
      (typeof range.getBoundingClientRect === "function"
        ? range.getBoundingClientRect()
        : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
    const dist = pointRectDist(x, y, rect);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = x > (rect.left + rect.right) / 2 ? idx + 1 : idx;
    }
    return rect;
  };

  // Multi-line text runs aren't monotonic in x, so inspect line direction first.
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = measureAt(mid);
    if (y < rect.top) {
      hi = mid - 1;
    } else if (y > rect.bottom) {
      lo = mid + 1;
    } else if (x < rect.left) {
      hi = mid - 1;
    } else if (x > rect.right) {
      lo = mid + 1;
    } else {
      break;
    }
  }
  const nearLo = Math.max(0, lo - 2);
  const nearHi = Math.min(boundaries.length - 2, lo + 2);
  for (let i = nearLo; i <= nearHi; i++) measureAt(i);

  return { offset: run.start + boundaries[bestIdx], dist: bestDist };
}

function resolveOffsetByGeometry(
  index: TextGeometry,
  x: number,
  y: number,
): { offset: number; exact: boolean } | null {
  if (!index.runs.length) return null;
  const hitEl =
    typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
  const hitBlock = hitEl && index.root.contains(hitEl) ? closestBlockOf(hitEl, index.root) : null;
  const blockCandidates = hitBlock ? index.runs.filter((r) => r.block === hitBlock) : [];
  const range = document.createRange();

  const scan = (runs: TextRun[]) => {
    let bestRun: TextRun | null = null;
    let bestRunDist = Number.POSITIVE_INFINITY;
    let bestLineRect: DOMRect | null = null;

    for (const run of runs) {
      range.selectNodeContents(run.node);
      const rects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
      let minD = Number.POSITIVE_INFINITY;
      let minRect: DOMRect | null = null;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width < 0.5 && r.height < 0.5) continue;
        const d = pointRectDist(x, y, r);
        if (d < minD) {
          minD = d;
          minRect = r;
        }
      }
      if (minD === Number.POSITIVE_INFINITY && typeof range.getBoundingClientRect === "function") {
        const r = range.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          minD = pointRectDist(x, y, r);
          minRect = r;
        }
      }
      if (minD < bestRunDist) {
        bestRunDist = minD;
        bestRun = run;
        bestLineRect = minRect;
      }
    }
    return { bestRun, bestRunDist, bestLineRect };
  };

  let picked = blockCandidates.length ? scan(blockCandidates) : scan(index.runs);
  if (blockCandidates.length && (!picked.bestRun || picked.bestRunDist > 24)) {
    const allPicked = scan(index.runs);
    if (allPicked.bestRun && allPicked.bestRunDist < picked.bestRunDist) {
      picked = allPicked;
    }
  }
  if (!picked.bestRun) return null;

  // Clamp y into the nearest rendered line box so line-height gaps never jump to line edges.
  const targetY =
    picked.bestLineRect && picked.bestLineRect.height > 1
      ? Math.max(picked.bestLineRect.top + 0.5, Math.min(picked.bestLineRect.bottom - 0.5, y))
      : y;
  const resolved = resolveOffsetInRun(picked.bestRun, x, targetY);
  return { offset: resolved.offset, exact: resolved.dist <= 24 };
}

export function resolveOffsetAtPoint(
  index: TextGeometry,
  x: number,
  y: number,
): { offset: number; exact: boolean } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (
      cx: number,
      cy: number,
    ) => { offsetNode: Node | null; offset: number } | null;
    caretRangeFromPoint?: (cx: number, cy: number) => Range | null;
  };
  let node: Node | null = null;
  let nodeOffset = 0;
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) {
      node = pos.offsetNode;
      nodeOffset = pos.offset;
    }
  }
  if (!node && typeof doc.caretRangeFromPoint === "function") {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) {
      node = r.startContainer;
      nodeOffset = r.startOffset;
    }
  }
  // Under iOS Safari `-webkit-user-select: none`, caret APIs may return an Element container
  // at offset 0 instead of the Text node; only accept direct Text-node hits near (x, y).
  if (node && node.nodeType === Node.TEXT_NODE && index.root.contains(node)) {
    const offset = domPointToOffset(index, node, nodeOffset);
    if (offset != null) {
      const pt = offsetToDomPoint(index, offset, true);
      if (pt) {
        const range = document.createRange();
        if (typeof range.getBoundingClientRect !== "function") {
          return { offset: snapToGrapheme(index.text, offset), exact: true };
        }
        const len = pt.node.nodeValue?.length ?? 0;
        const a = Math.min(pt.offset, Math.max(0, len - 1));
        const b = Math.min(len, a + 1);
        range.setStart(pt.node, a);
        range.setEnd(pt.node, b);
        const rect = range.getBoundingClientRect();
        if ((rect.width === 0 && rect.height === 0) || pointRectDist(x, y, rect) <= 28) {
          return { offset: snapToGrapheme(index.text, offset), exact: true };
        }
      } else {
        return { offset: snapToGrapheme(index.text, offset), exact: true };
      }
    }
  }
  return resolveOffsetByGeometry(index, x, y);
}

export function endpointExcerpt(text: string, offset: number, maxChars = 18): string {
  const clean = text.slice(Math.max(0, offset - maxChars), offset).replace(/[\n\t]+/g, " ");
  const prefix = offset > maxChars ? "…" : "";
  return `${prefix}${clean}`;
}
