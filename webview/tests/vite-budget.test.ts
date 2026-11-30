// @vitest-environment node
import { expect, it } from "vitest";
import { checkBundleBudget } from "../vite.budget";

it("enforces raw UTF-8 chunk and initial-load budgets, except for the lazy parser", () => {
  const chunk = (name: string, bytes: number, imports: string[] = []) => ({
    type: "chunk" as const,
    name,
    fileName: name,
    code: "x".repeat(bytes),
    imports,
  });
  const html = (tags: string) => ({
    type: "asset" as const,
    source: `<script src='./entry.js'></script>${tags}`,
  });
  const bundle = {
    "index.html": html("<link href=base.js rel=modulepreload>"),
    "entry.js": chunk("entry", 500_000, ["base.js"]),
    "base.js": chunk("base", 400_000),
    "mermaid-parser.js": chunk("mermaid-parser", 700_000),
  };
  checkBundleBudget(bundle);
  const check = (change: Partial<typeof bundle>) => () =>
    checkBundleBudget({ ...bundle, ...change });
  expect(check({ "base.js": chunk("base", 400_001) })).toThrow(/Initial JavaScript/);
  expect(check({ "entry.js": { ...bundle["entry.js"], code: "é".repeat(250_001) } })).toThrow(
    /500000/,
  );
  expect(check({ "mermaid-parser.js": chunk("mermaid-parser", 700_001) })).toThrow(/700000/);
  for (const tag of [
    "<script src=./elk.js></script>",
    "<link rel=modulepreload href=/mermaid-parser.js>",
    "<script src=graphviz.js></script>",
  ])
    expect(check({ "index.html": html(tag) })).toThrow(/Diagram dependency/);
});
