const SLICE_LONG = 1536;
const OVERLAP = 64;
const STEP = SLICE_LONG - OVERLAP;
const MAX_PARTS = 8;

type Rect = { x: number; y: number; width: number; height: number };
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

export async function draw(
  img: HTMLImageElement,
  rect: Rect,
  scale: number,
  limit: number | "lossless",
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

export async function slice(img: HTMLImageElement, rect: Rect, name: string, limit: number) {
  const slices = plan(rect);
  const parts: { name: string; blob: Blob }[] = [];
  const base = name.replace(/\.[^.]*$/, "") || "image";
  for (const { rect, scale } of slices) {
    const blob = await draw(img, rect, scale, limit);
    const ext = blob.type === "image/png" ? "png" : "jpg";
    parts.push({
      name: slices.length === 1 ? name : `${base} (${parts.length + 1}/${slices.length}).${ext}`,
      blob,
    });
  }
  return parts;
}
