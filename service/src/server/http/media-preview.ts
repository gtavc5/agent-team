import { execFile } from "node:child_process";
import { hiddenConsoleOptions } from "../../storage/hidden-console";
import type { FileHandle } from "node:fs/promises";

const MAX_BYTES = 32 * 1024 * 1024;
const imageFormats = new Map([
  ["image/png", "png_pipe"],
  ["image/jpeg", "jpeg_pipe"],
  ["image/webp", "webp_pipe"],
  ["image/gif", "gif_pipe"],
  ["image/bmp", "bmp_pipe"],
]);

export class MediaPreviewCache {
  private readonly entries = new Map<string, Buffer | null>();
  private readonly pending = new Map<string, Promise<Buffer | null>>();
  private bytes = 0;

  async get(file: FileHandle, size: number, tag: string, type: string, width: string) {
    const format = imageFormats.get(type);
    if (!format || !/^(480|960|1200|1600)$/.test(width) || !size || size > MAX_BYTES) return null;
    const key = `${tag}:${format}:${width}`;
    if (this.entries.has(key)) return this.entries.get(key);
    const running = this.pending.get(key);
    if (running) return running;
    if (this.pending.size >= 2) return null;
    const task = convert(file, size, format, width);
    this.pending.set(key, task);
    try {
      const image = await task;
      this.entries.set(key, image);
      this.bytes += image?.length ?? 0;
      // Failed conversions count toward the entry limit too.
      for (const [old, value] of this.entries) {
        if (this.bytes <= MAX_BYTES && this.entries.size <= 128) break;
        this.entries.delete(old);
        this.bytes -= value?.length ?? 0;
      }
      return image;
    } finally {
      this.pending.delete(key);
    }
  }
}

async function convert(file: FileHandle, size: number, format: string, width: string) {
  const source = Buffer.allocUnsafe(size);
  if ((await file.read(source, 0, size, 0)).bytesRead !== size) return null;
  // Force a raster demuxer and pipe-only access: never let uploads select a playlist or URL.
  return new Promise<Buffer | null>((resolve) => {
    const child = execFile(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "pipe",
        "-f",
        format,
        "-threads",
        "1",
        "-max_pixels",
        "40000000",
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-vf",
        `scale='min(${width},iw)':'min(16000,ih)':force_original_aspect_ratio=decrease`,
        "-c:v",
        "libwebp",
        "-quality",
        "80",
        "-f",
        "webp",
        "pipe:1",
      ],
      {
        encoding: "buffer",
        ...hiddenConsoleOptions,
        env: { PATH: process.env.PATH },
        timeout: 10000,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, data) => resolve(!error && data.length ? data : null),
    );
    // A missing binary or early decoder exit can close stdin before the write completes.
    child.stdin?.on("error", () => {}).end(source);
  });
}
