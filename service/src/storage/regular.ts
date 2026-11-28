import * as fs from "node:fs";

export class InvalidRegularFile extends Error {}
/** Read a private regular file through its verified descriptor, never a FIFO or a link. */
export function readRegular<T>(file: string, read: (fd: number, size: number) => T) {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    // Windows does not provide O_NOFOLLOW. Compare the path with the opened object there.
    const own = process.platform === "win32" ? fs.lstatSync(file, { bigint: true }) : stat;
    if (!own.isFile() || stat.nlink !== 1n || own.dev !== stat.dev || own.ino !== stat.ino)
      throw new InvalidRegularFile(`Not a private regular file: ${file}`);
    return read(fd, Number(stat.size));
  } finally {
    fs.closeSync(fd);
  }
}

/** With a limit error, require the complete stable file. Otherwise retain a bounded prefix. */
export function readBounded(file: string, limit: number, limitError?: string) {
  return readRegular(file, (fd, size) => {
    const truncated = size > limit;
    if (truncated && limitError) throw new InvalidRegularFile(limitError);
    const bytes = Buffer.alloc(Math.min(size, limit));
    let n = 0;
    while (n < bytes.length) {
      const count = fs.readSync(fd, bytes, n, bytes.length - n, n);
      if (!count) break;
      n += count;
    }
    if (limitError && (n !== size || fs.fstatSync(fd).size !== size))
      throw new InvalidRegularFile("File changed while reading");
    return { bytes: bytes.subarray(0, n), truncated };
  });
}
