// Words, "quoted phrases" kept whole, and standalone unquoted uppercase OR
// separating alternatives (with at least one term on both sides).
export function parseQueryClauses(query: string): string[][] {
  const tokens = [...query.matchAll(/"([^"]+)"|(\S+)/g)].map((m) =>
    m[1] !== undefined ? { text: m[1], quoted: true } : { text: m[2], quoted: false },
  );
  if (tokens.length === 0) return [];
  const isUnquotedOr = (token: { text: string; quoted: boolean }) =>
    !token.quoted && token.text === "OR";
  const clauses: string[][] = [];
  let current: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      isUnquotedOr(token) &&
      current.length > 0 &&
      i + 1 < tokens.length &&
      !isUnquotedOr(tokens[i + 1])
    ) {
      clauses.push(current);
      current = [];
    } else {
      current.push(token.text);
    }
  }
  if (current.length > 0) clauses.push(current);
  return clauses;
}

// Both local titles and server hits must use the same project set. A typed
// name can match multiple projects. The picker uses IDs to choose just one.
export function parsePaletteQuery<T extends { id: string; name: string }>(
  input: string,
  all: readonly T[],
) {
  const source = input.trimStart();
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
