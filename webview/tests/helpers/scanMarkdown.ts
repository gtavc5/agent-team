import Markdown, { type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

type Element = NonNullable<ExtraProps["node"]>;

// Use the panel's GFM parser so references, formatted headings, tables and
// code examples have Markdown semantics. No DOM or browser render is needed.
export function scanMarkdown(source: string) {
  const links: string[] = [],
    code: string[] = [],
    text: string[] = [];
  const anchors = new Set<string>();
  function visit(node: Element["children"][number]): string {
    if (node.type === "text") {
      text.push(node.value);
      return node.value;
    }
    if (node.type !== "element") return "";
    const value = node.children.map(visit).join("");
    const url = node.properties.href ?? node.properties.src;
    if (typeof url === "string") links.push(url);
    if (node.tagName === "code") code.push(value);
    if (/^h[1-6]$/.test(node.tagName)) {
      const base = value
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "")
        .replace(/ /g, "-");
      let slug = base;
      for (let i = 1; anchors.has(slug); i++) slug = `${base}-${i}`;
      anchors.add(slug);
    }
    return value;
  }
  Markdown({
    children: source,
    remarkPlugins: [remarkGfm],
    rehypePlugins: [
      () => (tree: Pick<Element, "children">) => {
        tree.children.forEach(visit);
      },
    ],
  });
  return { links, anchors, code, text };
}
