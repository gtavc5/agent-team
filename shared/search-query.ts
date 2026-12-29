export interface ParsedTerm {
  text: string;
  quoted: boolean;
}

export interface ParsedSearchQuery {
  clauses: string[][];
  richClauses: ParsedTerm[][];
  excludes: string[];
  authors: string[];
}

type QueryToken =
  | { kind: "term"; text: string; quoted: boolean }
  | { kind: "exclude"; text: string }
  | { kind: "author"; text: string };

function normalizeQuotes(text: string) {
  return text.replace(/[“”＂]/g, '"').replace(/[‘’]/g, "'");
}

// Preserve punctuation-only searches instead of turning them into match-all.
function normalizeSearchQuery(text: string) {
  const normalized = normalizeQuotes(text.trimEnd());
  return normalized.replace(/[。.，,？！?!]+$/u, "").trimEnd() || normalized;
}

// Tokenize Google/Alfred search syntax:
// - from:name / from:"Multi Word" -> author filter
// - -word / -"phrase" (not --flag or lone -) -> exclude filter
// - "quoted phrase" -> literal positive term
// - unquoted uppercase OR / AND between positive terms -> disjunction / conjunction
export function parseSearchQuery(query: string, { dictation = true } = {}): ParsedSearchQuery {
  const raw = [
    ...(dictation ? normalizeSearchQuery(query) : query).matchAll(
      /from:"([^"]+)"|from:(\S+)|-"([^"]+)"|-([^\s"-]\S*)|"([^"]+)"|(\S+)/gi,
    ),
  ];
  const tokens: QueryToken[] = [];
  for (const m of raw) {
    if (m[1] !== undefined || m[2] !== undefined) {
      const text = (m[1] ?? m[2]).trim();
      if (text) tokens.push({ kind: "author", text });
    } else if (m[3] !== undefined || m[4] !== undefined) {
      const text = (m[3] ?? m[4]).trim();
      if (text) tokens.push({ kind: "exclude", text });
    } else if (m[5] !== undefined) {
      tokens.push({ kind: "term", text: m[5], quoted: true });
    } else if (m[6] !== undefined) {
      tokens.push({ kind: "term", text: m[6], quoted: false });
    }
  }
  const excludes: string[] = [];
  const authors: string[] = [];
  const terms: ParsedTerm[] = [];
  for (const tok of tokens) {
    if (tok.kind === "exclude") excludes.push(tok.text);
    else if (tok.kind === "author") authors.push(tok.text);
    else terms.push({ text: tok.text, quoted: tok.quoted });
  }
  // A lone -term with no positive terms or author filter (e.g. searching "-Wall")
  // has nothing to exclude from, so search for it literally.
  if (terms.length === 0 && authors.length === 0 && excludes.length > 0) {
    const literal = excludes.map((ex) => ({ text: `-${ex}`, quoted: false }));
    return {
      clauses: [literal.map((t) => t.text)],
      richClauses: [literal],
      excludes: [],
      authors: [],
    };
  }
  if (terms.length === 0) return { clauses: [], richClauses: [], excludes, authors };

  const isUnquotedOr = (t: ParsedTerm) => !t.quoted && t.text === "OR";
  const isUnquotedAnd = (t: ParsedTerm) => !t.quoted && t.text === "AND";
  const isOperator = (t: ParsedTerm) => isUnquotedOr(t) || isUnquotedAnd(t);

  const richClauses: ParsedTerm[][] = [];
  let current: ParsedTerm[] = [];
  for (let i = 0; i < terms.length; i++) {
    const token = terms[i];
    const next = terms[i + 1];
    if (isUnquotedOr(token) && current.length > 0 && next && !isOperator(next)) {
      richClauses.push(current);
      current = [];
    } else if (isUnquotedAnd(token) && current.length > 0 && next && !isOperator(next)) {
      // Explicit AND is equivalent to space; do not treat it as a literal word.
      continue;
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) richClauses.push(current);
  return {
    clauses: richClauses.map((c) => c.map((t) => t.text)),
    richClauses,
    excludes,
    authors,
  };
}

// Words, "quoted phrases" kept whole, standalone unquoted uppercase AND/OR,
// with -exclude and from:author modifiers stripped out.
export function parseQueryClauses(query: string): string[][] {
  return parseSearchQuery(query).clauses;
}

export function excludesMatch(haystack: string, excludes: readonly string[]): boolean {
  if (excludes.length === 0) return false;
  const lower = haystack.toLowerCase();
  return excludes.some((ex) => lower.includes(ex.toLowerCase()));
}

const FILE_BOUNDARY_RE = /[/\\._\-\s]/;

// Prefer exact filename and word-boundary matches over mid-word directory hits
// (so "MIT" ranks MIT-LICENSE.md well above primitives/config.ts).
function scoreFilePath(filePath: string, needle: string): number {
  const lowerPath = filePath.toLowerCase();
  const slash = Math.max(lowerPath.lastIndexOf("/"), lowerPath.lastIndexOf("\\"));
  const baseStart = slash + 1;
  const base = lowerPath.slice(baseStart);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;

  if (base === needle || stem === needle) return 400;

  const baseIdx = base.indexOf(needle);
  if (baseIdx >= 0) {
    const ch = filePath[baseStart + baseIdx];
    const camel = ch >= "A" && ch <= "Z";
    if (baseIdx === 0 || FILE_BOUNDARY_RE.test(base[baseIdx - 1]) || camel) {
      return 300 - Math.min(baseIdx, 50);
    }
    return 100 - Math.min(baseIdx, 50);
  }

  const pathIdx = lowerPath.indexOf(needle);
  if (pathIdx < 0) return -1;
  if (pathIdx === 0 || FILE_BOUNDARY_RE.test(lowerPath[pathIdx - 1])) return 200;
  return 0;
}

export function scoreFileClauses(
  filePath: string,
  clauses: readonly (readonly string[])[],
): number {
  const lower = filePath.toLowerCase();
  let best = -1;
  for (const clause of clauses) {
    if (clause.length === 0) continue;
    const cleaned = clause.map((t) => t.replace(/:\d+$/, "").toLowerCase()).filter(Boolean);
    if (cleaned.length === 0) continue;
    if (!cleaned.every((t) => lower.includes(t))) continue;
    const score = Math.max(...cleaned.map((t) => scoreFilePath(filePath, t)));
    if (score > best) best = score;
  }
  return best;
}

// Both local titles and server hits must use the same project set. A typed
// name can match multiple projects. The picker uses IDs to choose just one.
export function parsePaletteQuery<T extends { id: string; name: string }>(
  input: string,
  all: readonly T[],
) {
  const source = normalizeQuotes(input.trimStart());
  const match = /^@(?:"([^"]+)"|(\S+))(?:\s+|$)/.exec(source);
  const key = (match?.[1] ?? match?.[2])?.toLowerCase();
  const chats = key === "chats";
  let matches: T[] = [];
  if (key && !chats) {
    // A name is user-editable and can even be another project's ID.
    const exact = all.find((p) => p.id.toLowerCase() === key);
    matches = exact ? [exact] : all.filter((p) => p.name.toLowerCase() === key);
  }
  // Unrecognized tokens such as @types/node are literal search terms.
  const prefix = match && (chats || matches.length) ? match[0] : "";
  return {
    query: source.slice(prefix.length).trimEnd(),
    prefix,
    chats,
    projects: prefix ? matches : all,
    includesSession(projectId?: string) {
      if (!prefix) return true;
      return chats ? !projectId : matches.some((p) => p.id === projectId);
    },
  };
}
