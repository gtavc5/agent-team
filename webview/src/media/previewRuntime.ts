import type {
  PreviewAction,
  PreviewCommand,
  PreviewInk,
  PreviewIntent,
} from "../../../shared/html-preview-bridge";
import { bindInkGestures, isEditable, inkShortcut } from "../ui/inkGestures";
import {
  indexText,
  resolveOffsetAtPoint,
  wordRangeAt,
  endpointExcerpt,
  type TextGeometry,
} from "../ui/textGeometry";
import { capture, visibleText, heading } from "./previewCapture";

const script = document.currentScript!;
const token = script.getAttribute("data-token");
script.removeAttribute("nonce");
script.remove();
const { port1: port, port2 } = new MessageChannel();
if (parent !== window) parent.postMessage({ type: "yaat-preview", token }, "*", [port2]);
const send = (data: PreviewAction | Awaited<ReturnType<typeof capture>>) =>
  port.postMessage(JSON.stringify(data));

let state: PreviewInk = {
  active: false,
  picking: false,
  intent: "ask",
  adjustEdge: null,
  editingKey: null,
  picks: [],
};
let layer: HTMLDivElement | undefined,
  shadow: ShadowRoot | undefined,
  frame = 0;
let geometry: TextGeometry | undefined;
let live: { start: number; end: number; intent: PreviewIntent; key?: never } | null = null;
const range = document.createRange();
const colors = { ask: "#cf941c", adopt: "#269958", fix: "#dc4055" };
function index(): TextGeometry {
  const body = document.body;
  // A reveal or in-flight stroke can outlive the body. Do not reuse detached text.
  if (!body) return { root: document.documentElement, text: "", runs: [] };
  // MutationObserver attaches on DOMContentLoaded; never cache partial body text before then.
  if (document.readyState === "loading") return indexText(body, visibleText);
  if (geometry?.root !== body) geometry = indexText(body, visibleText);
  return geometry;
}
function rects(start: number, end: number) {
  const result = [];
  for (const run of index().runs) {
    if (run.end <= start) continue;
    if (run.start >= end) break;
    range.setStart(run.node, Math.max(0, start - run.start));
    range.setEnd(run.node, Math.min(run.end, end) - run.start);
    for (const r of range.getClientRects()) if (r.width && r.height) result.push(r);
  }
  return result;
}
function word(x: number, y: number) {
  const text = index();
  const point = resolveOffsetAtPoint(text, x, y);
  if (!point?.exact) return null;
  const hit = wordRangeAt(text.text, point.offset);
  if (
    !hit ||
    !rects(hit.start, hit.end).some(
      (r) => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 2 && y <= r.bottom + 2,
    )
  )
    return null;
  return hit;
}
function paint(arrival?: string) {
  if (!document.body || !state.active || (!state.picks.length && !live)) {
    layer?.remove();
    return;
  }
  if (!layer) {
    layer = document.createElement("div");
    layer.style.cssText =
      "all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;overflow:hidden!important";
    shadow = layer.attachShadow({ mode: "closed" });
  }
  shadow!.replaceChildren();
  for (const pick of live ? [...state.picks, live] : state.picks) {
    const focus = pick.key === state.editingKey,
      color = colors[pick.intent];
    for (const r of rects(pick.start, pick.end)) {
      if (r.bottom < 0 || r.top > innerHeight) continue;
      const strip = document.createElement("div");
      Object.assign(strip.style, {
        position: "absolute",
        left: r.left + "px",
        top: r.top + "px",
        width: r.width + "px",
        height: r.height + "px",
        background: color + (pick.intent === "fix" ? "48" : "3d"),
        borderRadius: "3px",
        opacity: state.editingKey && !focus && pick !== live ? ".38" : "1",
        outline: focus ? "1px solid " + color + "b0" : "",
      });
      shadow!.append(strip);
      if (
        arrival &&
        pick.key === arrival &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        strip.animate(
          [
            { opacity: 0.6, transform: "scaleY(1.14)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 220, easing: "ease-out" },
        );
    }
  }
  if (!shadow!.childElementCount) layer.remove();
  else if (!layer.isConnected) document.documentElement.append(layer);
}
function schedule() {
  if (frame || !state.active) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    paint();
  });
}
function jump(key: string) {
  const pick = state.picks.find((p) => p.key === key);
  if (!pick) return;
  const r = rects(pick.start, pick.end)[0];
  if (!r) return;
  const delta = r.top + r.height / 2 - innerHeight / 2;
  const smooth = Math.abs(delta) > 1 && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const arrival = () => {
    if (state.editingKey === key) paint(key);
  };
  const before = scrollY;
  if (
    smooth &&
    (delta < 0 ? before > 0 : before + innerHeight < document.documentElement.scrollHeight)
  ) {
    addEventListener("scrollend", arrival, { once: true });
    scrollBy({ top: delta, behavior: "smooth" });
  } else {
    scrollBy({ top: delta, behavior: "instant" });
    arrival();
  }
}
type Span = { start: number; end: number };
let anchor: Span;
function cancel() {
  if (!live) return;
  live = null;
  send({ type: "live", excerpt: "" });
  schedule();
}
function update(head: Span) {
  const start = Math.min(anchor.start, head.start),
    end = Math.max(anchor.end, head.end);
  if (live?.start === start && live.end === end) return;
  live = { start, end, intent: state.intent };
  send({ type: "live", excerpt: endpointExcerpt(index().text, head.end) });
  schedule();
}
function finish({ start, end }: Span, tap: boolean) {
  cancel();
  const current = state.picks.find((p) => p.key === state.editingKey);
  if (current && state.adjustEdge) {
    if (state.adjustEdge === "start") end = current.end;
    else start = current.start;
  } else if (tap) {
    const hit = state.picks.find((p) => p.start < end && p.end > start);
    if (hit || state.editingKey) {
      send({ type: "edit", key: hit?.key ?? null });
      return;
    }
  }
  if (end <= start || end - start > 16000) return;
  const node = index().runs.find((r) => r.end > start)?.node;
  if (node)
    send({
      type: "stroke",
      start,
      end,
      exact: index().text.slice(start, end),
      heading: heading(node),
    });
}

const cancelGesture = bindInkGestures<Span>(
  document.documentElement,
  {
    hit(target, x, y) {
      if (!state.active || isEditable(target) || !document.body) return null;
      const hit = word(x, y);
      if (
        hit &&
        document.activeElement instanceof HTMLElement &&
        isEditable(document.activeElement)
      )
        document.activeElement.blur();
      return hit;
    },
    tap(hit) {
      finish(hit, true);
    },
    begin(hit) {
      anchor = hit;
      update(hit);
      return true;
    },
    move(x, y) {
      const head = word(x, y);
      if (head) update(head);
    },
    finish() {
      if (live) finish(live, false);
    },
    cancel,
  },
  new AbortController().signal,
);
for (const type of ["click", "selectstart", "dragstart", "contextmenu"])
  addEventListener(
    type,
    (e) => {
      if (state.active && !isEditable(e.target)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );
addEventListener(
  "keydown",
  (e) => {
    if (!state.picking || !e.isTrusted) return;
    const key = inkShortcut(e);
    if (!key) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (live && key === "Escape") cancelGesture();
    else send({ type: "shortcut", key });
  },
  true,
);
addEventListener("scroll", schedule, true);
addEventListener("resize", schedule);
const loadingObserver =
  document.readyState === "loading"
    ? new MutationObserver((records) => {
        if (
          records.some(
            (r) => r.type === "characterData" || Array.from(r.addedNodes).some((n) => n !== layer),
          )
        )
          schedule();
      })
    : undefined;
loadingObserver?.observe(document.documentElement, {
  subtree: true,
  childList: true,
  characterData: true,
});
addEventListener("DOMContentLoaded", () => {
  loadingObserver?.disconnect();
  if (!document.body) return;
  const reindex = () => {
    geometry = undefined;
    schedule();
  };
  new MutationObserver(reindex).observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  new ResizeObserver(schedule).observe(document.body);
  // Incoming picks may have indexed only the text before a blocking script.
  reindex();
});
port.onmessage = ({ data }: MessageEvent<PreviewCommand>) => {
  if (data.type === "ink") {
    state = data.state;
    if (!state.active) cancelGesture();
    paint();
  } else if (data.type === "box") void capture(data.id, data.box).then(send);
  else if (data.type === "yaat-pick-jump") jump(data.key);
};
