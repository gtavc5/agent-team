import fs from "node:fs";
import { readRegularUnderRoot } from "../storage/regular";

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyTrimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_SESSION_BYTES = 128 * 1024 * 1024;

export type ByteBudget = { remaining: number; consumed: number; exceeded: boolean };

export function createByteBudget(maxBytes = MAX_SESSION_BYTES): ByteBudget {
  return { remaining: Math.max(0, maxBytes), consumed: 0, exceeded: false };
}

type ScanFlag = "oversized" | "budgetExceeded" | "incomplete" | "partial";
export type ScanLinesResult = Record<ScanFlag, boolean>;
export type ScanLinesOptions = {
  budget?: ByteBudget;
  stopOnOversizedLine?: boolean;
  maxTotalBytes?: number;
};
export type LineHandler = (line: string) => boolean | void;

function scanDescriptorLines(
  fd: number,
  initialSize: number,
  handler: LineHandler,
  options?: ScanLinesOptions,
): ScanLinesResult {
  const budget = options?.budget ?? createByteBudget(options?.maxTotalBytes ?? MAX_SESSION_BYTES);
  const finish = (
    oversized: boolean,
    budgetExceeded: boolean,
    incomplete: boolean,
    partial: boolean,
  ): ScanLinesResult => ({ oversized, budgetExceeded, incomplete, partial });
  if (budget.exceeded) return finish(false, true, false, true);

  let targetSize = initialSize;
  if (targetSize <= 0) {
    const grownSize = Number(fs.fstatSync(fd).size);
    if (grownSize <= 0) return finish(false, false, false, false);
    targetSize = grownSize;
  }

  const stopOnOversizedLine = options?.stopOnOversizedLine ?? true;
  let buffer = Buffer.allocUnsafe(Math.max(1, Math.min(65536, targetSize, budget.remaining)));
  let pendingChunks: Buffer[] = [];
  let lineBytes = 0;
  let hasOversizedLine = false;
  let hasPartialData = false;

  for (let offset = 0, bytesRead = 0; ; offset += bytesRead) {
    if (offset >= targetSize) {
      const currentSize = Number(fs.fstatSync(fd).size);
      if (currentSize <= targetSize) break;
      targetSize = currentSize;
      const desiredBufferSize = Math.min(65536, targetSize - offset, budget.remaining);
      if (desiredBufferSize > buffer.length) {
        buffer = Buffer.allocUnsafe(desiredBufferSize);
      }
    }
    if (budget.remaining <= 0) {
      budget.remaining = 0;
      budget.exceeded = true;
      return finish(hasOversizedLine, true, false, true);
    }
    const bytesToRead = Math.min(buffer.length, targetSize - offset, budget.remaining);
    bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, offset);
    if (!bytesRead) return finish(hasOversizedLine, false, true, true);
    budget.remaining -= bytesRead;
    budget.consumed += bytesRead;

    for (
      let pos = 0, newlineIndex = 0;
      pos < bytesRead;
      pos = newlineIndex + 1, pendingChunks = [], lineBytes = 0
    ) {
      newlineIndex = buffer.subarray(0, bytesRead).indexOf(10, pos);
      const sliceEnd = newlineIndex === -1 ? bytesRead : newlineIndex;
      lineBytes += sliceEnd - pos;
      if (lineBytes > MAX_LINE_BYTES) {
        hasOversizedLine = true;
        if (stopOnOversizedLine) return finish(true, false, false, false);
        pendingChunks = [];
      } else {
        pendingChunks.push(Buffer.from(buffer.subarray(pos, sliceEnd)));
      }
      if (newlineIndex === -1) break;
      if (lineBytes > MAX_LINE_BYTES) {
        hasPartialData = true;
        continue;
      }
      const lineText = Buffer.concat(pendingChunks, lineBytes).toString("utf8").replace(/\r$/, "");
      if (lineText.trim().length > 0 && handler(lineText) === false) {
        return finish(hasOversizedLine, false, false, hasPartialData);
      }
    }
  }

  hasOversizedLine ||= lineBytes > MAX_LINE_BYTES;
  hasPartialData ||=
    lineBytes > MAX_LINE_BYTES ||
    (lineBytes > 0 && Buffer.concat(pendingChunks, lineBytes).toString("utf8").trim().length > 0);
  return finish(hasOversizedLine, false, false, hasPartialData);
}

export function scanCompleteLines(
  file: string,
  root: string,
  handler: LineHandler,
  options?: ScanLinesOptions,
): ScanLinesResult {
  return readRegularUnderRoot(root, file, (fd, size) =>
    scanDescriptorLines(fd, size, handler, options),
  );
}
