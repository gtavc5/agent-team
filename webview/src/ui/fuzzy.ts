function words(text: string) {
  return (
    text
      .normalize("NFKC")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

// Optimal string alignment with adjacent transpositions. Keep long prose out
// of edit distance and stop when the entire row exceeds the budget.
function near(a: string, b: string, limit: number) {
  if (Math.abs(a.length - b.length) > limit || a.length > 40) return false;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  let prior = row;
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        next[j] = Math.min(next[j], prior[j - 2] + 1);
      best = Math.min(best, next[j]);
    }
    if (best > limit) return false;
    prior = row;
    row = next;
  }
  return row[b.length] <= limit;
}

function approximate(q: string, t: string, paired: boolean) {
  if (q.length < 4 || q[0] !== t[0] || !/^[a-z]+$/.test(q)) return false;
  if (near(q, t, q.length >= 6 || (t.length >= 4 && q.at(-1) === t.at(-1)) ? 2 : 1)) return true;
  if (t.length > q.length * 2) return false;
  // With a second search term, allow a dropped vowel (clip → collapse).
  let pos = 0;
  for (const c of q) {
    const found = t.indexOf(c, pos);
    if (found < 0) {
      if (!paired || !/[aeiou]/.test(c)) return false;
      paired = false;
    } else pos = found + 1;
  }
  return true;
}

function hanMatch(q: string, field: string) {
  const chars = field.replace(/[^\p{Script=Han}]/gu, "");
  for (let i = 0; i <= chars.length - q.length; i++) {
    let misses = 0;
    for (let j = 0; j < q.length && misses < 2; j++) misses += Number(q[j] !== chars[i + j]);
    if (misses <= 1) return true;
  }
  return false;
}

export function fuzzyScore(
  query: string,
  fields: readonly (string | null | undefined)[],
): number | null {
  if (!query.trim()) return 0;
  const tokens = words(query);
  if (!tokens.length) return null;
  const folded = tokens.join("");
  const targets: string[] = [];
  let score = 0;
  for (const field of fields) {
    if (!field) continue;
    const parts = words(field);
    const joined = parts.join("");
    if (joined === folded) return field === fields[0] ? 1000 : 950;
    if (joined.startsWith(folded)) score = Math.max(score, 900 + 1 / joined.length);
    else if (folded.length >= 4 && joined.includes(folded)) score = Math.max(score, 800);
    for (let i = 0; i < parts.length; i++) {
      targets.push(parts[i]);
      if (i) targets.push(parts[i - 1] + parts[i]);
    }
  }
  if (score) return score;
  const literal = (q: string) =>
    targets.some(
      (t) => t.startsWith(q) || ((q.length >= 4 || /\p{Script=Han}/u.test(q)) && t.includes(q)),
    );
  if (tokens.every(literal)) return 600;
  // Try adjacent dictated words together without committing to a split
  // that could swallow the next term ("a site composer", "add hook cmd k").
  const matched = [true];
  for (let i = 0; i < tokens.length; i++) {
    if (!matched[i]) continue;
    const q = tokens[i];
    if (
      literal(q) ||
      targets.some((t) => approximate(q, t, tokens.length > 1)) ||
      (/^\p{Script=Han}{3,}$/u.test(q) && fields.some((f) => f && hanMatch(q, f)))
    )
      matched[i + 1] = true;
    if (i + 1 < tokens.length) {
      const pair = (q + tokens[i + 1]).replace(/([a-z])\1+/g, "$1");
      if (targets.some((t) => approximate(pair, t, false))) matched[i + 2] = true;
    }
  }
  return matched[tokens.length] ? 300 : null;
}
