import { logicalModelKey, sharedGeminiSlug, shortModel } from "./models";

interface Participant {
  name: string;
  id?: string;
  presetName?: string;
  model?: string;
}

type Mention<T> = { agent: T; start: number; end: number };

// Keep offsets in original UTF-16 units so a textarea edit and a server
// routing decision can both splice the exact token. Backtick spans may
// cross lines, but cannot cross a block quote or fenced block boundary.
function* prose(content: string) {
  let fence: string | undefined;
  let start = 0;
  for (const line of content.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const text = line[0].trimStart();
    const marker = /^(?:`{3,}|~{3,})/.exec(text)?.[0];
    if (!fence && !marker && !text.startsWith(">")) continue;
    if (start < line.index) yield* inline(content, start, line.index);
    if (fence) {
      if (marker?.startsWith(fence) && !text.slice(marker.length).trim()) fence = undefined;
    } else fence = marker;
    start = line.index + line[0].length;
  }
  if (start < content.length) yield* inline(content, start, content.length);
}

function* inline(content: string, start: number, end: number) {
  const runs = [...content.slice(start, end).matchAll(/`+/g)];
  const next = new Map<number, number>();
  const close: (number | undefined)[] = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const width = runs[i][0].length;
    close[i] = next.get(width);
    next.set(width, i);
  }
  let offset = start;
  for (let i = 0; i < runs.length; i++) {
    const j = close[i];
    if (j === undefined) continue;
    yield { offset, text: content.slice(offset, start + runs[i].index) };
    offset = start + runs[j].index + runs[j][0].length;
    i = j;
  }
  yield { offset, text: content.slice(offset, end) };
}

const opener = /(?<![A-Za-z0-9._%+\-])[@＠]/g;

export function mentionTrigger(content: string, cursor: number) {
  for (const { offset, text } of prose(content)) {
    if (cursor <= offset || cursor > offset + text.length) continue;
    const before = text.slice(0, cursor - offset);
    const last = [...before.matchAll(opener)].at(-1);
    if (!last) return;
    const query = before.slice(last.index + 1);
    if (!/[\s@＠]/.test(query)) return { start: offset + last.index, query };
  }
}

function modelAliases(id: string) {
  const short = shortModel(id);
  const labels = new Set([id, short, short.replace(/\s+/g, "-")]);
  const slug = sharedGeminiSlug(id);
  if (slug) {
    labels.add(`antigravity-acp/${slug}`);
    labels.add(`google-ai-ultra/${slug}`);
  }
  for (const label of [id, short.replace(/\s+/g, "-")]) {
    for (const match of label.matchAll(/[-/]/g)) labels.add(label.slice(match.index + 1));
  }
  return labels;
}

function mentions<T extends Participant>(content: string, roster: readonly T[], aside: boolean) {
  const found: Mention<T>[] = [];
  if (!/[@＠]/.test(content) || !roster.length) return found;
  const byLabel = new Map<string, T>();
  for (const agent of roster) {
    for (const value of [agent.name, agent.id, aside && agent.presetName]) {
      const label = value && value.trim().toLowerCase();
      if (label && !byLabel.has(label)) byLabel.set(label, agent);
    }
  }
  if (aside) {
    // Exact model IDs take precedence over ambiguous short labels and suffixes.
    const aliases = new Map<string, T | null>();
    for (const agent of roster) {
      const id = agent.model?.trim();
      if (!id) continue;
      if (!byLabel.has(id.toLowerCase())) byLabel.set(id.toLowerCase(), agent);
      for (const value of modelAliases(id)) {
        const key = value.toLowerCase();
        const existing = aliases.get(key);
        if (existing === undefined) aliases.set(key, agent);
        else if (existing && logicalModelKey(existing.model!) !== logicalModelKey(id))
          aliases.set(key, null);
      }
    }
    for (const [key, agent] of aliases)
      if (key && agent && !byLabel.has(key)) byLabel.set(key, agent);
  }
  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length);
  for (const { offset, text } of prose(content)) {
    for (const match of text.matchAll(opener)) {
      const start = offset + match.index;
      if (start < (found.at(-1)?.end ?? 0)) continue;
      const at = match.index + 1;
      const label = labels.find(
        (name) =>
          text.slice(at, at + name.length).toLowerCase() === name &&
          !/[A-Za-z0-9_\-]/.test(text[at + name.length] ?? "") &&
          text[at + name.length] !== "/",
      );
      if (label) found.push({ agent: byLabel.get(label)!, start, end: start + label.length + 1 });
    }
  }
  return found;
}

export function agentMentions<T extends Participant>(content: string, roster: readonly T[]) {
  return mentions(content, roster, false);
}

export function asideMentions<T extends Participant>(content: string, roster: readonly T[]) {
  return mentions(content, roster, true);
}

export function routeMessage<T extends Participant>(content: string, roster: readonly T[]) {
  const match = agentMentions(content, roster)[0];
  if (!match) return { content };
  const before = content.slice(0, match.start);
  const after = content.slice(match.end);
  return {
    agent: match.agent,
    content: (before + (/\s$/.test(before) ? after.replace(/^[ \t]+/, "") : after)).trim(),
  };
}
