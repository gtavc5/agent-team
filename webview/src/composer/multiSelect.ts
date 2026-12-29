import type { AgentInfo, Message, Workspace } from "../domain/client";
import { MARKDOWN_CHROME, codeText, fencedCode, selectionToMarkdown } from "../ui/clipboard";
import { originLabel } from "../domain/client";
import {
  createTextAnchor,
  extractAnchorMarkdown,
  type Intent,
  type TextAnchor,
  type TextIndex,
} from "./textInk";

import type { RegionMeta } from "./regionTypes";

export type { Intent, TextAnchor, RegionMeta };

export type PickKind =
  | "text"
  | "region"
  | "message"
  | "list-item"
  | "paragraph"
  | "heading"
  | "code"
  | "mermaid"
  | "blockquote"
  | "table-row"
  | "media";

export interface PickItem {
  sourceWsId?: string;
  key: string;
  messageId: string;
  blockPath: string | null;
  kind: PickKind;
  intent: Intent;
  author: string;
  markdown: string;
  preview: string;
  previewId?: string;
  anchor?: TextAnchor;
  region?: RegionMeta;
}

export const INTENT_ORDER: readonly Intent[] = ["adopt", "fix", "ask"];

const INTENT_META: Record<Intent, { label: string; instruction: string }> = {
  ask: { label: "Ask", instruction: "Explain this point." },
  adopt: { label: "Adopt", instruction: "Adopt this approach." },
  fix: { label: "Revise", instruction: "Reconsider or revise this part." },
};

const SELECTION_CONTEXT =
  "Use our conversation and the quoted context to interpret my annotations as a whole. Selections may be approximate.";

const PICK_KIND_LABEL: Record<PickKind, string> = {
  text: "Excerpt",
  region: "Region",
  message: "Message",
  "list-item": "List item",
  paragraph: "Paragraph",
  heading: "Heading",
  code: "Code",
  mermaid: "Diagram",
  blockquote: "Quote",
  "table-row": "Table row",
  media: "Media",
};

const EXCLUDED_SELECTOR =
  ".step-group, .subagent-item, .banner, .forward-ref, .message-status, .working-indicator, .history-hint";

const CHROME_SELECTOR = MARKDOWN_CHROME;

export function textPickKey(
  messageId: string,
  start: number,
  end: number,
  sourceWsId?: string,
): string {
  return `text:${sourceWsId ?? "preview"}:${messageId}:${start}:${end}`;
}

export function messageAuthorOf(msg: Message, agents: AgentInfo[], inAside = false): string {
  const suffix = inAside ? " (Aside)" : "";
  if (msg.kind === "user") {
    return (msg.from ? originLabel(msg.from) : "You") + suffix;
  }
  const agent = agents.find((a) => a.id === msg.agentId);
  return (agent?.name ?? "Agent") + suffix;
}

export function truncatePreview(text: string, max = 80): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? ""
  );
}

export function basenameOf(path: string): string {
  const clean = path.split("?")[0].split("#")[0];
  return clean.split("/").filter(Boolean).pop() ?? "";
}

function plainPreviewOf(el: Element, stripNestedLists = false): string {
  const clone = el.cloneNode(true) as Element;
  for (const node of clone.querySelectorAll(`${CHROME_SELECTOR}, annotation, .katex-mathml`))
    node.remove();
  if (stripNestedLists) {
    for (const list of clone.querySelectorAll("ul, ol")) list.remove();
  }
  const text = firstNonEmptyLine(clone.textContent ?? "") || (clone.textContent ?? "");
  if (!text && stripNestedLists) return plainPreviewOf(el, false);
  return truncatePreview(text);
}

function prepareCloneForMarkdown(el: Element): Element {
  const clone = el.cloneNode(true) as Element;
  for (const node of clone.querySelectorAll(CHROME_SELECTOR)) node.remove();
  for (const preview of clone.querySelectorAll(".diagram-preview, .code-block-actions"))
    preview.remove();
  return clone;
}

function htmlToMarkdown(html: string, fallback: string): string {
  const md = selectionToMarkdown(html)?.trim();
  return md || fallback.trim();
}

function cleanCellMarkdown(cell: Element): string {
  const clone = prepareCloneForMarkdown(cell);
  const md = htmlToMarkdown(clone.innerHTML, clone.textContent ?? "");
  return md
    .replace(/\s*\n\s*/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

export function extractBlockContent(
  el: Element,
  kind: Exclude<PickKind, "message" | "text" | "region">,
): { markdown: string; preview: string } {
  if (kind === "code") {
    if (el.classList.contains("code-card") && el.hasAttribute("data-code-source")) {
      const text = (el.getAttribute("data-code-source") ?? "").replace(/\r?\n$/, "");
      const lang = el.getAttribute("data-code-lang") ?? "";
      const markdown = fencedCode(text, lang);
      const first = firstNonEmptyLine(text) || "(empty code)";
      const preview = truncatePreview(lang ? `[${lang}] ${first}` : first);
      return { markdown, preview };
    }
    const code = el.querySelector("code") ?? el;
    const lang = [...code.classList].find((c) => c.startsWith("language-"))?.slice(9) ?? "";
    const text = codeText(code);
    const markdown = fencedCode(text, lang);
    const first = firstNonEmptyLine(text) || "(empty code)";
    const preview = truncatePreview(lang ? `[${lang}] ${first}` : first);
    return { markdown, preview };
  }

  if (kind === "mermaid") {
    const src = (
      el.closest(".code-block--diagram")?.querySelector("pre code")?.textContent ?? ""
    ).trim();
    const markdown = fencedCode(src, "mermaid");
    const preview = truncatePreview(`Mermaid: ${firstNonEmptyLine(src) || "diagram"}`);
    return { markdown, preview };
  }

  if (kind === "media") {
    const img = el.querySelector("img");
    const path = img?.getAttribute("src") || "";
    const alt = img?.getAttribute("alt")?.trim() || "";
    const label = alt || basenameOf(path) || "image";
    return {
      markdown: `![${label}](${path})`,
      preview: truncatePreview(`🖼 ${label}`),
    };
  }

  if (kind === "table-row") {
    const cells = [...el.children]
      .filter((c) => c.tagName === "TD" || c.tagName === "TH")
      .map(cleanCellMarkdown);
    const table = el.closest("table");
    const headRow = table?.querySelector("thead tr");
    const headers = headRow
      ? [...headRow.children]
          .filter((c) => c.tagName === "TD" || c.tagName === "TH")
          .map(cleanCellMarkdown)
      : [];
    const markdown =
      headers.length > 0 && headers.length === cells.length
        ? [
            `| ${headers.join(" | ")} |`,
            `| ${headers.map(() => "---").join(" | ")} |`,
            `| ${cells.join(" | ")} |`,
          ].join("\n")
        : `| ${cells.join(" | ")} |`;
    const preview = truncatePreview(cells.filter(Boolean).join(" · ") || "Table row");
    return { markdown, preview };
  }

  if (kind === "list-item") {
    const clone = prepareCloneForMarkdown(el);
    let taskPrefix = "";
    const firstCheckbox = clone.querySelector(
      ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]',
    );
    if (firstCheckbox instanceof HTMLInputElement) {
      taskPrefix = firstCheckbox.checked ? "[x] " : "[ ] ";
      firstCheckbox.remove();
    }
    const md = htmlToMarkdown(clone.innerHTML, clone.textContent ?? "");
    const markdown = `${taskPrefix}${md}`.trim();
    const preview =
      truncatePreview(`${taskPrefix}${plainPreviewOf(el, true)}`) || PICK_KIND_LABEL[kind];
    return { markdown, preview };
  }

  if (kind === "heading" || kind === "blockquote") {
    const clone = prepareCloneForMarkdown(el);
    const markdown = htmlToMarkdown(clone.outerHTML, clone.textContent ?? "");
    const preview = plainPreviewOf(el) || PICK_KIND_LABEL[kind];
    return { markdown, preview };
  }

  const clone = prepareCloneForMarkdown(el);
  const markdown = htmlToMarkdown(clone.innerHTML, clone.textContent ?? "");
  const preview = plainPreviewOf(el) || PICK_KIND_LABEL[kind];
  return { markdown, preview };
}

export function buildWholeMessagePick(
  msg: Message,
  ws: Workspace,
  intent: Intent = "ask",
): PickItem {
  const author = messageAuthorOf(msg, ws.agents, !!ws.aside);
  const body = (msg.content ?? "").trim();
  const imageLines = (msg.images ?? []).map((img) => `![${img.name || "image"}](${img.url})`);
  const markdown = [body, ...imageLines].filter(Boolean).join("\n\n");
  const rawPreview =
    firstNonEmptyLine(body) || (imageLines.length > 0 ? `🖼 ${msg.images![0].name}` : "");
  const preview = truncatePreview(rawPreview.replace(/[*_`#>]/g, "")) || "Message";
  return {
    key: `whole:${ws.id}:${msg.id}`,
    sourceWsId: ws.id,
    messageId: msg.id,
    blockPath: null,
    kind: "message",
    intent,
    author,
    markdown,
    preview,
  };
}

export function buildTextPick(
  msg: Message,
  ws: Workspace,
  index: TextIndex,
  start: number,
  end: number,
  intent: Intent = "ask",
  blockPath?: string | null,
): PickItem | null {
  const anchor = createTextAnchor(index, start, end, blockPath ?? undefined);
  if (!anchor) return null;
  const author = messageAuthorOf(msg, ws.agents, !!ws.aside);
  const { markdown, preview } = extractAnchorMarkdown(index, anchor.start, anchor.end);
  return {
    key: textPickKey(msg.id, anchor.start, anchor.end, ws.id),
    sourceWsId: ws.id,
    messageId: msg.id,
    blockPath: blockPath ?? null,
    kind: "text",
    intent,
    author,
    markdown: markdown || anchor.exact,
    preview: truncatePreview(preview || anchor.exact) || "Excerpt",
    anchor,
  };
}

export function buildPreviewPick(
  frame: { id: string; label: string },
  { start, end, exact, heading }: { start: number; end: number; exact: string; heading: string },
  intent: Intent,
): PickItem {
  const messageId = `html:${frame.id}`;
  return {
    key: textPickKey(messageId, start, end),
    messageId,
    previewId: frame.id,
    blockPath: null,
    kind: "text",
    intent,
    author: [frame.label, heading].filter(Boolean).join(" · "),
    markdown: exact,
    preview: truncatePreview(exact),
    anchor: { messageId, start, end, exact, prefix: "", suffix: "" },
  };
}

export function domPathOf(msgEl: Element, target: Element): string | null {
  const container = target.closest(".message-content, .msg-images");
  if (!container || !msgEl.contains(container)) return null;
  const prefix = container.classList.contains("msg-images") ? "i:" : "c:";
  const indices: number[] = [];
  let cur: Element | null = target;
  while (cur && cur !== container) {
    const parent: Element | null = cur.parentElement;
    if (!parent) return null;
    const idx = Array.prototype.indexOf.call(parent.children, cur);
    if (idx < 0) return null;
    indices.push(idx);
    cur = parent;
  }
  if (cur !== container) return null;
  indices.reverse();
  return prefix + indices.join(".");
}

export function resolveDomPath(msgEl: Element, path: string): Element | null {
  let root: Element | null = null;
  let raw = path;
  if (path.startsWith("c:")) {
    root = msgEl.querySelector(".message-content");
    raw = path.slice(2);
  } else if (path.startsWith("i:")) {
    root = msgEl.querySelector(".msg-images");
    raw = path.slice(2);
  } else {
    return null;
  }
  if (!root || !raw) return null;
  let cur: Element = root;
  for (const part of raw.split(".")) {
    const idx = Number(part);
    if (!Number.isInteger(idx) || idx < 0 || idx >= cur.children.length) return null;
    cur = cur.children[idx];
  }
  return cur;
}

export interface ResolvedPickTarget {
  element: Element;
  kind: Exclude<PickKind, "message" | "text" | "region">;
  blockPath: string;
}

export function resolveMediaPickTarget(
  rawTarget: EventTarget | null,
  msgEl: Element,
): ResolvedPickTarget | null {
  const start =
    rawTarget instanceof Element
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;
  if (!start || !msgEl.contains(start)) return null;
  if (start.closest(EXCLUDED_SELECTOR)) return null;
  const mediaEl = start.closest(".md-image-btn, .msg-image-btn, .diagram-preview--mermaid");
  if (!mediaEl || !msgEl.contains(mediaEl)) return null;
  const blockPath = domPathOf(msgEl, mediaEl);
  if (!blockPath) return null;
  return {
    element: mediaEl,
    kind: mediaEl.matches(".diagram-preview--mermaid") ? "mermaid" : "media",
    blockPath,
  };
}

export function resolvePickTarget(
  rawTarget: EventTarget | null,
  msgEl: Element,
): ResolvedPickTarget | null {
  const start =
    rawTarget instanceof Element
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;
  if (!start || !msgEl.contains(start)) return null;
  if (start.closest(EXCLUDED_SELECTOR)) return null;
  if (start.closest("summary")) return null;
  const container = start.closest(".message-content, .msg-images");
  if (!container || !msgEl.contains(container)) return null;

  let cur: Element | null = start;
  while (cur && cur !== container) {
    let kind: Exclude<PickKind, "message" | "text" | "region"> | null = null;
    if (cur.matches(".md-image-btn, .msg-image-btn")) {
      kind = "media";
    } else if (cur.matches(".diagram-preview--mermaid")) {
      kind = "mermaid";
    } else if (cur.matches(".code-card, .code-block")) {
      kind = "code";
    } else if (
      cur.tagName === "PRE" &&
      !cur.closest(".code-card, .code-block, .diagram-preview--mermaid")
    ) {
      kind = "code";
    } else if (cur.tagName === "TR" && cur.parentElement?.tagName === "TBODY") {
      kind = "table-row";
    } else if (cur.tagName === "LI") {
      kind = "list-item";
    } else if (/^H[1-6]$/.test(cur.tagName)) {
      kind = "heading";
    } else if (cur.tagName === "BLOCKQUOTE") {
      kind = "blockquote";
    } else if (cur.tagName === "P") {
      const parentTag = cur.parentElement?.tagName;
      if (parentTag !== "LI" && parentTag !== "BLOCKQUOTE") {
        kind = "paragraph";
      }
    }
    if (kind) {
      const blockPath = domPathOf(msgEl, cur);
      if (!blockPath) return null;
      return { element: cur, kind, blockPath };
    }
    cur = cur.parentElement;
  }
  return null;
}

export function buildBlockPick(
  msg: Message,
  ws: Workspace,
  target: ResolvedPickTarget,
  intent: Intent = "ask",
): PickItem {
  const author = messageAuthorOf(msg, ws.agents, !!ws.aside);
  const { markdown, preview } = extractBlockContent(target.element, target.kind);
  return {
    key: `block:${ws.id}:${msg.id}:${target.blockPath}`,
    sourceWsId: ws.id,
    messageId: msg.id,
    blockPath: target.blockPath,
    kind: target.kind,
    intent,
    author,
    markdown,
    preview,
  };
}

function rebuildTextSlice(
  base: PickItem,
  start: number,
  end: number,
  index?: TextIndex | null,
): PickItem | null {
  if (end <= start) return null;
  if (index) {
    const anchor = createTextAnchor(index, start, end, base.blockPath ?? undefined);
    if (!anchor) return null;
    const { markdown, preview } = extractAnchorMarkdown(index, anchor.start, anchor.end);
    return {
      ...base,
      key: textPickKey(base.messageId, anchor.start, anchor.end, base.sourceWsId),
      markdown: markdown || anchor.exact,
      preview: truncatePreview(preview || anchor.exact) || "Excerpt",
      anchor,
    };
  }
  if (!base.anchor) return null;
  const relStart = Math.max(0, start - base.anchor.start);
  const relEnd = Math.min(base.anchor.exact.length, end - base.anchor.start);
  const exact = base.anchor.exact.slice(relStart, relEnd);
  if (!exact.trim()) return null;
  const nextStart = base.anchor.start + relStart;
  const nextEnd = base.anchor.start + relEnd;
  const prefix =
    relStart > 0
      ? (base.anchor.prefix + base.anchor.exact.slice(0, relStart)).slice(-24)
      : base.anchor.prefix;
  const suffix =
    relEnd < base.anchor.exact.length
      ? (base.anchor.exact.slice(relEnd) + base.anchor.suffix).slice(0, 24)
      : base.anchor.suffix;
  return {
    ...base,
    key: textPickKey(base.messageId, nextStart, nextEnd, base.sourceWsId),
    markdown: exact.trim(),
    preview: truncatePreview(exact) || "Excerpt",
    anchor: {
      ...base.anchor,
      start: nextStart,
      end: nextEnd,
      exact,
      prefix,
      suffix,
    },
  };
}

function mergeTwoTextPicks(a: PickItem, b: PickItem, index?: TextIndex | null): PickItem {
  if (!a.anchor || !b.anchor) return b;
  const start = Math.min(a.anchor.start, b.anchor.start);
  const end = Math.max(a.anchor.end, b.anchor.end);
  if (index) {
    const rebuilt = rebuildTextSlice(b, start, end, index);
    if (rebuilt) return rebuilt;
  }
  const first = a.anchor.start <= b.anchor.start ? a : b;
  const second = first === a ? b : a;
  const overlap = Math.max(0, first.anchor!.end - second.anchor!.start);
  const exact =
    second.anchor!.end <= first.anchor!.end
      ? first.anchor!.exact
      : first.anchor!.exact + second.anchor!.exact.slice(overlap);
  const suffix =
    second.anchor!.end >= first.anchor!.end ? second.anchor!.suffix : first.anchor!.suffix;
  return {
    ...b,
    key: textPickKey(b.messageId, start, end, b.sourceWsId),
    markdown: exact.trim(),
    preview: truncatePreview(exact) || "Excerpt",
    anchor: {
      messageId: b.messageId,
      start,
      end,
      exact,
      prefix: first.anchor!.prefix,
      suffix,
      ...(first.anchor!.blockPath ? { blockPath: first.anchor!.blockPath } : {}),
    },
  };
}

// Adjusting or recoloring a span can merge it with its neighbors. Return the
// surviving identity here so callers never have to rediscover it by geometry.
export function applyTextHighlight(
  picks: PickItem[],
  incoming: PickItem,
  index?: TextIndex | null,
  replaceKey?: string,
) {
  let merged = incoming;
  const next: PickItem[] = [];
  let insertAt = -1;

  for (const item of picks) {
    if (item.key === replaceKey) continue;
    if (
      item.sourceWsId !== incoming.sourceWsId ||
      item.messageId !== incoming.messageId ||
      !item.anchor
    ) {
      next.push(item);
      continue;
    }
    const a = item.anchor;
    const b = merged.anchor!;
    if (item.intent === incoming.intent) {
      if (a.start <= b.end && b.start <= a.end) {
        if (insertAt < 0) insertAt = next.length;
        merged = mergeTwoTextPicks(item, merged, index);
        continue;
      }
      next.push(item);
      continue;
    }
    // Different intent: split/replace overlapping region so colors never stack.
    if (a.start < b.end && b.start < a.end) {
      if (a.start < b.start) {
        const left = rebuildTextSlice(item, a.start, b.start, index);
        if (left) next.push(left);
      }
      if (a.end > b.end) {
        const right = rebuildTextSlice(item, b.end, a.end, index);
        if (right) next.push(right);
      }
      continue;
    }
    next.push(item);
  }

  if (insertAt >= 0) next.splice(insertAt, 0, merged);
  else next.push(merged);
  return { picks: next, key: merged.key };
}

export function movePick(picks: PickItem[], fromIndex: number, delta: -1 | 1): PickItem[] {
  const toIndex = fromIndex + delta;
  if (fromIndex < 0 || fromIndex >= picks.length || toIndex < 0 || toIndex >= picks.length) {
    return picks;
  }
  const next = [...picks];
  const [item] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, item);
  return next;
}

function quoteLines(markdown: string, indent = ""): string {
  return markdown
    .split("\n")
    .map((line) => (line.length > 0 ? `${indent}> ${line}` : `${indent}>`))
    .join("\n");
}

function picksByIntent(picks: PickItem[]) {
  const numbered = picks.map((pick, idx) => ({ pick, num: idx + 1 }));
  return INTENT_ORDER.map((intent) => ({
    intent,
    entries: numbered.filter(({ pick }) => (pick.intent ?? "ask") === intent),
  }));
}

export function orderedCropFiles(picks: PickItem[]): File[] {
  return picksByIntent(picks).flatMap(({ entries }) =>
    entries.flatMap(({ pick }) => pick.region?.file ?? []),
  );
}

export function formatPicksMessage(
  picks: PickItem[],
  note = "",
  snapshotPath?: string | null,
  imageOffset = 0,
  cropCounts: number[] = [],
): string {
  const trimmedNote = note.trim();
  if (picks.length === 0) return trimmedNote;

  // Keep the user's prose contiguous. Splitting off a leading token can
  // change the recipient for names with spaces and break inline code.
  const bodyNote = trimmedNote;
  let imageIndex = imageOffset;
  let cropIndex = 0;
  const quote = (pick: PickItem, indent = "") => {
    let crop = "";
    if (pick.region?.file) {
      const start = imageIndex + 1;
      imageIndex += cropCounts[cropIndex++] ?? 1;
      crop =
        start === imageIndex
          ? `Cropped image #${start} attached.\n`
          : `Cropped images #${start}–#${imageIndex} attached.\n`;
    }
    const source =
      (pick.previewId || pick.sourceWsId) && pick.messageId !== "__page__"
        ? `From ${pick.author}\n`
        : "";
    return quoteLines(source + crop + (pick.markdown.trim() || pick.preview), indent);
  };

  let body: string;
  if (picks.length === 1 && !bodyNote) {
    const only = picks[0];
    const intent = only.intent ?? "ask";
    body = `${SELECTION_CONTEXT}\n\n${INTENT_META[intent].instruction}\n\n${quote(only)}`;
    if (snapshotPath) {
      body += `\n\nDOM/HTML snapshot · \`${snapshotPath}\``;
    }
  } else {
    const groups: string[] = [];
    for (const { intent, entries } of picksByIntent(picks)) {
      if (entries.length === 0) continue;
      const meta = INTENT_META[intent];
      const lines = entries.map(
        ({ pick, num }) => `- [${num}] ${meta.instruction}\n${quote(pick, "  ")}`,
      );
      groups.push(`### ${meta.label}\n${lines.join("\n")}`);
    }
    const guidance = bodyNote
      ? `${SELECTION_CONTEXT} Allow for transcription errors. Respect explicit limits.`
      : SELECTION_CONTEXT;
    const sections = [guidance, ...groups];
    if (snapshotPath) sections.push(`DOM/HTML snapshot · \`${snapshotPath}\``);
    if (bodyNote) sections.push(`### Additional notes\n${bodyNote}`);
    body = sections.join("\n\n");
  }

  return body;
}
