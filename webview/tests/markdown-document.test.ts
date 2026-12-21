import { describe, it, expect } from "vitest";
import { extractFrontmatter } from "../src/documents/Frontmatter";
import { createSlugger, parseDocumentLink } from "../src/documents/documentLinks";
import { classifyDocument } from "../src/domain/documentTypes";

describe("Frontmatter extraction", () => {
  it("parses valid YAML frontmatter including lists and strips it from body", () => {
    const doc = [
      "---",
      "title: Architecture Guide",
      "tags: [design, markdown]",
      "authors:",
      "  - Alice",
      "  - Bob",
      "---",
      "",
      "# Overview",
    ].join("\n");
    const res = extractFrontmatter(doc);
    expect(res.kind).toBe("valid");
    if (res.kind === "valid") {
      expect(res.fields).toEqual([
        { key: "title", value: "Architecture Guide" },
        { key: "tags", value: ["design", "markdown"] },
        { key: "authors", value: ["Alice", "Bob"] },
      ]);
      expect(res.body.trim()).toBe("# Overview");
    }
  });

  it("does not misclassify a leading horizontal rule followed by prose", () => {
    const doc = "---\n\n# Just a heading\n\n---\n";
    expect(extractFrontmatter(doc).kind).toBe("none");
  });
});

describe("Document slugs, links and classification", () => {
  it("slugifies ASCII, CJK, and duplicate headings consistently", () => {
    const slug = createSlugger();
    expect(slug("Getting Started")).toBe("getting-started");
    expect(slug("Getting Started")).toBe("getting-started-1");
    expect(slug("Getting Started-1")).toBe("getting-started-1-1");
    const numeric = slug("2026");
    expect(parseDocumentLink("./guide.md#" + numeric)).toEqual({
      kind: "file",
      target: { path: "./guide.md", fragment: numeric },
    });
    expect(slug("安装指南")).toBe("安装指南");
    expect(slug("API & Architecture")).toBe("api-architecture");
  });

  it("parses section links, cross-file section links, line links, and encoded paths", () => {
    expect(parseDocumentLink("#installation")).toEqual({
      kind: "section",
      fragment: "installation",
    });
    expect(parseDocumentLink("#%E5%AE%89%E8%A3%85")).toEqual({
      kind: "section",
      fragment: "安装",
    });
    expect(parseDocumentLink("#L42")).toEqual({
      kind: "section",
      fragment: "L42",
      line: 42,
    });
    expect(parseDocumentLink("./guide.md#setup")).toEqual({
      kind: "file",
      target: { path: "./guide.md", fragment: "setup" },
    });
    expect(parseDocumentLink("my%20doc.md#L10-L20")).toEqual({
      kind: "file",
      target: { path: "my doc.md", line: 10, endLine: 20 },
    });
    expect(parseDocumentLink("javascript:alert(1)")).toBeNull();
  });

  it("classifies markdown and html extensions independently of highlight.js", () => {
    expect(classifyDocument("README.md")).toBe("markdown");
    expect(classifyDocument("guide.markdown")).toBe("markdown");
    expect(classifyDocument("doc.mdx")).toBe("markdown");
    expect(classifyDocument("demo/index.html")).toBe("html");
    expect(classifyDocument("page.HTM")).toBe("html");
    expect(classifyDocument("config.xml")).toBe("source");
    expect(classifyDocument("icon.svg")).toBe("source");
  });
});
