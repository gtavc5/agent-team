import { formatSize, utf8Length } from "./format";

// Single char budget at the measured O(N^2) gfmAutolinkLiteral knee
// (22 KB -> 47 ms, 28 KB -> 120 ms). No line cap so ordinary 400+ line blocks render normally.
export const MAX_MD_BLOCK_CHARS = 24_576;
// Chat-only aggregate cap against thousands of tiny blank-line paragraphs.
export const CHAT_AGGREGATE_CAP = 128 * 1024;
export const EXCERPT_LANG_PREFIX = "yaat-excerpt-";

const HEAD_LINES = 6;
const HEAD_CHARS = 400;
const HEAD_LINE_CHARS = 160;
const TAIL_LINES = 4;
const TAIL_CHARS = 240;
const TAIL_LINE_CHARS = 120;
const MIN_LINE_BUDGET = 20;

// Backtick fence info strings cannot contain backticks ("```x``` y" is inline code).
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})([^\r\n]*)/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;
// Display math may hold blank lines up to a line ending with $$ or \].
const MATH_OPEN = /^\s*(\$\$|\\\[)(.*)$/;
// Indented or list-item lines after a blank line can still continue the block before.
const CONTINUES = /^(\s|[-*+](\s|$)|\d{1,9}[.)](\s|$))/;

export interface RawBlock {
  raw: string;
  language?: string;
  unclosed?: boolean;
  lines: number;
  bytes: number;
  head: string;
  tail: string;
  elisionLabel: string;
  openLabel: string;
}

export interface RawViewRequest {
  block: RawBlock;
  messageId: string;
  sender: string;
  time: string;
  opener: HTMLElement | null;
}

export interface SourcePlan {
  text: string;
  raws: RawBlock[];
  marker: string;
}

const stripCr = (s: string) => (s.endsWith("\r") ? s.slice(0, -1) : s);

function safeSlice(s: string, max: number, fromEnd: boolean): string {
  if (s.length <= max) return s;
  if (!fromEnd) {
    const c = max > 0 ? s.charCodeAt(max - 1) : 0;
    return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
  }
  const start = s.length - max;
  const c = s.charCodeAt(start);
  return s.slice(c >= 0xdc00 && c <= 0xdfff ? start + 1 : start);
}

const clampLine = (line: string, limit: number) =>
  line.length <= limit ? line : safeSlice(line, Math.max(1, limit - 1), false) + "…";

const backtickFence = (s: string) =>
  "`".repeat(Math.max(3, ...(s.match(/`+/g) ?? []).map((m) => m.length + 1)));

function countLines(raw: string): number {
  const end = raw.endsWith("\n") ? raw.length - 1 : raw.length;
  if (end === 0) return raw.length > 0 ? 1 : 0;
  let n = 1;
  for (let p = 0; (p = raw.indexOf("\n", p)) !== -1 && p < end; p++) n++;
  return n;
}

function takeHead(raw: string, end: number): { lines: string[]; nextPos: number } {
  const lines: string[] = [];
  let pos = 0;
  let budget = HEAD_CHARS;
  while (lines.length < HEAD_LINES && pos <= end) {
    const nl = raw.indexOf("\n", pos);
    const sep = lines.length ? 1 : 0;
    if (lines.length && budget - sep < MIN_LINE_BUDGET) break;
    const line = clampLine(
      stripCr(raw.slice(pos, nl === -1 || nl > end ? end : nl)),
      Math.min(HEAD_LINE_CHARS, Math.max(1, budget - sep)),
    );
    lines.push(line);
    budget -= sep + line.length;
    pos = nl === -1 ? end + 1 : nl + 1;
    if (budget < MIN_LINE_BUDGET) break;
  }
  return { lines, nextPos: pos };
}

function takeTail(raw: string, minPos: number, end: number): string[] {
  const lines: string[] = [];
  let cursor = end;
  let budget = TAIL_CHARS;
  while (lines.length < TAIL_LINES && cursor > minPos) {
    const nl = raw.lastIndexOf("\n", cursor - 1);
    const sep = lines.length ? 1 : 0;
    if (lines.length && budget - sep < MIN_LINE_BUDGET) break;
    const line = clampLine(
      stripCr(raw.slice(nl < minPos ? minPos : nl + 1, cursor)),
      Math.min(TAIL_LINE_CHARS, Math.max(1, budget - sep)),
    );
    lines.push(line);
    budget -= sep + line.length;
    cursor = nl < minPos ? minPos : nl;
    if (budget < MIN_LINE_BUDGET) break;
  }
  return lines.reverse();
}

export function buildExcerpt(raw: string, language?: string): RawBlock {
  const bytes = utf8Length(raw);
  const lines = countLines(raw);
  const size = formatSize(bytes);
  const end = raw.endsWith("\n") ? raw.length - 1 : raw.length;

  if (lines <= 1) {
    const clean = stripCr(raw.slice(0, end));
    const headBody = safeSlice(clean, HEAD_CHARS, false);
    const tailBody = safeSlice(clean, TAIL_CHARS, true);
    const hiddenChars = Math.max(0, clean.length - headBody.length - tailBody.length);
    return {
      raw,
      language,
      lines: Math.max(1, lines),
      bytes,
      head: headBody + "…",
      tail: "…" + tailBody,
      elisionLabel: `⋯ ${hiddenChars.toLocaleString()} more chars · ${size}`,
      openLabel: `Show full line (${size}) in the side panel`,
    };
  }

  const headPart = takeHead(raw, end);
  const tailLines = takeTail(raw, headPart.nextPos, end);
  const head = headPart.lines.join("\n");
  const tail = tailLines.join("\n");
  const hiddenLines = Math.max(0, lines - headPart.lines.length - tailLines.length);
  return {
    raw,
    language,
    lines,
    bytes,
    head,
    tail,
    elisionLabel:
      hiddenLines > 0
        ? `⋯ ${hiddenLines.toLocaleString()} more ${hiddenLines === 1 ? "line" : "lines"} · ${size}`
        : `⋯ ${Math.max(0, raw.length - head.length - tail.length).toLocaleString()} more chars · ${size}`,
    openLabel:
      hiddenLines > 0
        ? `Show all ${lines.toLocaleString()} lines in the side panel`
        : `Show all ${lines.toLocaleString()} lines (${size}) in the side panel`,
  };
}

function splitBlanks(block: string): [string, string, string] {
  let start = 0;
  for (let nl: number; start < block.length; start = nl + 1) {
    nl = block.indexOf("\n", start);
    if (block.slice(start, nl === -1 ? block.length : nl).trim()) break;
    if (nl === -1) return [block, "", ""];
  }
  let end = block.length;
  for (let nl: number; end > start; end = nl) {
    nl = block.lastIndexOf("\n", end - 1);
    if (block.slice(nl === -1 ? start : nl + 1, end).trim()) break;
    if (nl === -1) break;
  }
  return [block.slice(0, start), block.slice(start, end), block.slice(end)];
}

function unwrapFence(core: string): Pick<RawBlock, "raw" | "language" | "unclosed"> {
  const firstNl = core.indexOf("\n");
  const open = firstNl === -1 ? null : FENCE_OPEN.exec(core.slice(0, firstNl));
  if (!open) return { raw: core };
  const language = open[2].trim().split(/\s+/, 1)[0] || undefined;
  const inner = core.slice(firstNl + 1);
  const lastNl = inner.lastIndexOf("\n");
  const close = FENCE_CLOSE.exec(lastNl === -1 ? inner : inner.slice(lastNl + 1))?.[1];
  if (close && close[0] === open[1][0] && close.length >= open[1].length) {
    return { raw: stripCr(lastNl === -1 ? "" : inner.slice(0, lastNl)), language };
  }
  return { raw: inner, language, unclosed: true };
}

// Shared fence- and display-math-aware block scanner. When `splitFences` is true,
// fenced blocks (0-3 spaces, which interrupt paragraphs in CommonMark) form their
// own spans so surrounding prose stays outside oversized excerpts.
export function scanMarkdownSpans(text: string, splitFences: boolean): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let blockStart = 0;
  let fence: string | null = null;
  let mathClose: string | null = null;
  let afterBlank = false;

  for (let lineStart = 0; lineStart < text.length;) {
    const nl = text.indexOf("\n", lineStart);
    const nextStart = nl === -1 ? text.length : nl + 1;
    const line = stripCr(text.slice(lineStart, nl === -1 ? text.length : nl));

    if (mathClose) {
      if (line.trimEnd().endsWith(mathClose)) mathClose = null;
    } else if (fence) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) {
        fence = null;
        if (splitFences) {
          spans.push([blockStart, nextStart]);
          blockStart = nextStart;
          afterBlank = false;
        }
      }
    } else if (!line.trim()) {
      afterBlank = true;
    } else {
      const fenceOpen = splitFences ? FENCE_OPEN.exec(line)?.[1] : undefined;
      if (fenceOpen) {
        if (lineStart > blockStart) {
          spans.push([blockStart, lineStart]);
          blockStart = lineStart;
        }
        afterBlank = false;
        fence = fenceOpen;
      } else {
        if (afterBlank && !CONTINUES.test(line)) {
          spans.push([blockStart, lineStart]);
          blockStart = lineStart;
        }
        afterBlank = false;
        const math = MATH_OPEN.exec(line);
        const closer = math?.[1] === "$$" ? "$$" : "\\]";
        if (math && !math[2].trimEnd().endsWith(closer)) mathClose = closer;
        else if (!splitFences) fence = FENCE_OPEN.exec(line)?.[1] ?? null;
      }
    }
    lineStart = nextStart;
  }

  if (blockStart < text.length) spans.push([blockStart, text.length]);
  return spans;
}

// Pre-parse substitution: fast-path returns the exact original string when <= 24 KB
// or when no block exceeds budget. Otherwise replaces oversized blocks with intact
// placeholder fences so the Markdown parser runs once on bounded input.
export function planSource(
  text: string,
  options?: { aggregateCap?: number; workerPrefix?: string },
): SourcePlan {
  if (text.length <= MAX_MD_BLOCK_CHARS) {
    return { text, raws: [], marker: EXCERPT_LANG_PREFIX };
  }

  let marker = EXCERPT_LANG_PREFIX;
  while (text.includes(marker)) marker += "_";

  const spans = scanMarkdownSpans(text, true);
  const raws: RawBlock[] = [];
  const parts: string[] = [];
  const cap = options?.aggregateCap;
  const prefix = options?.workerPrefix;
  let kept = 0;

  const emitRaw = (slice: string, unwrap: boolean) => {
    const [leading, core, trailing] = splitBlanks(slice);
    if (!core) {
      parts.push(slice);
      return;
    }
    const { raw, language, unclosed } = unwrap ? unwrapFence(core) : { raw: core };
    const block = buildExcerpt(raw, language);
    if (unclosed) block.unclosed = true;
    const idx = raws.push(block) - 1;
    const preview = block.tail
      ? `${block.head}\n${block.elisionLabel}\n${block.tail}`
      : `${block.head}\n${block.elisionLabel}`;
    const fence = backtickFence(preview);
    parts.push(`${leading}${fence}${marker}${idx}\n${preview}\n${fence}${trailing}`);
  };

  for (let i = 0; i < spans.length; i++) {
    const [start, end] = spans[i];
    const block = text.slice(start, end);
    if (block.length > MAX_MD_BLOCK_CHARS) {
      if (
        i === 0 &&
        prefix &&
        block.startsWith(prefix) &&
        (block[prefix.length] === "\n" ||
          (block[prefix.length] === "\r" && block[prefix.length + 1] === "\n"))
      ) {
        const rest = block.slice(prefix.length + (block[prefix.length] === "\r" ? 2 : 1));
        parts.push(`${prefix}\n\n`);
        kept += prefix.length + 2;
        if (rest.length > MAX_MD_BLOCK_CHARS) emitRaw(rest, true);
        else {
          parts.push(rest);
          kept += rest.length;
        }
      } else {
        emitRaw(block, true);
      }
      continue;
    }
    if (cap !== undefined && kept + block.length > cap) {
      emitRaw(text.slice(start), false);
      break;
    }
    parts.push(block);
    kept += block.length;
  }

  return raws.length ? { text: parts.join(""), raws, marker } : { text, raws: [], marker };
}
