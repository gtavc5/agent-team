import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { Plugin, Rolldown } from "vite";

type BudgetFile =
  | Pick<Rolldown.OutputChunk, "type" | "name" | "fileName" | "code" | "imports">
  | Pick<Rolldown.OutputAsset, "type" | "source">;

export function checkBundleBudget(bundle: Record<string, BudgetFile>) {
  const html = bundle["index.html"];
  if (html?.type !== "asset") throw new Error("Missing index.html");
  let parser: string | undefined;
  for (const chunk of Object.values(bundle)) {
    if (chunk.type !== "chunk") continue;
    if (chunk.name === "mermaid-parser") {
      if (parser) throw new Error("Duplicate mermaid-parser chunk");
      parser = chunk.fileName;
    }
    const limit = chunk.fileName === parser ? 700_000 : 500_000;
    const bytes = Buffer.byteLength(chunk.code);
    if (bytes > limit) throw new Error(`${chunk.fileName}: ${bytes} bytes exceeds ${limit}`);
  }

  const seen = new Set<string>();
  let initialBytes = 0;
  function initial(file: string) {
    if (seen.has(file)) return;
    seen.add(file);
    if (file === parser || /^(?:elk|mermaid|graphviz)/i.test(file.split("/").pop()!)) {
      throw new Error(`Diagram dependency in initial page: ${file}`);
    }
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") throw new Error(`Unknown initial script: ${file}`);
    initialBytes += Buffer.byteLength(chunk.code);
    chunk.imports.forEach(initial);
  }
  function visit(node: DefaultTreeAdapterTypes.Node) {
    if ("tagName" in node) {
      const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
      const url =
        node.tagName === "script"
          ? attrs.src
          : node.tagName === "link" &&
            attrs.rel?.toLowerCase().split(/\s+/).includes("modulepreload") &&
            attrs.href;
      if (url) initial(url.split(/[?#]/, 1)[0].replace(/^(?:\.\/|\/)/, ""));
    }
    if ("childNodes" in node) node.childNodes.forEach(visit);
  }
  visit(parse(Buffer.from(html.source).toString()));
  // 829,234 bytes for the entry and its static imports at main@6e589f3;
  // fork adds shell-i18n bilingual catalog and room discussion controls.
  if (!initialBytes || initialBytes > 1_000_000)
    throw new Error(`Initial JavaScript: ${initialBytes} bytes (budget 1000000)`);
}

export function bundleBudget(): Plugin {
  return {
    name: "webview-bundle-budget",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        checkBundleBudget(bundle);
      },
    },
  };
}
