import * as fs from "node:fs";
import * as path from "node:path";
import { detectImageExt } from "../storage/image";
import type { SessionHeader, SessionEntry } from "@earendil-works/pi-coding-agent";
import { optional, parseJson, row, contentText } from "./pi-values";
import { PI_PANEL_CONTEXT_TYPE } from "./pi-recovery";
import { formatReportMarker, type DispatchAttempt, type PromptEnvelope } from "./types";

import { readRegular, readBounded } from "../storage/regular";

export function attachments(dir: string | undefined, ids: string[] = [], encode = true) {
  if (!ids.length) return;
  const oversized = "Pi prompt images exceed the 12 MiB raw-byte budget";
  let available = 12 * 1024 * 1024;
  return ids.map((id) => {
    if (!dir) throw new Error("Pi uploads directory is not configured");
    const name = id.replace(/^uploads\//, ""),
      ext = path.extname(name).slice(1).toLowerCase();
    const kind = ext === "jpg" ? "jpeg" : ext;
    if (name !== path.basename(name) || !["png", "jpeg", "gif", "webp"].includes(kind))
      throw new Error(`Unsupported attachment MIME: ${id}`);
    const file = path.join(fs.realpathSync(dir), name);
    const { bytes } = readBounded(file, available, oversized);
    if (detectImageExt(bytes) !== (kind === "jpeg" ? ".jpg" : `.${kind}`))
      throw new Error(`Invalid attachment image MIME: ${id}`);
    available -= bytes.length;
    const data = encode ? bytes.toString("base64") : "";
    return { type: "image" as const, mimeType: `image/${kind}`, data };
  });
}

export function validatePiAttachments(dir: string | undefined, ids: string[]) {
  attachments(dir, ids, false);
}

export type NativeSession = { file: string; id: string };

// Read physical line 1 only. Keep any body bytes from the last read for callers
// that need evidence, so ownership and body come from the same descriptor.
function readHeader(fd: number, id: string, cwd: string): Buffer {
  const prefix = Buffer.allocUnsafe(64 * 1024 + 1); // Allow a newline after the last header byte.
  for (let length = 0; length < prefix.length;) {
    const count = fs.readSync(fd, prefix, length, Math.min(4096, prefix.length - length), null);
    const newline = prefix.subarray(length, length + count).indexOf(10);
    if (newline !== -1 || count === 0) {
      const end = newline === -1 ? length : length + newline;
      const header = parseJson<SessionHeader>(prefix.toString("utf8", 0, end));
      if (
        header?.type !== "session" ||
        header.id !== id ||
        typeof header.cwd !== "string" ||
        header.cwd === "" ||
        fs.realpathSync(header.cwd) !== fs.realpathSync(cwd)
      )
        throw new Error("Pi session header does not match this workspace");
      return prefix.subarray(end + 1, length + count);
    }
    length += count;
  }
  throw new Error("Pi session header exceeds 64 KiB");
}

export function verifySessionHeader({ file, id }: NativeSession, cwd: string): void {
  readRegular(file, (fd) => readHeader(fd, id, cwd));
}

const warnedMalformed = new Map<string, number>();
function warnMalformed(file: string, count: number) {
  const previous = warnedMalformed.get(file) ?? 0;
  warnedMalformed.delete(file);
  warnedMalformed.set(file, Math.max(previous, count));
  if (warnedMalformed.size > 1024) warnedMalformed.delete(warnedMalformed.keys().next().value!);
  if (count > previous)
    console.warn("[pi] Skipped %d malformed session JSONL line(s) in %s", count, file);
}

export function entries(
  session: NativeSession | undefined,
  cwd: string,
  mode?: "append",
): SessionEntry[] {
  // A new native session has no file until Pi persists the first user message.
  if (!session || (mode === "append" && !fs.lstatSync(session.file, { throwIfNoEntry: false })))
    return [];
  const { file, id } = session;
  const raw = readRegular(file, (fd) => {
    const prefix = readHeader(fd, id, cwd);
    const rest = fs.readFileSync(fd);
    return (prefix.length ? Buffer.concat([prefix, rest]) : rest).toString("utf8");
  });
  const records: SessionEntry[] = [];
  let malformed = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const entry = parseJson<SessionEntry>(line);
    if (entry && typeof entry === "object" && !Array.isArray(entry)) records.push(entry);
    else malformed++;
  }
  if (malformed) warnMalformed(file, malformed);
  return records;
}

// pi-subagents stores default child sessions below the parent's filename stem.
// A reported path does not grant access to other Pi sessions or custom roots.
export function readChildSession(
  parent: string | null,
  file: string,
  read: (fd: number, size: number, stat: fs.BigIntStats) => void,
) {
  if (!parent || !path.isAbsolute(parent) || !path.isAbsolute(file) || !file.endsWith(".jsonl"))
    return;
  return optional(() => {
    const parentDir = path.dirname(parent);
    const stem = path.basename(parent, ".jsonl");
    if (!stem || stem === "." || stem === "..") return;
    const relative = path.relative(path.join(parentDir, stem), file);
    if (
      !relative ||
      // Pi stores branched copies here, even before resolved context reaches the panel.
      relative.split(path.sep, 1)[0].toLowerCase() === "forks" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return;
    const expected = path.join(fs.realpathSync(parentDir), stem, relative);
    if (fs.realpathSync(expected) !== expected) return;
    const before = fs.lstatSync(expected, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return;
    // Re-verify dev/ino and realpath on the open fd to close symlink/hardlink swap races.
    readRegular(expected, (fd, size) => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (
        stat.ino === before.ino &&
        stat.dev === before.dev &&
        fs.realpathSync(expected) === expected
      )
        read(fd, size, stat);
    });
  });
}

export function dispatchAttempt(
  input: PromptEnvelope,
  generation: number,
  piSession: NativeSession | undefined,
  cwd: string,
): DispatchAttempt {
  const { inputId, reportId } = input;
  const beforeEntryCount = entries(piSession, cwd, "append").length;
  return {
    inputId,
    reportId,
    beforeEntryCount,
    beforeLeafId: null,
    startedAt: Date.now(),
    generation,
    piSession,
  };
}

// Inspect entries appended after `beforeEntryCount` to determine whether an interrupted turn
// already durably persisted its user message or panel report context in Pi's JSONL log.
export function persistedInput(attempt: DispatchAttempt, cwd: string, expected?: string): boolean {
  const { piSession, reportId, beforeEntryCount } = attempt;
  if (!piSession || !Number.isSafeInteger(beforeEntryCount) || beforeEntryCount < 0) return false;
  const recent = optional(() => entries(piSession, cwd))?.slice(beforeEntryCount) ?? [];
  return recent.some((entry) => {
    if (entry?.type === "custom_message" && entry.customType === PI_PANEL_CONTEXT_TYPE)
      return !!reportId && row(entry.details).reportId === reportId;
    if (entry?.type !== "message" || entry.message?.role !== "user") return false;
    const text = contentText(entry.message.content);
    return reportId ? text.startsWith(formatReportMarker(reportId)) : text === expected;
  });
}

export const hasPersistedPiReport = (attempt: DispatchAttempt, cwd: string) =>
  !!attempt.reportId && persistedInput(attempt, cwd);
