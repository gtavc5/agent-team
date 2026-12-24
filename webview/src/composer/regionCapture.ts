import type { AgentInfo, Message, Workspace } from "../domain/client";
import { PHONE, readViewportFacts } from "../ui/viewportFacts";
import {
  basenameOf,
  truncatePreview,
  domPathOf,
  messageAuthorOf,
  type Intent,
  type PickItem,
} from "./multiSelect";

import { MESSAGE_ROW, rowAsideId, rowMessageId } from "./textInk";
import type {
  RegionMeta,
  ViewportRect,
  RegionElementDump,
  RegionDomDump,
  NormalizedCrop,
} from "./regionTypes";
const MAX_REGION_TEXT = 2400;
const MAX_DUMP_ELEMENTS = 60;
const MAX_DUMP_HTML_ROOTS = 8;
const MAX_DUMP_HTML_CHARS = 16_000;
const EXPAND_HIT_PX = 4;

const REGION_IGNORE_SELECTOR = [
  ".pick-shell",
  ".box-capture-overlay",
  ".ink-layer",
  ".page-box-layer",
  ".katex-mathml",
  "annotation",
  "[hidden]",
  "[inert]",
  ".code-gutter",
  "script",
  "style",
  'input[type="password"]',
  'input[type="hidden"]',
].join(", ");

const SEMANTIC_UNIT_SELECTOR = [
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "blockquote",
  "td",
  "th",
  "button",
  "a",
  "label",
  ".panel-title",
  ".ws-info-item",
  ".ws-group-header",
  ".task-item",
  ".sidebar-header",
  ".side-panel-head",
  ".preview-chip",
  ".status-chip",
  ".message-header",
  ".step-header",
  ".subagent-header",
].join(", ");

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function intersect(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): ViewportRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right - left <= 0.5 || bottom - top <= 0.5) return null;
  return { left, top, width: right - left, height: bottom - top };
}

function toBounds(r: ViewportRect, pad = 0) {
  return {
    left: r.left - pad,
    top: r.top - pad,
    right: r.left + r.width + pad,
    bottom: r.top + r.height + pad,
  };
}

function normalizeCrop(box: ViewportRect, host: ViewportRect): NormalizedCrop {
  const w = Math.max(1, host.width);
  const h = Math.max(1, host.height);
  return {
    x: clamp01((box.left - host.left) / w),
    y: clamp01((box.top - host.top) / h),
    width: clamp01(box.width / w),
    height: clamp01(box.height / h),
  };
}

function formatCropPct(crop: NormalizedCrop): string {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  return `x=${pct(crop.x)}, y=${pct(crop.y)}, w=${pct(crop.width)}, h=${pct(crop.height)}`;
}

export function renderedMediaContentRect(
  el: HTMLImageElement,
  naturalWidth: number,
  naturalHeight: number,
): ViewportRect {
  const box = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const padT = parseFloat(cs.paddingTop) || 0;
  const padB = parseFloat(cs.paddingBottom) || 0;
  const borL = parseFloat(cs.borderLeftWidth) || 0;
  const borR = parseFloat(cs.borderRightWidth) || 0;
  const borT = parseFloat(cs.borderTopWidth) || 0;
  const borB = parseFloat(cs.borderBottomWidth) || 0;

  const innerLeft = box.left + borL + padL;
  const innerTop = box.top + borT + padT;
  const innerW = Math.max(1, box.width - borL - borR - padL - padR);
  const innerH = Math.max(1, box.height - borT - borB - padT - padB);
  const fit = cs.objectFit;

  if (!naturalWidth || !naturalHeight || fit === "fill") {
    return { left: innerLeft, top: innerTop, width: innerW, height: innerH };
  }

  const scaleX = innerW / naturalWidth;
  const scaleY = innerH / naturalHeight;
  const scale =
    fit === "cover"
      ? Math.max(scaleX, scaleY)
      : fit === "none"
        ? 1
        : Math.min(scaleX, scaleY, fit === "scale-down" ? 1 : Infinity);
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  return {
    left: innerLeft + (innerW - width) / 2,
    top: innerTop + (innerH - height) / 2,
    width,
    height,
  };
}

function isOriginCleanUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith("data:") || url.startsWith("blob:")) return true;
  try {
    const resolved = new URL(url, window.location.href);
    return resolved.origin === window.location.origin;
  } catch {
    return false;
  }
}

async function canvasToCropFile(
  source: HTMLImageElement,
  naturalW: number,
  naturalH: number,
  crop: NormalizedCrop,
  fileName: string,
): Promise<File | null> {
  const sx = Math.round(crop.x * naturalW);
  const sy = Math.round(crop.y * naturalH);
  const sw = Math.max(1, Math.round((crop.x + crop.width) * naturalW) - sx);
  const sh = Math.max(1, Math.round((crop.y + crop.height) * naturalH) - sy);
  // Avoid oversized canvases on phones. Keep a semantic reference when a
  // native-resolution PNG would exceed the browser's canvas budget.
  if (sw * sh > 16_777_216) return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!blob) return null;
    return new File([blob], fileName, { type: "image/png" });
  } catch {
    return null;
  }
}

function messageRectFor(msgEl: Element | null, box: ViewportRect) {
  if (!msgEl) return undefined;
  const layer = msgEl.querySelector(".ink-layer") ?? msgEl;
  const origin = layer.getBoundingClientRect();
  if (origin.width <= 0 && origin.height <= 0) return undefined;
  return {
    left: box.left - origin.left,
    top: box.top - origin.top,
    width: box.width,
    height: box.height,
  };
}

const DIFF_SURFACE = "Changes · Diff";

const FLOATING_MENU_SELECTOR = [
  ".stop-popover",
  ".schedule-popover",
  ".command-popup",
  ".mention-popup",
  ".aside-advisor-menu",
  ".md-outline-popover",
].join(", ");

function safeQueryAll(parent: ParentNode, selector: string): Element[] {
  try {
    return [...parent.querySelectorAll(selector)];
  } catch {
    return [];
  }
}

function safeClosest(el: Element | null, selector: string): Element | null {
  if (!el) return null;
  try {
    return el.closest(selector);
  } catch {
    return null;
  }
}

function surfaceLabelOf(el: Element | null): string {
  if (!el) return "Page";
  const popover = safeClosest(el, ":popover-open");
  if (popover && !popover.closest(REGION_IGNORE_SELECTOR)) {
    return popover.getAttribute("aria-label")?.trim() || "Menu";
  }
  const menu = el.closest(`${FLOATING_MENU_SELECTOR}, .pen-tools-popup`);
  if (menu) {
    return (
      menu.getAttribute("aria-label")?.trim() ||
      menu.querySelector("[aria-label]")?.getAttribute("aria-label")?.trim() ||
      "Menu"
    );
  }
  const dialog = el.closest(".dialog");
  if (dialog) {
    return dialog.getAttribute("aria-label")?.trim() || "Dialog";
  }
  if (el.closest(".usage-page")) return "Usage";
  if (el.closest(".board-page")) return "Board";
  if (el.closest(".input-area, .input-row, .voice-bar")) return "Composer";
  if (
    el.closest(
      '.changes, .diff-view, .side-panel[aria-label="Changes"], :is(.side-panel,.files-panel):has(.diff-view, .changes)',
    )
  )
    return DIFF_SURFACE;
  if (el.closest('.files-panel, .side-panel[aria-label="Files"]')) return "Files";
  if (el.closest(".side-panel, .side-rail")) return "Side panel";
  if (el.closest(".sidebar")) return "Sidebar";
  if (el.closest(".chat-header")) return "Workspace header";
  if (el.closest(".step-group, .subagent-item")) return "Tool step";
  if (el.closest(MESSAGE_ROW)) return "Chat";
  return "Page";
}

function isTransparentHidden(el: Element, cs: CSSStyleDeclaration): boolean {
  if (cs.opacity !== "0") return false;
  if (el.hasAttribute("inert") || (el as HTMLElement).dataset?.exiting !== undefined) {
    return true;
  }
  // On frames 0-1 of a `@starting-style { opacity: 0 }` entrance fade, computed
  // opacity is still "0" while the running transition already targets visible
  // opacity; keep the entering overlay active so background DOM cannot leak.
  if (typeof el.getAnimations === "function") {
    return !el.getAnimations().some((anim) => {
      if (anim.playState !== "running") return false;
      const keyframes = (anim.effect as KeyframeEffect | null)?.getKeyframes?.();
      if (!keyframes || keyframes.length < 2) return false;
      const endOpacity = keyframes[keyframes.length - 1]?.opacity;
      return endOpacity !== undefined && Number(endOpacity) > 0;
    });
  }
  return true;
}

function isVisibleOverlay(el: Element): boolean {
  if (el.closest(REGION_IGNORE_SELECTOR)) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0.5 || rect.height <= 0.5) return false;
  const cs = getComputedStyle(el);
  return cs.display !== "none" && cs.visibility !== "hidden" && !isTransparentHidden(el, cs);
}

function collectScanRoots(appRoot: Element): Element[] {
  const roots: Element[] = [appRoot];
  if (!appRoot.isConnected || typeof document === "undefined" || !document.body) return roots;
  const candidates: Element[] = [
    ...safeQueryAll(document.body, ":popover-open"),
    ...document.body.querySelectorAll(
      ":scope > .board-overlay:not([inert]), :scope > .dialog-overlay:not([inert]), :scope > .pen-tools-popup, :scope > .lightbox-overlay",
    ),
  ];
  for (const el of candidates) {
    if (!isVisibleOverlay(el)) continue;
    if (roots.some((existing) => existing === el || existing.contains(el))) continue;
    roots.push(el);
  }
  return roots;
}

type Bounds = { left: number; top: number; right: number; bottom: number };

type Occluder = {
  el: Element;
  rect: Bounds;
  rank: number;
  order: number;
};

function collectOccluders(roots: Element[]): Occluder[] {
  const seen = new Set<Element>();
  const list: Occluder[] = [];
  let order = 0;
  const add = (el: Element, rank: number) => {
    if (seen.has(el) || !isVisibleOverlay(el)) return;
    seen.add(el);
    const r = el.getBoundingClientRect();
    list.push({
      el,
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      rank,
      order: order++,
    });
  };
  for (const root of roots) {
    for (const el of root.querySelectorAll(".side-panel:not([inert])")) add(el, 10);
    for (const el of root.querySelectorAll(FLOATING_MENU_SELECTOR)) add(el, 15);
    if (window.matchMedia?.(PHONE).matches) {
      for (const el of root.querySelectorAll(".sidebar.sidebar-open")) {
        const { position } = getComputedStyle(el);
        if (position === "absolute" || position === "fixed") add(el, 18);
      }
    }
    if (root.matches(".board-overlay:not([inert])")) add(root, 20);
    for (const el of root.querySelectorAll(".board-overlay:not([inert])")) add(el, 20);
    if (root.matches(".pen-tools-popup")) add(root, 25);
    for (const el of root.querySelectorAll(".pen-tools-popup")) add(el, 25);
    if (root.matches(".dialog-overlay:not([inert]), .lightbox-overlay")) add(root, 30);
    for (const el of root.querySelectorAll(".dialog-overlay:not([inert]), .lightbox-overlay"))
      add(el, 30);
    if (safeClosest(root, ":popover-open") === root) add(root, 40);
    for (const el of safeQueryAll(root, ":popover-open")) add(el, 40);
  }
  return list;
}

function containsRect(outer: Bounds, inner: Bounds, eps = 0.5): boolean {
  return (
    inner.left >= outer.left - eps &&
    inner.right <= outer.right + eps &&
    inner.top >= outer.top - eps &&
    inner.bottom <= outer.bottom + eps
  );
}

function subtractCover(hit: ViewportRect, cover: Bounds): ViewportRect | null {
  const r = toBounds(hit);
  if (!intersect(r, cover)) return hit;
  if (containsRect(cover, r)) return null;
  const candidates: Bounds[] = [
    { left: r.left, top: r.top, right: r.right, bottom: Math.min(r.bottom, cover.top) },
    { left: r.left, top: Math.max(r.top, cover.bottom), right: r.right, bottom: r.bottom },
    { left: r.left, top: r.top, right: Math.min(r.right, cover.left), bottom: r.bottom },
    { left: Math.max(r.left, cover.right), top: r.top, right: r.right, bottom: r.bottom },
  ];
  let best: ViewportRect | null = null;
  let bestArea = 0;
  for (const c of candidates) {
    const width = c.right - c.left;
    const height = c.bottom - c.top;
    if (width <= 0.5 || height <= 0.5) continue;
    const area = width * height;
    if (area > bestArea) {
      bestArea = area;
      best = { left: c.left, top: c.top, width, height };
    }
  }
  return best;
}

type OverflowClip = {
  el: Element;
  clipsX: boolean;
  clipsY: boolean;
};

const CLIP_BOUNDARY_SELECTOR =
  ".board-overlay, .dialog-overlay, .pen-tools-popup, .lightbox-overlay";

function clipBoundaryOf(el: Element, scanRoot?: Element): Element | null {
  return safeClosest(el, ":popover-open") ?? el.closest(CLIP_BOUNDARY_SELECTOR) ?? scanRoot ?? null;
}

// Top-layer popovers and fixed overlays escape outer overflow ancestors; stop
// at their boundary so tracked strips and hit tests do not clip to underlying layout.
function collectOverflowClipAncestors(
  el: Element,
  { scanRoot, rejectTransparent = false }: { scanRoot?: Element; rejectTransparent?: boolean } = {},
): OverflowClip[] | null {
  const clipBoundary = clipBoundaryOf(el, scanRoot);
  if (el === clipBoundary || el === scanRoot) return [];
  if (!rejectTransparent && getComputedStyle(el).position === "fixed") return [];

  const clips: OverflowClip[] = [];
  for (
    let ancestor = el.parentElement;
    ancestor && ancestor !== document.body && ancestor !== document.documentElement;
    ancestor = ancestor.parentElement
  ) {
    if (ancestor === scanRoot) break;
    const isBoundary = ancestor === clipBoundary;
    const cs = getComputedStyle(ancestor);
    if (rejectTransparent && isTransparentHidden(ancestor, cs)) return null;
    const clipsX = Boolean(cs.overflowX) && cs.overflowX !== "visible";
    const clipsY = Boolean(cs.overflowY) && cs.overflowY !== "visible";
    if (clipsX || clipsY) {
      clips.push({ el: ancestor, clipsX, clipsY });
    }
    if (isBoundary || (!rejectTransparent && cs.position === "fixed")) break;
  }
  return clips;
}

function clipRectByAncestors(
  rect: ViewportRect,
  clips: readonly OverflowClip[],
): ViewportRect | null {
  let visible: ViewportRect | null = rect;
  for (const clip of clips) {
    if (!clip.el.isConnected) return null;
    const pr = clip.el.getBoundingClientRect();
    visible = intersect(toBounds(visible), {
      left: clip.clipsX ? pr.left : -Infinity,
      right: clip.clipsX ? pr.right : Infinity,
      top: clip.clipsY ? pr.top : -Infinity,
      bottom: clip.clipsY ? pr.bottom : Infinity,
    });
    if (!visible) return null;
  }
  return visible;
}

// Floating drawers, modals, and top-layer popovers can occupy the same viewport
// pixels as underlying chat/app content. Scan visible body-portaled overlays too
// and clip lower layers behind any higher occluder so background DOM never leaks.
function collectHits(root: Element, box: ViewportRect) {
  const roots = collectScanRoots(root);
  const occluders = collectOccluders(roots);
  const bounds = toBounds(box, EXPAND_HIT_PX);
  const exactBounds = toBounds(box);
  const hits = new Map<Element, ViewportRect>();

  const ownerRankOf = (el: Element) => {
    let rank = 0;
    let order = -1;
    for (const occ of occluders) {
      if (!occ.el.contains(el)) continue;
      if (occ.rank > rank || (occ.rank === rank && occ.order > order)) {
        rank = occ.rank;
        order = occ.order;
      }
    }
    return { rank, order };
  };

  const visit = (el: Element, scanRoot: Element) => {
    if (hits.has(el) || el.closest(REGION_IGNORE_SELECTOR)) return;
    const elRect = el.getBoundingClientRect();
    let hit = intersect(bounds, elRect);
    if (!hit) return;
    const exactHit = intersect(exactBounds, elRect);
    const { rank, order } = ownerRankOf(el);
    for (const occ of occluders) {
      if (occ.el.contains(el)) continue;
      if (occ.rank < rank || (occ.rank === rank && occ.order <= order)) continue;
      if (
        containsRect(occ.rect, exactBounds) ||
        (exactHit && containsRect(occ.rect, toBounds(exactHit)))
      ) {
        return;
      }
      hit = subtractCover(hit, occ.rect);
      if (!hit) return;
    }
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || isTransparentHidden(el, style)) return;
    const clipAncestors = collectOverflowClipAncestors(el, {
      scanRoot,
      rejectTransparent: true,
    });
    if (!clipAncestors) return;
    hit = clipRectByAncestors(hit, clipAncestors);
    if (hit) hits.set(el, hit);
  };

  for (const scanRoot of roots) {
    if (scanRoot !== root) visit(scanRoot, scanRoot);
    for (const el of scanRoot.querySelectorAll("*")) visit(el, scanRoot);
  }
  return hits;
}

function svgBoxCoords(svg: SVGSVGElement, hit: ViewportRect): string | null {
  try {
    const ctm = typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null;
    if (ctm && typeof ctm.inverse === "function") {
      const inv = ctm.inverse();
      const mapPt = (x: number, y: number) => ({
        x: Math.round(inv.a * x + inv.c * y + inv.e),
        y: Math.round(inv.b * x + inv.d * y + inv.f),
      });
      const tl = mapPt(hit.left, hit.top);
      const br = mapPt(hit.left + hit.width, hit.top + hit.height);
      return `SVG(${Math.min(tl.x, br.x)}, ${Math.min(tl.y, br.y)}, ${Math.abs(br.x - tl.x)}×${Math.abs(br.y - tl.y)})`;
    }
  } catch {}
  return null;
}

// A single text node can contain the whole file or chat code block.
function sourceLines(el: Element, hit: ViewportRect) {
  const style = getComputedStyle(el);
  const top =
    hit.top -
    el.getBoundingClientRect().top -
    el.clientTop -
    parseFloat(style.paddingTop) +
    el.scrollTop;
  const lineHeight = parseFloat(style.lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return [];
  const first = Math.max(0, Math.floor(top / lineHeight));
  const last = Math.max(0, Math.ceil((top + hit.height) / lineHeight));
  return (el.textContent ?? "").split("\n", last).slice(first);
}

function collectIntersectingContent(hits: Map<Element, ViewportRect>): {
  lines: string[];
  controls: string[];
  surfaces: string[];
  touchedMessages: Set<Element>;
  primaryEl: Element | null;
} {
  const lines: string[] = [];
  const seenLines = new Set<string>();
  const controls: string[] = [];
  const seenControls = new Set<string>();
  const surfaces: string[] = [];
  const seenSurfaces = new Set<string>();
  const touchedMessages = new Set<Element>();
  let primaryEl: Element | null = null;
  let primaryArea = 0;
  let totalChars = 0;

  const addSurface = (el: Element | null) => {
    if (!el) return;
    const label = surfaceLabelOf(el);
    if (!seenSurfaces.has(label)) {
      seenSurfaces.add(label);
      surfaces.push(label);
    }
    const msg = el.closest(MESSAGE_ROW);
    if (msg) touchedMessages.add(msg);
  };

  const recordPrimary = (el: Element, hit: ViewportRect) => {
    addSurface(el);
    const area = hit.width * hit.height;
    if (area > primaryArea) {
      primaryArea = area;
      primaryEl = el;
    }
  };

  const pushLine = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean || seenLines.has(clean) || totalChars >= MAX_REGION_TEXT) return;
    seenLines.add(clean);
    lines.push(clean.slice(0, MAX_REGION_TEXT - totalChars));
    totalChars += clean.length;
  };

  const range = document.createRange();
  for (const [el, hit] of hits) {
    if (
      el.matches(
        `.chat-header, .sidebar, .input-row, .input-area, .board-page, .usage-page, .dialog, .side-panel, .files-panel, .side-rail, .pen-tools-popup, ${FLOATING_MENU_SELECTOR}`,
      ) ||
      safeClosest(el, ":popover-open") === el
    ) {
      recordPrimary(el, hit);
    }
    if (el.matches(".diff-row")) {
      const numbers = [...el.querySelectorAll(".diff-num")].map((n) => n.textContent).join(":");
      const sign = el.querySelector(".diff-sign")?.textContent ?? "";
      pushLine([numbers, sign, el.querySelector(".diff-code")?.textContent].join(" "));
      recordPrimary(el, hit);
    }
    if (el.matches("pre")) {
      for (const line of sourceLines(el, hit)) pushLine(line);
      recordPrimary(el, hit);
    }
    if (el.closest(".diff-row, pre, .diagram-preview--mermaid")) continue;
    for (const node of el.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      if (![...range.getClientRects()].some((r) => intersect(r, toBounds(hit)))) continue;
      recordPrimary(el, hit);
      const unit = el.closest(SEMANTIC_UNIT_SELECTOR);
      const unitText = unit && hits.has(unit) ? unit.textContent : null;
      pushLine(unitText && unitText.length <= 320 ? unitText : node.textContent);
    }
    if (!el.matches("button, a, textarea, input, select, [role='button'], [aria-label]")) continue;
    recordPrimary(el, hit);
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      const placeholder = el.placeholder?.trim();
      const val = el.value?.trim();
      const desc = val
        ? `Input · ${truncatePreview(val, 40)}`
        : placeholder
          ? `Input · ${placeholder}`
          : "Input";
      if (!seenControls.has(desc)) {
        seenControls.add(desc);
        controls.push(desc);
      }
      continue;
    }
    const label = (
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    if (label && !seenControls.has(label) && !seenLines.has(label)) {
      seenControls.add(label);
      controls.push(label);
    }
  }

  return { lines, controls, surfaces, touchedMessages, primaryEl };
}

function captureImageAddon(img: HTMLImageElement, box: ViewportRect) {
  const naturalW = img.naturalWidth || img.width || 0;
  const naturalH = img.naturalHeight || img.height || 0;
  const contentRect = renderedMediaContentRect(img, naturalW, naturalH);
  const hit = intersect(toBounds(box), toBounds(contentRect));
  if (!hit) return null;

  const crop = normalizeCrop(hit, contentRect);
  const wrap = img.closest(".msg-image-btn, .md-image-btn, .file-image");
  const src = img.getAttribute("src") || "";
  const asset = /^(?:data|blob):/.test(src) ? "" : src.split(/[?#]/)[0];
  const raw = /^\/?api\/file\/raw\?/.test(src) ? new URL(img.src).searchParams : null;
  const scope = raw?.has("project") ? "project" : "ws";
  const source = raw?.get("path")
    ? [raw.has(scope) && `${scope}=${raw.get(scope)}`, raw.get("path")].filter(Boolean).join(" · ")
    : asset;
  const label = img.getAttribute("alt")?.trim() || basenameOf(asset) || "image";
  const msgEl = img.closest(MESSAGE_ROW);
  const blockPath = msgEl && wrap ? domPathOf(msgEl, wrap) : null;

  const canPixelCrop =
    img.complete && naturalW > 0 && naturalH > 0 && isOriginCleanUrl(img.currentSrc || img.src);
  const file = canPixelCrop
    ? canvasToCropFile(img, naturalW, naturalH, crop, `crop-${basenameOf(label) || "region"}.png`)
    : null;

  return {
    crop,
    asset,
    source,
    label,
    file,
    msgEl,
    blockPath,
  };
}

function captureMermaidAddon(mermaidEl: Element, box: ViewportRect) {
  const hostRect = mermaidEl.getBoundingClientRect();
  const hit = intersect(toBounds(box), hostRect);
  if (!hit) return null;

  const crop = normalizeCrop(hit, hostRect);
  const src = (
    mermaidEl.closest(".code-block--diagram")?.querySelector("pre code")?.textContent ?? ""
  ).trim();
  const svg = mermaidEl.querySelector("svg");
  const svgCoords = svg ? svgBoxCoords(svg, hit) : null;

  const labels: string[] = [];
  if (svg) {
    const seen = new Set<string>();
    for (const node of svg.querySelectorAll("text, .nodeLabel, .edgeLabel, .cluster-label")) {
      const r = node.getBoundingClientRect();
      if (!intersect(toBounds(hit, EXPAND_HIT_PX), r)) continue;
      const t = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        labels.push(t);
      }
    }
  }

  return {
    crop,
    src,
    svgCoords,
    labels,
    msgEl: mermaidEl.closest(MESSAGE_ROW),
    blockPath: mermaidEl.closest(MESSAGE_ROW)
      ? domPathOf(mermaidEl.closest(MESSAGE_ROW)!, mermaidEl)
      : null,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function selectorPathOf(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur !== document.body && parts.length < 4) {
    let seg = cur.tagName.toLowerCase();
    if (cur.id) {
      seg += `#${cur.id}`;
      parts.unshift(seg);
      break;
    }
    const cls = [...cur.classList].filter((c) => !c.startsWith("hljs-")).slice(0, 2);
    if (cls.length) seg += `.${cls.join(".")}`;
    parts.unshift(seg);
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

function sanitizeSubtreeHtml(el: Element, hits: Map<Element, ViewportRect>): string {
  // Clone only intersecting branches. Deep cloning the drawer would also
  // serialize unseen files, out-of-view code and preview capabilities.
  function copy(node: Element): Element {
    const clone = node.cloneNode(false) as Element;
    for (const attr of clone.getAttributeNames()) {
      if (attr.startsWith("data-") || ["srcdoc", "src", "href", "value"].includes(attr))
        clone.removeAttribute(attr);
    }
    if (node.matches("pre")) {
      clone.textContent = sourceLines(node, hits.get(node)!).join("\n");
      return clone;
    }
    for (const child of node.childNodes) {
      if (child instanceof Element) {
        if (hits.has(child)) clone.appendChild(copy(child));
      } else if (child.nodeType === Node.TEXT_NODE) {
        clone.append((child.textContent ?? "").slice(0, MAX_DUMP_HTML_CHARS));
      }
    }
    return clone;
  }
  const raw = copy(el).outerHTML;
  return raw.length > MAX_DUMP_HTML_CHARS
    ? `${raw.slice(0, MAX_DUMP_HTML_CHARS)}…<!-- truncated -->`
    : raw;
}

function buildRegionDomDump(
  hits: Map<Element, ViewportRect>,
  box: ViewportRect,
  crop: NormalizedCrop,
  surface: string,
): RegionDomDump {
  const candidates = [...hits.keys()];
  // Keep concise leaf/semantic elements for geometry+styles, capped to avoid bloated dumps.
  const interesting = candidates.filter((el) => {
    if (el.parentElement?.closest("pre")) return false;
    const tag = el.tagName;
    if (
      tag === "BUTTON" ||
      tag === "A" ||
      tag === "TEXTAREA" ||
      tag === "INPUT" ||
      tag === "SELECT" ||
      tag === "IMG" ||
      tag === "SVG" ||
      tag === "PRE" ||
      tag === "CODE" ||
      tag === "TABLE" ||
      tag === "P" ||
      tag === "LI" ||
      /^H[1-6]$/.test(tag)
    ) {
      return true;
    }
    return (
      el.matches(
        `.chat-header, .panel-title, .agents-chip, .sidebar, .task-item, .ws-group-header, .input-area, .input-row, .message, .aside-turn, .step-group, .subagent-item, .side-panel, .files-panel, .diff-row, .code-view, .board-page, .usage-page, .dialog, .pen-tools-popup, ${FLOATING_MENU_SELECTOR}, .diagram-preview--mermaid, .status-chip`,
      ) || safeClosest(el, ":popover-open") === el
    );
  });
  const pickedEls = (interesting.length > 0 ? interesting : candidates).slice(0, MAX_DUMP_ELEMENTS);

  const elements: RegionElementDump[] = pickedEls.map((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const ariaLabel = el.getAttribute("aria-label")?.trim() || undefined;
    const role = el.getAttribute("role")?.trim() || undefined;
    const rawText =
      el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
        ? el.value || el.placeholder || ""
        : el.childElementCount === 0 && !el.closest("pre")
          ? (el.textContent ?? "")
          : "";
    const text = truncatePreview(rawText, 120) || undefined;
    return {
      selector: selectorPathOf(el),
      tag: el.tagName.toLowerCase(),
      ...(el.id ? { id: el.id } : {}),
      classes: [...el.classList],
      ...(ariaLabel ? { ariaLabel } : {}),
      ...(role ? { role } : {}),
      ...(text ? { text } : {}),
      rect: {
        left: round1(r.left),
        top: round1(r.top),
        right: round1(r.right),
        bottom: round1(r.bottom),
        width: round1(r.width),
        height: round1(r.height),
      },
      styles: {
        display: cs.display,
        position: cs.position,
        zIndex: cs.zIndex,
        overflow: cs.overflow,
        padding: cs.padding,
        margin: cs.margin,
        borderRadius: cs.borderRadius,
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        fontSize: cs.fontSize,
        pointerEvents: cs.pointerEvents,
        opacity: cs.opacity,
      },
    };
  });

  // Choose disjoint top-most semantic roots so outerHTML captures full context without duplication.
  const htmlRoots: Element[] = [];
  for (const el of pickedEls) {
    if (el.matches(".main-panel, .messages")) continue;
    if (htmlRoots.some((root) => root.contains(el))) continue;
    for (let i = htmlRoots.length - 1; i >= 0; i--) {
      if (el.contains(htmlRoots[i])) htmlRoots.splice(i, 1);
    }
    htmlRoots.push(el);
    if (htmlRoots.length >= MAX_DUMP_HTML_ROOTS) break;
  }

  return {
    capturedAt: new Date().toISOString(),
    url: typeof window !== "undefined" ? window.location.pathname : "",
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    viewport: readViewportFacts(),
    window: {
      innerWidth: typeof window !== "undefined" ? window.innerWidth : 0,
      innerHeight: typeof window !== "undefined" ? window.innerHeight : 0,
      devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio : 1,
    },
    surface,
    box: {
      left: round1(box.left),
      top: round1(box.top),
      width: round1(box.width),
      height: round1(box.height),
    },
    crop,
    elements,
    html: htmlRoots.map((el) => sanitizeSubtreeHtml(el, hits)),
  };
}

export async function uploadRegionSnapshot(picks: PickItem[]): Promise<string | null> {
  const dumps = picks
    .map((pick, idx) =>
      pick.region?.dump
        ? {
            index: idx + 1,
            intent: pick.intent,
            preview: pick.preview,
            ...pick.region.dump,
          }
        : null,
    )
    .filter((d): d is NonNullable<typeof d> => d !== null);
  if (dumps.length === 0) return null;
  const res = await fetch("debug/snapshot?absolute=1", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      kind: "region_capture",
      takenAt: new Date().toISOString(),
      regions: dumps,
    }),
  });
  if (!res.ok) throw new Error(`Snapshot upload failed: ${res.status}`);
  const data = (await res.json()) as { path?: unknown };
  if (typeof data.path !== "string" || !data.path) throw new Error("Missing snapshot path");
  return data.path;
}

// Anchor a box to the innermost scrollport that fully contains it so selections
// spanning across a container edge do not clip to one side. Drafts may outlive a
// modal or a workspace, so they must not retain detached DOM trees.
function scrollAnchorFor(box: ViewportRect) {
  const bounds = toBounds(box);
  let host = document.elementFromPoint?.(box.left + box.width / 2, box.top + box.height / 2);
  while (host) {
    const style = getComputedStyle(host);
    if (/(auto|scroll)/.test(`${style.overflowX} ${style.overflowY}`)) {
      const rect = host.getBoundingClientRect();
      if (containsRect(rect, bounds)) {
        return {
          host: new WeakRef(host),
          left: box.left - rect.left + host.scrollLeft,
          top: box.top - rect.top + host.scrollTop,
        };
      }
    }
    if (style.position === "fixed" || style.position === "sticky") break;
    host = host.parentElement;
  }
  return undefined;
}

export function trackRegion(strip: HTMLElement, region: RegionMeta) {
  const anchor = region.scrollAnchor;
  const box = region.viewportRect;
  if (!anchor || !box) return;
  const host = anchor.host.deref();
  if (!host?.isConnected) {
    strip.hidden = true;
    return;
  }

  // Resolve clipping ancestors once at setup to avoid getComputedStyle on every scroll frame.
  const clipAncestors = collectOverflowClipAncestors(host) ?? [];

  const update = () => {
    if (!host.isConnected) {
      strip.hidden = true;
      return;
    }
    const rect = host.getBoundingClientRect();
    const left = anchor.left + rect.left - host.scrollLeft;
    const top = anchor.top + rect.top - host.scrollTop;
    const withinHost = intersect(
      rect,
      toBounds({ left, top, width: box.width, height: box.height }),
    );
    const visible = withinHost ? clipRectByAncestors(withinHost, clipAncestors) : null;
    strip.hidden = !visible;
    if (!visible) return;
    strip.style.left = `${visible.left}px`;
    strip.style.top = `${visible.top}px`;
    strip.style.width = `${visible.width}px`;
    strip.style.height = `${visible.height}px`;
  };
  update();
  const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
  if (observer) {
    observer.observe(host);
    for (const clip of clipAncestors) observer.observe(clip.el);
  }
  window.addEventListener("scroll", update, true);
  window.addEventListener("resize", update);
  return () => {
    observer?.disconnect();
    window.removeEventListener("scroll", update, true);
    window.removeEventListener("resize", update);
  };
}

export async function capturePageRegion(
  box: ViewportRect,
  appRoot: Element,
  intent: Intent,
  agents: AgentInfo[],
  messages: Message[],
  workspaceId?: string,
  asides: readonly Workspace[] = [],
): Promise<PickItem | null> {
  if (box.width < 8 || box.height < 8) return null;
  const hits = collectHits(appRoot, box);
  const collected = collectIntersectingContent(hits);
  let bestImg: { el: HTMLImageElement; hit: ViewportRect; score: number } | null = null;
  let mermaidAddon: ReturnType<typeof captureMermaidAddon> = null;
  for (const [el, hit] of hits) {
    if (
      el instanceof HTMLImageElement &&
      !el.closest(
        '.agent-avatar, .avatar-user, .aside-avatar-user, .system-avatar, .quota-logo, .file-icon, [aria-hidden="true"]',
      )
    ) {
      const { width, height } = el.getBoundingClientRect();
      if (
        width < 48 &&
        height < 48 &&
        !el.closest(".msg-image-btn, .md-image-btn, .file-image, .lightbox-overlay")
      )
        continue;
      const selected = intersect(toBounds(hit), toBounds(box));
      if (!selected) continue;
      const score = selected.width * selected.height;
      if (!bestImg || score > bestImg.score) bestImg = { el, hit: selected, score };
    }
    if (!mermaidAddon && el.matches(".diagram-preview--mermaid")) {
      mermaidAddon = captureMermaidAddon(el, box);
    }
  }
  const imgAddon = bestImg ? captureImageAddon(bestImg.el, bestImg.hit) : null;

  let fallbackEl = collected.primaryEl;
  if (!fallbackEl && typeof document.elementFromPoint === "function") {
    fallbackEl = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  }
  if (
    !imgAddon &&
    !mermaidAddon &&
    !collected.lines.length &&
    !collected.controls.length &&
    !fallbackEl
  ) {
    return null;
  }

  const appRect = appRoot.getBoundingClientRect();
  const pageCrop = normalizeCrop(
    box,
    appRect.width > 0 && appRect.height > 0
      ? appRect
      : { left: 0, top: 0, width: window.innerWidth || 390, height: window.innerHeight || 844 },
  );

  // Only anchor visual wash to a single message when the entire selection lives inside that one message.
  const onlyMessage =
    collected.touchedMessages.size === 1 &&
    collected.surfaces.every((s) => s === "Chat" || s === "Tool step")
      ? [...collected.touchedMessages][0]
      : imgAddon?.msgEl && collected.surfaces.length === 0
        ? imgAddon.msgEl
        : mermaidAddon?.msgEl && collected.surfaces.length === 0
          ? mermaidAddon.msgEl
          : null;
  const msgId = onlyMessage ? rowMessageId(onlyMessage) : null;
  const asideId = onlyMessage ? rowAsideId(onlyMessage) : undefined;
  const aside = asideId ? asides.find((ws) => ws.id === asideId) : undefined;
  const sourceWsId = asideId ?? workspaceId;
  const msg = msgId
    ? (asideId ? aside?.messages : messages)?.find((m) => m.id === msgId)
    : undefined;

  const surfaceList = [...collected.surfaces];
  if (imgAddon && !surfaceList.includes("Image")) surfaceList.unshift("Image");
  if (mermaidAddon && !surfaceList.includes("Mermaid")) surfaceList.unshift("Mermaid");
  const surface = surfaceList.length > 0 ? surfaceList.join(" · ") : surfaceLabelOf(fallbackEl);
  const sources = collected.surfaces
    .filter((label) => label !== "Page")
    .map((label) => (label === DIFF_SURFACE ? "Changes" : label));
  const author = msg
    ? messageAuthorOf(msg, aside?.agents ?? agents, !!aside)
    : sources.join(", ") || surfaceLabelOf(fallbackEl);

  const primaryCrop = imgAddon?.crop ?? mermaidAddon?.crop ?? pageCrop;
  const scrollAnchor = scrollAnchorFor(box);
  const nestedScroll = onlyMessage?.contains(scrollAnchor?.host.deref() ?? null);
  const messageRect = onlyMessage && !nestedScroll ? messageRectFor(onlyMessage, box) : undefined;
  const dump = buildRegionDomDump(hits, box, primaryCrop, surface);
  const file = await imgAddon?.file;
  const parts: string[] = [];
  const filePath = [...hits.keys()]
    .find((el) => el.matches(".files-panel"))
    ?.querySelector(".fp-path")?.textContent;
  if (filePath) collected.lines.unshift(filePath);
  if (imgAddon) {
    const { asset, label, crop } = imgAddon;
    // Markdown links to uploads resolve as checkout files. Keep the scoped source literal.
    const citation = ["Source image", label, imgAddon.source].filter(Boolean).join(" · ");
    const fence = "`".repeat(
      1 + Math.max(0, ...(citation.match(/`+/g) ?? []).map((s) => s.length)),
    );
    const source = file ? `${fence} ${citation} ${fence}` : `![${label}](${asset})`;
    parts.push(`${source}\nSelected image region (${formatCropPct(crop)})`);
  }
  if (mermaidAddon) {
    parts.push(
      [
        `Selected Mermaid region (${formatCropPct(mermaidAddon.crop)}${mermaidAddon.svgCoords ? ` · ${mermaidAddon.svgCoords}` : ""})`,
        mermaidAddon.labels.length > 0 ? `Selected nodes · ${mermaidAddon.labels.join(", ")}` : "",
        mermaidAddon.src ? `\`\`\`mermaid\n${mermaidAddon.src}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  if (collected.lines.length > 0 || collected.controls.length > 0 || parts.length === 0) {
    if (parts.length === 0) parts.push(`[${surface} · ${formatCropPct(pageCrop)}]`);
    else parts.push(`[Related page region · ${surface}]`);
    if (collected.lines.length > 0) parts.push(collected.lines.join("\n"));
    if (collected.controls.length > 0) {
      parts.push(`Controls · ${collected.controls.slice(0, 12).join(", ")}`);
    }
  }

  const previewText = imgAddon
    ? imgAddon.label
    : mermaidAddon
      ? mermaidAddon.labels.length > 0
        ? `Mermaid: ${mermaidAddon.labels.join(" · ")}`
        : "Mermaid diagram"
      : (collected.lines[0] ??
        (collected.controls.length > 0 ? `${surface}: ${collected.controls[0]}` : surface));

  return {
    sourceWsId,
    key: `region:${sourceWsId}:${msgId ?? "page"}:${Date.now()}:${Math.round(box.left)}:${Math.round(box.top)}`,
    messageId: msgId ?? "__page__",
    blockPath: imgAddon?.blockPath ?? mermaidAddon?.blockPath ?? null,
    kind: "region",
    intent,
    author,
    markdown: parts.join("\n\n"),
    preview: truncatePreview(previewText),
    region: {
      surface,
      crop: primaryCrop,
      file: file ?? undefined,
      scrollAnchor: messageRect ? undefined : scrollAnchor,
      viewportRect: messageRect ? undefined : box,
      messageRect,
      dump,
    },
  };
}
