import { fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MdBlock, StreamingMdBlock } from "../src/chat/markdown";
import { repairMarkdownFences } from "../src/chat/markdownFences";
import { selectionToMarkdown } from "../src/ui/clipboard";

const snippet = [
  "# Install",
  "",
  "```bash",
  "npm install",
  "```",
  "",
  "$a+b$ https://example.test/，检查",
].join("\n");
const reply = "```markdown\n" + snippet + "\n```\n\nAfter.";

it("previews a nested example, switches to its unmodified source and copies safe fences", () => {
  const { container, getByRole, getByText } = render(<MdBlock>{reply}</MdBlock>);
  expect(getByRole("heading").textContent).toBe("Install");
  expect(container.querySelector("pre")?.textContent).toBe("npm install\n");
  expect(getByText("After.")).toBeTruthy();
  const expected = "````markdown\n" + snippet + "\n````\n\nAfter.";
  expect(selectionToMarkdown(container.innerHTML)).toBe(expected);
  fireEvent.click(getByRole("button", { name: "Source" }));
  expect(container.querySelector("pre")?.textContent).toBe(snippet + "\n");
  expect(selectionToMarkdown(container.innerHTML)).toBe(expected);
  fireEvent.click(getByRole("button", { name: "Preview" }));
  expect(getByRole("heading").textContent).toBe("Install");
});

it("preserves trailing prose and limits nested preview to one level", () => {
  const nested = "```md\n# Outer\n\n" + reply + "\n```\n\nDone.";
  const { getAllByRole, getByText, container } = render(<MdBlock>{nested}</MdBlock>);
  expect(getAllByRole("heading").map((el) => el.textContent)).toEqual(["Outer"]);
  expect(container.querySelector("pre")?.textContent).toBe(snippet + "\n");
  expect(getByText("Done.")).toBeTruthy();
});

it.each([
  "```markdown\n# Title\n```\n\nExplanation\n\n```\noutput\n```",
  "````markdown\n```bash\nls\n```\n````",
  "~~~markdown\n```bash\nls\n```\n~~~",
  "```ts\nconst s = '```markdown';\n```",
])("preserves valid or ambiguous syntax %j", (source) => {
  expect(repairMarkdownFences(source)).toBe(source);
});

it.each(
  [
    ["```markdown", "```", "plain", "```", "```"],
    ["```md", "- list", "  ```sh", "  ls", "  ```", "```"],
    ["```MDX", "```bash", "ls", "```", "tail", "```"],
  ].map((lines) => [lines]),
)("widens only the outer markers, including quoted CRLF snippets", (lines) => {
  const source = lines.map((line) => "> " + line).join("\r\n");
  const repaired = lines
    .map((line, i) => (i === 0 || i === lines.length - 1 ? "> `" : "> ") + line)
    .join("\r\n");
  expect(repairMarkdownFences(source)).toBe(repaired);
  expect(repairMarkdownFences(repaired)).toBe(repaired);
});

it("matches streaming and settled output across a nested fence arriving one marker at a time", () => {
  const source = "Intro\n\n```md\n# T\n\n```js\nx\n```\n\nTail\n```\n\nEnd";
  for (let i = 1; i <= source.length; i++) {
    const prefix = source.slice(0, i);
    expect(renderToStaticMarkup(<StreamingMdBlock>{prefix}</StreamingMdBlock>)).toBe(
      renderToStaticMarkup(<MdBlock>{prefix}</MdBlock>),
    );
  }
  const partial = source.slice(0, source.indexOf("Tail") + 4);
  expect(repairMarkdownFences(partial)).toBe(partial.replace("```md", "````md"));
});

it("keeps the incomplete HTML tail inert without suppressing a finished preview", () => {
  const first = "```htm\n<p>Done</p>\n```\n";
  const partial = first + "```html\n<script>1</script>\n``";
  const { container, rerender } = render(<StreamingMdBlock>{partial}</StreamingMdBlock>);
  expect(container.querySelectorAll("iframe")).toHaveLength(1);
  expect(container.querySelector("pre")?.textContent).toContain("script");
  rerender(<StreamingMdBlock>{partial + "`"}</StreamingMdBlock>);
  expect(container.querySelectorAll("iframe")).toHaveLength(2);
});

it("installs CSP before any snippet and grants JS only to the selected source", () => {
  const html = '<img src="https://example.test/a"><!-- <head> --><script>1</script>';
  const md = "```HTML\n" + html + "\n```";
  const { container, getByRole, getByText, rerender } = render(<MdBlock>{md}</MdBlock>);
  const frame = () => container.querySelector("iframe")!;
  expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
  const doc = frame().getAttribute("srcdoc")!;
  expect(doc.slice(0, doc.indexOf("<img"))).toMatch(
    /script-src 'nonce-([a-f0-9]{32})';.*<script nonce="\1"/,
  );
  expect(doc).toContain("connect-src 'none'");
  expect(getByText(/External resources blocked/)).toBeTruthy();
  expect(selectionToMarkdown(container.innerHTML)).toBe(md);
  fireEvent.click(getByRole("button", { name: "Run JS" }));
  expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame().getAttribute("srcdoc")).toContain("script-src 'unsafe-inline'");
  rerender(<MdBlock>{md.replace(">1<", ">2<")}</MdBlock>);
  expect(frame().srcdoc).toContain("script-src 'nonce-");
  fireEvent.click(getByRole("button", { name: "Run JS" }));
  fireEvent.click(getByRole("button", { name: "JS On" }));
  expect(frame().srcdoc).toContain("script-src 'nonce-");
  fireEvent.click(getByRole("button", { name: "Source" }));
  expect(frame()).toBeNull();
  expect(container.querySelector("pre")?.textContent).toBe(html.replace(">1<", ">2<") + "\n");
});

it("keeps GitHub alerts intact on copy and honors escaped markers", () => {
  const { container } = render(
    <MdBlock>{"> [!NOTE]\n> Check.\n\n> \\[!TIP]\n> Ordinary."}</MdBlock>,
  );
  const [note, ordinary] = container.querySelectorAll("blockquote");
  expect(note.textContent).toContain("Note");
  expect(note.textContent).not.toContain("[!NOTE]");
  expect(ordinary.textContent).toContain("[!TIP]");
  expect(selectionToMarkdown(note.outerHTML)).toBe("> [!NOTE]\n> Check.");
});
