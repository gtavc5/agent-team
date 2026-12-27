import { isUploadImage } from "../../../shared/ws-protocol";
import type { MessageAttachment } from "../domain/client";

const PART_BYTES = 3_700_000;
const PI_BYTES = 12 * 1024 * 1024;
const SLICE_LONG = 1536;
const OVERLAP = 64;
const STEP = SLICE_LONG - OVERLAP;
const MAX_PARTS = 8;

type Rect = { x: number; y: number; width: number; height: number };
type Part = { name: string; blob?: Blob; uploaded?: MessageAttachment };
export type PendingImage = { kind: "image"; preview: string; name: string } & (
  { file: File } | { file: null; parts: Part[] }
);

// The File survives draft edits and moves, including Box picks. Keep successful
// part URLs across a failed upload or send, but never beyond the source's lifetime.
const encoded = new WeakMap<File, Part[]>();

export function restoreImages(images: MessageAttachment[]): PendingImage[] {
  const result: PendingImage[] = [];
  for (let i = 0; i < images.length;) {
    const first = images[i];
    const start = /^(.+) \(1\/([2-8])\)\.(?:jpg|png)$/.exec(first.name);
    const count = Number(start?.[2] ?? 1);
    let run = images.slice(i, i + count);
    if (
      start &&
      (run.length !== count ||
        !run.every(({ name }, j) => {
          const stem = `${start[1]} (${j + 1}/${count})`;
          return name === `${stem}.jpg` || name === `${stem}.png`;
        }))
    )
      run = [first];
    result.push({
      kind: "image",
      file: null,
      preview: first.url,
      name: run.length > 1 ? start![1] : first.name,
      parts: run.map((uploaded) => ({ name: uploaded.name, uploaded })),
    });
    i += run.length;
  }
  return result;
}

function plan(rect: Rect) {
  const { width, height } = rect;
  const long = Math.max(width, height),
    short = Math.min(width, height);
  if (!short) throw Error("Image has no size");
  if (long <= 2048 || long / short <= 2.5) return [{ rect, scale: Math.min(1, 2000 / long) }];
  const scale = Math.min(1, 1024 / short, (SLICE_LONG + STEP * (MAX_PARTS - 1)) / long);
  const span = SLICE_LONG / scale;
  const count = Math.min(MAX_PARTS, Math.ceil((long * scale - OVERLAP) / STEP));
  return Array.from({ length: count }, (_, i) => {
    // Spread the overlap evenly and anchor the last slice to the far edge.
    const offset = ((long - span) * i) / (count - 1);
    return {
      rect:
        height > width
          ? { ...rect, y: rect.y + offset, height: span }
          : { ...rect, x: rect.x + offset, width: span },
      scale,
    };
  });
}

async function draw(
  img: HTMLImageElement,
  rect: Rect,
  scale: number,
  limit: number | "lossless" = PART_BYTES,
) {
  // HTMLCanvasElement.toBlob can wait for a main-thread idle slot per slice.
  const canvas =
    typeof OffscreenCanvas === "function" && "convertToBlob" in OffscreenCanvas.prototype
      ? new OffscreenCanvas(1, 1)
      : document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw Error("Image canvas unavailable");
  try {
    let width = Math.max(1, Math.round(rect.width * scale));
    let height = Math.max(1, Math.round(rect.height * scale));
    for (;;) {
      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, width, height);
      let type = "image/png";
      if (limit !== "lossless") {
        type = "image/jpeg";
        const pixels = ctx.getImageData(0, 0, width, height).data;
        for (let i = 3; i < pixels.length; i += 4)
          if (pixels[i] !== 255) {
            type = "image/png";
            break;
          }
      }
      const blob =
        "convertToBlob" in canvas
          ? await canvas.convertToBlob({ type, quality: 0.9 })
          : await new Promise<Blob>((resolve, reject) =>
              canvas.toBlob(
                (b) => (b ? resolve(b) : reject(Error("Could not encode image"))),
                type,
                0.9,
              ),
            );
      if (limit === "lossless" || blob.size <= limit) return blob;
      if (width === 1 && height === 1) throw Error("Image exceeds the upload limit");
      width = Math.max(1, Math.floor(width * 0.75));
      height = Math.max(1, Math.floor(height * 0.75));
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function slice(img: HTMLImageElement, rect: Rect, name: string) {
  const slices = plan(rect);
  const parts: Part[] = [];
  const base = name.replace(/\.[^.]*$/, "") || "image";
  for (const { rect, scale } of slices) {
    const blob = await draw(img, rect, scale);
    const ext = blob.type === "image/png" ? "png" : "jpg";
    parts.push({
      name: slices.length === 1 ? name : `${base} (${parts.length + 1}/${slices.length}).${ext}`,
      blob,
    });
  }
  return parts;
}

export async function cropImage(img: HTMLImageElement, rect: Rect, name: string) {
  // Keep ordinary selections lossless until send. Large crops must never
  // materialize a full-size intermediate canvas, even at capture time.
  if (Math.max(rect.width, rect.height) <= 2048)
    return new File([await draw(img, rect, 1, "lossless")], name, { type: "image/png" });
  const parts = await slice(img, rect, name);
  const preview = parts[0].blob!;
  const file = new File([preview], name, { type: preview.type });
  encoded.set(file, parts);
  return file;
}

async function decode<T>(blob: Blob, read: (img: HTMLImageElement, rect: Rect) => Promise<T>) {
  const img = new Image();
  img.src = URL.createObjectURL(blob);
  try {
    await img.decode();
    return await read(img, { x: 0, y: 0, width: img.naturalWidth, height: img.naturalHeight });
  } finally {
    URL.revokeObjectURL(img.src);
  }
}

async function fitPi(parts: Part[]) {
  // A cancelled message carries URLs only. Reuse the original upload unless
  // the whole prompt actually needs a smaller representation.
  for (const part of parts) {
    if (part.blob) continue;
    const url = part.uploaded!.url;
    if (!isUploadImage(url)) throw Error("Invalid image upload URL");
    const response = await fetch(url);
    if (!response.ok) throw Error(`Could not read ${part.name}`);
    part.blob = await response.blob();
  }
  while (
    parts.reduce((sum, p) => sum + p.blob!.size, 0) > PI_BYTES ||
    parts.some((p) => p.blob!.size > PART_BYTES)
  ) {
    const largest = parts.reduce((a, b) => (a.blob!.size >= b.blob!.size ? a : b));
    const original = largest.blob!;
    largest.blob = await decode(original, (img, rect) =>
      draw(
        img,
        rect,
        Math.min(0.75, 2000 / Math.max(rect.width, rect.height)),
        Math.min(PART_BYTES, original.size - 1),
      ),
    );
    largest.uploaded = undefined;
  }
}

export async function uploadImages(images: PendingImage[], crops: File[], usesPi: () => boolean) {
  const groups: Part[][] = [];
  for (const input of [...images, ...crops]) {
    if ("parts" in input) {
      groups.push(input.parts);
      continue;
    }
    const file = "file" in input ? input.file : input;
    let parts = encoded.get(file);
    if (!parts) {
      parts = await decode(file, (img, rect) => slice(img, rect, file.name));
      encoded.set(file, parts);
    }
    groups.push(parts);
  }
  const parts = groups.flat();
  if (parts.length) {
    // A backend change may arrive while the original uploads are in flight.
    let pi = usesPi();
    for (;;) {
      if (pi) await fitPi(parts);
      for (const part of parts) part.uploaded ??= await uploadPart(part.name, part.blob!);
      if (pi || !usesPi()) break;
      pi = true;
    }
  }
  return groups.map((group) => group.map((part) => part.uploaded!));
}

async function uploadPart(name: string, blob: Blob): Promise<MessageAttachment> {
  const res = await fetch("upload", {
    method: "POST",
    headers: {
      "Content-Type": blob.type,
      "X-Filename": encodeURIComponent(name),
    },
    credentials: "include",
    body: blob,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  const { url } = (await res.json()) as { url?: unknown };
  if (typeof url !== "string" || !isUploadImage(url)) throw Error("Invalid image upload response");
  return { name, url };
}

export async function uploadFile(file: File): Promise<MessageAttachment> {
  const res = await fetch(`api/upload?filename=${encodeURIComponent(file.name)}`, {
    method: "POST",
    credentials: "include",
    body: file,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  const { url } = (await res.json()) as { url?: unknown };
  if (typeof url !== "string" || !url.startsWith("uploads/file-"))
    throw new Error("Invalid file upload response");
  return { name: file.name, url };
}
