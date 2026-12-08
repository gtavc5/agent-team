import { useMemo, type ReactNode } from "react";

const CHUNK_THRESHOLD = 32_768;
const CHUNK_TARGET = 4096;
const LONG_LINE_THRESHOLD = 8192;
const WRAP_LINE_CHARS = 96;

function countNewlines(text: string): number {
  let n = 0;
  for (let p = 0; (p = text.indexOf("\n", p)) !== -1; p++) n++;
  return n;
}

function softBreak(text: string, target: number, limit: number): number {
  for (let i = target, end = Math.min(limit, target + 256); i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 44 || c === 32 || c === 9) return i + 1;
  }
  for (let i = target - 1, start = Math.max(0, target - 256); i >= start; i--) {
    const c = text.charCodeAt(i);
    if (c === 44 || c === 32 || c === 9) return i + 1;
  }
  const cut = Math.min(target, limit);
  const code = cut > 0 && cut < limit ? text.charCodeAt(cut - 1) : 0;
  return code >= 0xd800 && code <= 0xdbff ? cut - 1 : cut;
}

function chunkText(text: string, wrap: boolean): ReactNode {
  if (text.length <= CHUNK_THRESHOLD) return text;
  // Non-wrap (`white-space: pre`) keeps a single unbroken line intact so we do
  // not introduce visual line breaks in horizontal-scroll code blocks.
  const chunks: ReactNode[] = [];
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start + CHUNK_TARGET);
    if (!wrap && start === 0 && newline === -1) return text;

    let end: number;
    let lines: number;
    if (wrap && (newline === -1 || newline - start > LONG_LINE_THRESHOLD)) {
      const prevNl = text.lastIndexOf("\n", Math.min(text.length - 1, start + CHUNK_TARGET));
      if (prevNl >= start) {
        end = prevNl + 1;
        lines = Math.max(1, countNewlines(text.slice(start, end)));
      } else {
        const nextNl = text.indexOf("\n", start);
        const limit = nextNl === -1 ? text.length : nextNl + 1;
        end =
          limit - start <= CHUNK_TARGET + 256
            ? limit
            : softBreak(text, start + CHUNK_TARGET, limit);
        lines = Math.max(1, Math.ceil((end - start) / WRAP_LINE_CHARS));
      }
    } else {
      end = newline === -1 ? text.length : newline + 1;
      const slice = text.slice(start, end);
      lines = Math.max(1, countNewlines(slice) + (slice.endsWith("\n") ? 0 : 1));
    }

    chunks.push(
      <span
        key={start}
        style={{
          display: "block",
          contentVisibility: "auto",
          containIntrinsicBlockSize: `auto ${lines}lh`,
        }}
      >
        {text.slice(start, end)}
      </span>,
    );
    start = end;
  }
  return chunks.length ? chunks : text;
}

// Keep large plain text selectable, searchable (Ctrl+F), and copyable without
// laying out every line up front. When `wrap` is true (pre-wrap containers),
// also breaks multi-kilobyte single lines on commas/spaces while copy keeps exact text.
export function PlainText({ text, wrap = false }: { text: string; wrap?: boolean }) {
  return <>{useMemo(() => chunkText(text, wrap), [text, wrap])}</>;
}
