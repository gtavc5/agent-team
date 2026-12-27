import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "./layout";
import { readRegularUnderRoot } from "./regular";

export function writeAtomicText(file: string, text: string, beforeRename?: () => void): void {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "wx", PRIVATE_FILE_MODE);
    fs.writeFileSync(fd, text, "utf8");
    if (process.platform !== "win32") fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    beforeRename?.();
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
  }
}

export class StreamSizeLimit extends Error {}

export async function writeAtomicStream(
  dir: string,
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  limit: number,
  filename: string | ((header: Buffer) => string),
  { headerBytes = 0, signal }: { headerBytes?: number; signal?: AbortSignal } = {},
): Promise<{ file: string; size: number }> {
  const temporary = path.join(dir, ".stream-" + randomBytes(16).toString("hex") + ".tmp");
  const prefix = Buffer.alloc(headerBytes);
  let size = 0;
  signal?.throwIfAborted();
  const handle = await fs.promises.open(temporary, "wx", PRIVATE_FILE_MODE);
  try {
    try {
      for await (const bytes of source) {
        signal?.throwIfAborted();
        if (size + bytes.byteLength > limit) throw new StreamSizeLimit("Too large");
        if (size < prefix.length) prefix.set(bytes.subarray(0, prefix.length - size), size);
        size += bytes.byteLength;
        for (let offset = 0; offset < bytes.byteLength;) {
          const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
          if (bytesWritten === 0) throw new Error("Could not write streamed file");
          offset += bytesWritten;
        }
      }
      signal?.throwIfAborted();
      await handle.sync();
    } finally {
      await handle.close();
    }
    const name = typeof filename === "string" ? filename : filename(prefix.subarray(0, size));
    const file = path.join(dir, name);
    signal?.throwIfAborted();
    await fs.promises.rename(temporary, file);
    return { file, size };
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

/** Read optional JSON written by YAAT or host tools; malformed and inaccessible files are errors. */
export function readJson<T>(file: string, name?: string, root?: string): T | undefined {
  try {
    const target = name ? path.join(file, name) : file;
    const text = root
      ? readRegularUnderRoot(root, target, (fd) => fs.readFileSync(fd, "utf8"))
      : fs.readFileSync(target, "utf8");
    return JSON.parse(text.replace(/^\uFEFF/, "")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
export function writeAtomicJson(file: string, value: unknown, beforeRename?: () => void): void {
  ensurePrivateDir(path.dirname(file));
  writeAtomicText(file, `${JSON.stringify(value, null, 2)}\n`, beforeRename);
}
