import { fstatSync, readSync } from "node:fs";
import { acpTranscriptRelativeParts } from "../../storage/layout";
import { readRegularFromPinnedDir, withPinnedDirUnderRoot } from "../../storage/regular";

type Cursor = { identity: string; offset: number };
type Consume = (line: Buffer, identity: string, end: number) => void;

export class TranscriptReader {
  private cursor?: Cursor;
  constructor(private readonly lineLimit = Infinity) {}

  // Omit the consumer to start a new usage window at EOF.
  read(home: string, id: string, consume?: Consume, reset = () => {}) {
    this.cursor = withPinnedDirUnderRoot(home, home, (root) =>
      readRegularFromPinnedDir(root, acpTranscriptRelativeParts(id), (fd, size) =>
        scan(fd, size, this.cursor, consume, reset, this.lineLimit),
      ),
    );
  }
}

function scan(
  fd: number,
  size: number,
  cursor: Cursor | undefined,
  consume: Consume | undefined,
  reset: () => void,
  lineLimit: number,
): Cursor {
  const { dev, ino } = fstatSync(fd, { bigint: true });
  const identity = `${dev}:${ino}`;
  if (!consume) return { identity, offset: size };
  let { offset } = cursor?.identity === identity && cursor.offset <= size ? cursor : { offset: 0 };
  if (!offset) reset();
  let complete = offset,
    length = 0;
  let chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(Math.min(65536, size - offset));
  while (offset < size) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!n) break;
    const bytes = buffer.subarray(0, n);
    for (let pos = 0; pos < n;) {
      const lf = bytes.indexOf(10, pos);
      const part = bytes.subarray(pos, lf < 0 ? n : lf);
      length += part.length;
      if (lf < 0) {
        if (length <= lineLimit) chunks.push(Buffer.from(part));
        break;
      }
      if (length <= lineLimit) {
        const line = chunks.length ? Buffer.concat([...chunks, part], length) : part;
        consume(line, identity, offset + lf);
      }
      complete = offset + lf + 1;
      length = 0;
      chunks = [];
      pos = lf + 1;
    }
    offset += n;
  }
  // A writer can be between writes. Re-read any incomplete final line next turn.
  return { identity, offset: complete };
}
