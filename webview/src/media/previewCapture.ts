import type { PreviewRect } from "../../../shared/html-preview-bridge";

export function visibleText(parent: Element) {
  return (
    !parent.closest(excluded) &&
    parent.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false
  );
}
const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const excluded = "script,style,template,noscript,textarea,select,input,[hidden],[inert]";
const range = document.createRange();
function texts(root: Element) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let n; (n = walker.nextNode());) {
    if (n instanceof Text && n.data.trim() && n.parentElement && visibleText(n.parentElement))
      nodes.push(n);
  }
  return nodes;
}
export function heading(node: Node) {
  let title = "";
  for (const h of document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")) {
    if (h !== node && !(h.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
    if (h.getClientRects().length) title = clean(h.innerText).slice(0, 240);
  }
  return title;
}
const bounds = (r: DOMRect) => ({ left: r.left, top: r.top, width: r.width, height: r.height });
const hits = (b: PreviewRect, r: DOMRect) =>
  r.width > 0 &&
  r.height > 0 &&
  r.right > b.left &&
  r.bottom > b.top &&
  r.left < b.left + b.width &&
  r.top < b.top + b.height;
async function crop(svg: SVGSVGElement, b: PreviewRect) {
  const rect = svg.getBoundingClientRect();
  const left = Math.max(b.left, rect.left),
    top = Math.max(b.top, rect.top);
  const width = Math.ceil(Math.min(b.left + b.width, rect.right) - left);
  const height = Math.ceil(Math.min(b.top + b.height, rect.bottom) - top);
  if (
    width <= 0 ||
    height <= 0 ||
    width * height > 4e6 ||
    rect.width * rect.height > 16e6 ||
    Math.max(rect.width, rect.height) > 8192 ||
    svg.querySelector("script,foreignObject,image")
  )
    return "";
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute("width", String(rect.width));
  copy.setAttribute("height", String(rect.height));
  const xml = new XMLSerializer().serializeToString(copy);
  if (xml.length > 1e6 || /(?:href\s*=\s*['"](?!#)|url\(\s*[^#]|@import)/i.test(xml)) return "";
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas
    .getContext("2d")!
    .drawImage(img, rect.left - left, rect.top - top, rect.width, rect.height);
  const png = canvas.toDataURL("image/png");
  return png.length <= 2000000 ? png : "";
}
// A text node may span the entire article. Restrict wrapped paragraphs to
// the lines under the box rather than citing the beginning of the node.
function excerpt(node: Text, box: PreviewRect) {
  range.selectNodeContents(node);
  const rows = [...range.getClientRects()];
  const selected = rows.filter((r) => hits(box, r));
  if (!selected.length) return "";
  if (rows.length === selected.length) return clean(node.data.slice(0, 2400));
  function offset(y: number) {
    let lo = 0,
      hi = node.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      range.setStart(node, mid);
      range.setEnd(node, mid + 1);
      if (range.getBoundingClientRect().top < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const start = offset(selected[0].top - 0.5);
  return clean(node.data.slice(start, Math.min(start + 2400, offset(selected.at(-1)!.top + 0.5))));
}
export async function capture(id: number, box: PreviewRect) {
  // The bridge accepts requests while the document is still parsing its head.
  const body = document.body;
  if (!body) return { type: "box" as const, id, result: null, png: "" };
  const elements = [],
    lines = [],
    fragments = [];
  const selected = new Map<Element, string>();
  let first: Text | undefined,
    svg: SVGSVGElement | undefined,
    coords = "";
  for (const n of texts(body)) {
    const text = excerpt(n, box);
    if (!text) continue;
    first ||= n;
    lines.push(text);
    const el = n.parentElement!;
    selected.set(el, ((selected.get(el) || "") + " " + text).trim());
    if (selected.size >= 60 || lines.length >= 200) break;
  }
  for (const el of document.querySelectorAll(
    "svg, img, button, figure, p, li, table, td, section, article, h1,h2,h3,h4,h5,h6",
  )) {
    if (
      !hits(box, el.getBoundingClientRect()) ||
      el.closest(excluded) ||
      el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false
    )
      continue;
    if (!svg && el instanceof SVGSVGElement) svg = el;
    if (selected.size < 60 && !selected.has(el)) selected.set(el, "");
  }
  for (const [el, value] of selected) {
    const tag = el.localName.slice(0, 48),
      id = (Element.prototype.getAttribute.call(el, "id") ?? "").slice(0, 120),
      classes = [...el.classList].slice(0, 8).map((c) => c.slice(0, 80));
    const selector = tag + (id ? "#" + id : classes.map((c) => "." + c).join(""));
    const cs = getComputedStyle(el),
      styles: Record<string, string> = {};
    for (const k of [
      "display",
      "position",
      "color",
      "backgroundColor",
      "fontSize",
      "fontWeight",
      "lineHeight",
      "padding",
      "margin",
      "borderRadius",
      "fill",
      "stroke",
    ] as const)
      styles[k] = cs[k].slice(0, 128);
    const text = value.slice(0, 320);
    elements.push({
      tag,
      id,
      classes,
      selector,
      text,
      rect: bounds(el.getBoundingClientRect()),
      styles,
    });
    // Serialize inert text and identity only, never a subtree, handlers, URLs or page CSS.
    if (
      /^(p|div|span|strong|em|a|li|section|article|h[1-6]|td|button|svg|text|figure|time|code|pre)$/.test(
        tag,
      )
    ) {
      const clone = document.createElement(tag);
      if (id) clone.id = id;
      if (classes.length) clone.className = classes.join(" ");
      clone.textContent = text;
      fragments.push(clone.outerHTML);
    }
  }
  if (svg)
    try {
      const inverse = svg.getScreenCTM()!.inverse();
      const point = (x: number, y: number) => new DOMPoint(x, y).matrixTransform(inverse);
      const p = point(box.left, box.top),
        q = point(box.left + box.width, box.top + box.height);
      coords = "SVG(" + [p.x, p.y, q.x - p.x, q.y - p.y].map(Math.round).join(", ") + ")";
    } catch {}
  const result = {
    elements,
    text: clean(lines.join(" ")).slice(0, 2400),
    heading: heading(first || svg || body),
    html: fragments.join("\n").slice(0, 16000),
    svg: coords,
    scrollX,
    scrollY,
  };
  const png = svg
    ? await Promise.race([
        crop(svg, box).catch(() => ""),
        new Promise<string>((resolve) => setTimeout(() => resolve(""), 600)),
      ])
    : "";
  return { type: "box" as const, id, result, png };
}
