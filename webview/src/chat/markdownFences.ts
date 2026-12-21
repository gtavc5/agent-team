const MARKDOWN_LANGUAGE = /^(?:markdown|md|mdx|mkd|mdown|rmd)$/i;

export function isMarkdownLanguage(language: string): boolean {
  return MARKDOWN_LANGUAGE.test(language);
}

interface Fence {
  depth: number;
  indent: number;
  marker: string;
  language: string;
  offset: number;
}

const QUOTES = /^((?: {0,3}>[ \t]?)*)/;
const FENCE = /^( *)(`{3,}|~{3,})(.*)\r?$/;
const LIST_ITEM = /^ *(?:[-*+]|\d{1,9}[.)])[ \t]+/;

function parse(line: string): Fence | null {
  const prefix = QUOTES.exec(line)![0];
  const match = FENCE.exec(line.slice(prefix.length));
  if (!match) return null;
  const [, spaces, marker, info] = match;
  if (marker[0] === "`" && info.includes("`")) return null;
  return {
    depth: prefix.split(">").length - 1,
    indent: spaces.length,
    marker,
    language: info.trim().split(/\s+/, 1)[0],
    offset: prefix.length + spaces.length,
  };
}

function closes(candidate: Fence, open: Fence) {
  return (
    !candidate.language &&
    candidate.depth === open.depth &&
    candidate.marker.startsWith(open.marker) &&
    candidate.indent <= open.indent + 3
  );
}

function markdown(fence: Fence) {
  return fence.marker === "```" && isMarkdownLanguage(fence.language);
}

function quoteDepth(line: string) {
  return QUOTES.exec(line)![0].split(">").length - 1;
}

// A bare fence usually ends the snippet. Recognize an unlabeled child only
// with a matching indented pair or adjacent inner and outer closing lines.
function unlabeledChild(
  lines: string[],
  at: number,
  open: Fence,
  candidate: Fence,
  allowPlain: boolean,
): boolean {
  const indented = candidate.indent > open.indent;
  if (!indented && !allowPlain) return false;
  let body = false;
  let closed = false;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i];
    if (quoteDepth(line) < open.depth) return false;
    if (!line.slice(QUOTES.exec(line)![0].length).trim()) continue;
    const token = parse(line);
    if (closed) {
      if (token && token.indent <= 3 && closes(token, open)) return true;
      if (!indented) return false;
    } else if (token && closes(token, open)) {
      if (!closes(token, candidate) || (indented ? token.indent < candidate.indent : !body))
        return false;
      closed = true;
    } else {
      body = true;
    }
  }
  return false;
}

function widen(line: string, token: Fence, width: number) {
  return (
    line.slice(0, token.offset) + "`".repeat(width) + line.slice(token.offset + token.marker.length)
  );
}

// Only repair triple-backtick Markdown examples. A partial reply can end
// anywhere in a child: widen the opener but never synthesize a closing line.
export function repairMarkdownFences(source: string): string {
  if (!/```[ \t]*(?:markdown|md|mdx|mkd|mdown|rmd)\b/i.test(source)) return source;
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = parse(lines[i]);
    if (!open || open.indent > 3) continue;
    const children: Fence[] = [];
    const eligible = markdown(open);
    let width = 3;
    let sawContent = false;
    let sawChild = false;
    let inList = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j];
      const depth = quoteDepth(line);
      if (depth < open.depth) break;
      const inner = parse(line);
      if (!eligible) {
        if (inner && inner.indent <= 3 && closes(inner, open)) {
          j++;
          break;
        }
        continue;
      }
      const body = line.slice(QUOTES.exec(line)![0].length);
      if (!inner || inner.indent > (inList || children.length ? 12 : 3)) {
        if (body.trim()) {
          sawContent = true;
          inList = LIST_ITEM.test(body) || (inList && /^ {2}/.test(body));
        }
        continue;
      }
      inList = false;
      // CommonMark ends quoted fences when their container ends.
      while (children.length && children.at(-1)!.depth > depth) children.pop();
      const top = children.at(-1);
      if (top && closes(inner, top)) {
        children.pop();
      } else if (!top && closes(inner, open) && inner.indent <= 3) {
        if (!unlabeledChild(lines, j, open, inner, !sawContent || sawChild)) {
          if (inner.marker.length < width) lines[j] = widen(line, inner, width);
          j++;
          break;
        }
        children.push(inner);
      } else if ((!top || markdown(top)) && (inner.language || inner.marker[0] === "~")) {
        children.push(inner);
        sawChild ||= !!inner.language;
      }
      sawContent = true;
      if (inner.depth === open.depth && inner.indent <= 3 && inner.marker[0] === "`") {
        width = Math.max(width, inner.marker.length + 1);
      }
    }
    if (eligible && width > 3) lines[i] = widen(lines[i], open, width);
    i = j - 1;
  }
  return lines.join("\n");
}
