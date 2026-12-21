import { fstatSync, readSync } from "node:fs";
import { acpFullTranscriptRelativeParts, acpTranscriptRelativeParts } from "../../storage/layout";
import { optional, readRegularFromPinnedDir, withPinnedDirUnderRoot } from "../../storage/regular";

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

// A single line may span many chunks (including embedded media). Decode
// only complete rows and bound synchronous work on long-lived sessions.
function* reverseLines(fd: number, size: number) {
  const floor = Math.max(0, size - 8 * 1024 * 1024);
  let parts: Buffer[] = [];
  while (size > floor) {
    const length = Math.min(size - floor, 65536);
    size -= length;
    const chunk = Buffer.allocUnsafe(length);
    if (readSync(fd, chunk, 0, length, size) !== length) return;
    let end = length;
    while (end > 0) {
      const lf = chunk.lastIndexOf(10, end - 1);
      const part = chunk.subarray(lf + 1, end);
      if (lf < 0 && size) {
        parts.push(part);
        break;
      }
      yield parts.length ? Buffer.concat([part, ...parts.reverse()]) : part;
      parts = [];
      end = lf;
    }
  }
}

function findSummary(fd: number, size: number, query: string, since: number) {
  const prefix = `The search for "${query}" returned the following summary:`;
  for (const line of reverseLines(fd, size)) {
    if (!line.includes("GENERIC")) continue;
    const row = optional(
      () => JSON.parse(line.toString()) as { type: string; content: unknown; created_at: string },
    );
    if (row?.type !== "GENERIC" || typeof row.content !== "string") continue;
    if (Date.parse(row.created_at) < since - 10000) return;
    const body = row.content.replace(/^(?:(?:Created At|Completed At):[^\n]*\n)+/u, "").trim();
    if (body.startsWith(prefix)) return body.slice(prefix.length).trim();
  }
}

// search_web can omit both rawOutput and content in the completion.
export function webSearchSummary(home: string, id: string, query: string, since: number) {
  if (!query) return;
  for (const parts of [acpFullTranscriptRelativeParts(id), acpTranscriptRelativeParts(id)]) {
    const summary = optional(() =>
      withPinnedDirUnderRoot(home, home, (root) =>
        readRegularFromPinnedDir(root, parts, (fd, size) => findSummary(fd, size, query, since)),
      ),
    );
    if (summary) return summary;
  }
}
