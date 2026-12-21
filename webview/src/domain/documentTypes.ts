const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx", "mkd", "mdown", "rmd"]);
const HTML_EXTENSIONS = new Set(["html", "htm"]);

export type DocumentKind = "markdown" | "html" | "source";
export type ReaderMode = "preview" | "source";
export interface ReaderTarget {
  path: string;
  literalPath?: boolean;
  line?: number;
  endLine?: number;
  fragment?: string;
}

export type ReaderContext =
  { kind: "workspace"; wsId: string } | { kind: "project"; projectId: string };

function extensionOf(filePath: string): string {
  const name = filePath.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function classifyDocument(filePath: string): DocumentKind {
  const ext = extensionOf(filePath);
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (HTML_EXTENSIONS.has(ext)) return "html";
  return "source";
}
