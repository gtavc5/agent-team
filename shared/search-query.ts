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
