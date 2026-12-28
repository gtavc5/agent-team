import { excludesMatch, type ParsedSearchQuery } from "../../../shared/search-query";
import { fuzzyScore } from "./fuzzy";

type Fields = readonly (string | null | undefined)[];

// Keep adjacent dictated words together. Literal body matches can satisfy part
// of a conjunction without ever feeding long descriptions into edit distance.
export function scoreLocalQuery(parsed: ParsedSearchQuery, fields: Fields, bodies: Fields = []) {
  if (parsed.authors.length) return null;
  if (
    parsed.excludes.length &&
    [...fields, ...bodies].some((f) => f && excludesMatch(f, parsed.excludes))
  )
    return null;
  if (!parsed.richClauses.length) return 0;
  const inBody = (word: string) => {
    const needle = word.toLowerCase();
    return bodies.some((f) => f?.toLowerCase().includes(needle));
  };
  let best: number | null = null;
  clauses: for (const clause of parsed.richClauses) {
    let total = 0;
    let spans = 0;
    for (let i = 0; i < clause.length;) {
      const term = clause[i++];
      spans++;
      if (term.quoted) {
        const needle = term.text.toLowerCase();
        const matches = fields.map((field) => field?.toLowerCase());
        if (matches[0] === needle) total += 1000;
        else if (matches.includes(needle)) total += 950;
        else if (matches.some((f) => f?.startsWith(needle))) total += 900;
        else if (matches.some((f) => f?.includes(needle))) total += 850;
        else if (inBody(needle)) total += 700;
        else continue clauses;
      } else {
        const words = [term.text];
        while (i < clause.length && !clause[i].quoted) words.push(clause[i++].text);
        const score = fuzzyScore(words.join(" "), fields);
        if (score !== null) total += score;
        else {
          if (!bodies.length) continue clauses;
          const rest = words.filter((word) => !inBody(word));
          if (rest.length === words.length || fuzzyScore(rest.join(" "), fields) === null)
            continue clauses;
          total += 200;
        }
      }
    }
    // Compare alternatives by match quality, independent of their length.
    best = Math.max(best ?? 0, total / spans);
  }
  return best;
}
