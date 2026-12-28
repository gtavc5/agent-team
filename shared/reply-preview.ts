import type { WireMessage } from "./workspace-types";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const zhSentences = new Intl.Segmenter("zh", { granularity: "sentence" });
const cjkScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MAX_PREVIEW_BYTES = 2048;
const utf8 = new TextEncoder();

function plain(text: string) {
  return text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, " ")
    .slice(0, 8192)
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/^\s*(?:#{1,6}|>|[-*+] |\d+\. )\s*/gm, "")
    .replace(/[*`~]|__+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function clamp(text: string, limit: number) {
  if (text.length <= limit) return text;
  let count = 0;
  let end = 0;
  for (const { index } of graphemes.segment(text)) {
    if (++count > limit || index > 768) return text.slice(0, end).trimEnd() + "…";
    end = index;
  }
  return text;
}

function clipPreview(text: string, limit: number) {
  if (text.length <= limit) return text;
  // A single combining sequence can exceed the payload budget on its own.
  const overBytes =
    text.length > MAX_PREVIEW_BYTES / 3 && utf8.encode(text).length > MAX_PREVIEW_BYTES;
  let bytes = 3; // reserve the ellipsis
  for (const { index, segment } of graphemes.segment(text)) {
    if (overBytes) bytes += utf8.encode(segment).length;
    if (--limit > 0 && bytes <= MAX_PREVIEW_BYTES) continue;
    if (!overBytes && index + segment.length === text.length) break;
    return text.slice(0, index).replace(/[\s,;:，；：、…]+$/u, "") + "…";
  }
  return text;
}

export function replyPreview(text: string, fallback = "Reply") {
  const clean = plain(text);
  if (!/\p{L}/u.test(clean)) return fallback;
  const cjk = cjkScript.test(clean);
  let result = "";
  let count = 0;
  // ICU does not end a Chinese sentence on an ellipsis. Keep closing punctuation attached.
  outer: for (const { segment } of (cjk ? zhSentences : sentences).segment(clean)) {
    const parts =
      cjk && segment.includes("…")
        ? segment.match(/[^…]*…+[。！？…”’」』】）》)"'\]]*\s*|[^…]+/gu)
        : null;
    for (const part of parts ?? [segment]) {
      result += part;
      if (++count === 2) break outer;
    }
  }
  const preview = clipPreview(result.trim(), cjk ? 100 : 180);
  return /\p{L}/u.test(preview) ? preview : fallback;
}

export function userPreview(message: WireMessage) {
  return clamp(
    plain(message.content) || message.images?.[0]?.name || message.files?.[0]?.name || "Code",
    200,
  );
}

// A preamble before the final dispatch is not the agent's conclusion.
export function conclusionText(message: WireMessage) {
  let after = 0;
  for (const e of message.events ?? []) {
    if (e.kind === "tool_use" || e.kind === "tool_result" || e.kind === "subagent_start")
      after = Math.max(after, e.contentOffset ?? 0);
  }
  return message.content.slice(after).trim();
}

export function agentPreview(message: WireMessage) {
  return clamp(plain(conclusionText(message)), 240);
}
