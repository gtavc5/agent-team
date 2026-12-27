// The FTS alias is disposable. Never change the text addressed by read_entry,
// snippets or jumps, even when one glyph expands to several TeX characters.
const tex: Record<string, string> = {
  "∇": "nabla",
  "∑": "sum",
  "∏": "prod",
  "∫": "int",
  "∞": "infty",
  "∂": "partial",
  "√": "sqrt",
  "≤": "leq",
  "≥": "geq",
  "≠": "neq",
  "≈": "approx",
  "≡": "equiv",
  "×": "times",
  "÷": "div",
  "·": "cdot",
  "±": "pm",
  "→": "to",
  "⇒": "Rightarrow",
  "∈": "in",
  "∉": "notin",
  "∀": "forall",
  "∃": "exists",
  "∩": "cap",
  "∪": "cup",
  α: "alpha",
  β: "beta",
  γ: "gamma",
  δ: "delta",
  π: "pi",
  θ: "theta",
  λ: "lambda",
  σ: "sigma",
  μ: "mu",
  Δ: "Delta",
  Ω: "Omega",
};
const symbols = new RegExp(`[${Object.keys(tex).join("")}]`, "gu");

export function formulaText(text: string): string {
  return text.replace(symbols, (c) => `\\${tex[c]}`);
}

export function originalPosition(line: string, at: number): number {
  let extra = 0;
  for (const m of line.matchAll(symbols)) {
    if (m.index + extra >= at) break;
    extra += tex[m[0]].length;
    if (m.index + extra >= at) return m.index;
  }
  return at - extra;
}
