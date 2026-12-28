import type {
  PreviewAction,
  PreviewCapture,
  PreviewCommand,
  PreviewInk,
  PreviewRect,
} from "../../../shared/html-preview-bridge";
import type { HtmlViewportPreset } from "./htmlPreviewPolicy";

type Frame = {
  id: string;
  label: string;
  viewport: HtmlViewportPreset;
  pending: Map<number, Pending>;
  send: (command: PreviewCommand) => void;
};
export type FrameCapture = PreviewCapture & {
  label: string;
  viewport: HtmlViewportPreset;
  box: PreviewRect;
  file?: File;
};
type Pending = { resolve: (value: FrameCapture | null) => void; box: PreviewRect };
const frames = new Map<HTMLIFrameElement, Frame>();
export type PreviewListener = {
  ink: (id: string) => PreviewInk;
  action: (frame: Frame, action: PreviewAction) => void;
};
let listener: PreviewListener | undefined;
let sequence = 0;

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function text(x: unknown, max: number): x is string {
  return typeof x === "string" && x.length <= max && !/html-preview\/[\w-]{43}\//i.test(x);
}
function number(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 1e8;
}
function actionOf(data: Record<string, unknown>): PreviewAction | null {
  const { type, key, excerpt, start, end, exact, heading } = data;
  if (type === "live" && text(excerpt, 80)) return { type, excerpt };
  if (
    type === "shortcut" &&
    (key === "Escape" || key === "b" || key === "1" || key === "2" || key === "3" || key === "undo")
  )
    return { type, key };
  if (type === "edit" && (key === null || text(key, 128))) return { type, key };
  if (
    type === "stroke" &&
    number(start) &&
    number(end) &&
    Number.isInteger(start) &&
    start >= 0 &&
    text(exact, 16000) &&
    exact.trim() &&
    end - start === exact.length &&
    text(heading, 240)
  )
    return { type, start, end, exact, heading };
  return null;
}
function captureOf(value: unknown): PreviewCapture | null {
  if (!record(value)) return null;
  const { heading, text: body, html, svg, scrollX, scrollY, elements: raw } = value;
  if (
    !text(heading, 240) ||
    !text(body, 2400) ||
    !text(html, 16000) ||
    !text(svg, 128) ||
    !number(scrollX) ||
    !number(scrollY) ||
    !Array.isArray(raw) ||
    raw.length > 60
  )
    return null;
  const elements: PreviewCapture["elements"] = [];
  for (const element of raw) {
    if (!record(element)) return null;
    const { tag, id, classes, selector, text: content, rect, styles } = element;
    if (
      !text(tag, 48) ||
      !text(id, 120) ||
      !text(selector, 1024) ||
      !text(content, 320) ||
      !Array.isArray(classes) ||
      classes.length > 8 ||
      !classes.every((c) => text(c, 80)) ||
      !record(rect) ||
      !record(styles)
    )
      return null;
    const { left, top, width, height } = rect;
    if (
      !number(left) ||
      !number(top) ||
      !number(width) ||
      !number(height) ||
      width < 0 ||
      height < 0
    )
      return null;
    const entries = Object.entries(styles);
    if (
      entries.length > 12 ||
      !entries.every(([k, v]) => /^[a-zA-Z]{1,24}$/.test(k) && text(v, 128))
    )
      return null;
    elements.push({
      tag,
      id,
      classes,
      selector,
      text: content,
      rect: { left, top, width, height },
      styles: Object.fromEntries(entries) as Record<string, string>,
    });
  }
  return { heading, text: body, html, svg, scrollX, scrollY, elements };
}
function cropFile(png: unknown): File | undefined {
  const prefix = "data:image/png;base64,";
  if (typeof png !== "string" || png.length > 2000000 || !png.startsWith(prefix + "iVBORw0KGgo"))
    return;
  try {
    const bytes = Uint8Array.from(atob(png.slice(prefix.length)), (c) => c.charCodeAt(0));
    const header = new DataView(bytes.buffer);
    const w = header.getUint32(16),
      h = header.getUint32(20);
    if (header.getUint32(12) !== 0x49484452 || !w || !h || w * h > 4000000 || Math.max(w, h) > 8192)
      return;
    return new File([bytes], "html-region.png", { type: "image/png" });
  } catch {
    return;
  }
}

const idle: PreviewInk = {
  active: false,
  picking: false,
  intent: "ask",
  editingKey: null,
  adjustEdge: null,
  picks: [],
};
function sync(frame: Frame) {
  frame.send({ type: "ink", state: listener?.ink(frame.id) ?? idle });
}
export function refreshPreviewInk() {
  frames.forEach(sync);
}
export function listenToPreviews(next: PreviewListener) {
  listener = next;
  return () => {
    if (listener !== next) return;
    listener = undefined;
    refreshPreviewInk();
  };
}
export function bindPreview(el: HTMLIFrameElement, token: string, id: string, label: string) {
  let port: MessagePort | undefined;
  const pending = new Map<number, Pending>();
  const frame: Frame = {
    id,
    label,
    viewport: "responsive",
    pending,
    send: (command) => port?.postMessage(command),
  };
  frames.set(el, frame);
  function connect(event: MessageEvent<unknown>) {
    if (
      port ||
      event.source !== el.contentWindow ||
      event.origin !== "null" ||
      !record(event.data) ||
      event.data.type !== "yaat-preview" ||
      event.data.token !== token ||
      event.ports.length !== 1
    )
      return;
    port = event.ports[0];
    port.onmessage = ({ data: raw }) => {
      if (typeof raw !== "string" || raw.length > 2400000) return;
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
      if (!record(data)) return;
      if (data.type === "box" && number(data.id)) {
        const request = pending.get(data.id);
        if (!request) return;
        const capture = captureOf(data.result);
        request.resolve(
          capture
            ? {
                ...capture,
                label,
                viewport: frame.viewport,
                box: request.box,
                file: cropFile(data.png),
              }
            : null,
        );
      } else {
        const action = actionOf(data);
        if (action) listener?.action(frame, action);
      }
    };
    sync(frame);
  }
  window.addEventListener("message", connect);
  return () => {
    window.removeEventListener("message", connect);
    port?.close();
    frames.delete(el);
    for (const req of pending.values()) req.resolve(null);
  };
}
export function setPreviewViewport(el: HTMLIFrameElement, viewport: HtmlViewportPreset) {
  const frame = frames.get(el);
  if (frame) frame.viewport = viewport;
}
export function jumpToPreview(id: string, key: string) {
  for (const [el, frame] of frames) {
    if (frame.id !== id) continue;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    frame.send({ type: "yaat-pick-jump", key });
  }
}
export function capturePreview(
  el: HTMLIFrameElement,
  hit: PreviewRect,
): Promise<FrameCapture | null> {
  const frame = frames.get(el);
  if (!frame || !el.offsetWidth || !el.offsetHeight) return Promise.resolve(null);
  const rect = el.getBoundingClientRect();
  const sx = el.offsetWidth / rect.width,
    sy = el.offsetHeight / rect.height;
  const box = {
    left: (hit.left - rect.left) * sx - el.clientLeft,
    top: (hit.top - rect.top) * sy - el.clientTop,
    width: hit.width * sx,
    height: hit.height * sy,
  };
  const id = ++sequence;
  const { pending } = frame;
  return new Promise((resolve) => {
    const finish = (result: FrameCapture | null) => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), 900);
    pending.set(id, { box, resolve: finish });
    frame.send({ type: "box", box, id });
  });
}
