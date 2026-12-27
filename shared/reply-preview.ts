import type { WireMessage } from "./workspace-types";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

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

export function replyPreview(text: string, fallback = "Reply") {
  const clean = plain(text);
  if (!clean) return fallback;
  let result = "";
  let count = 0;
  for (const { segment } of sentences.segment(clean)) {
    result += segment;
    if (++count === 2) break;
  }
  return clamp(result.trim(), 180);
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
