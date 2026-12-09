import { fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { FileOpenContext } from "../src/ui/fileRef";
import { InlineMd, loadMath, MdBlock, StreamingMdBlock } from "../src/chat/markdown";
import { EventItem } from "../src/chat/messages";
import { planSource, type RawBlock } from "../src/ui/planSource";
import { agent } from "./helpers/fixtures";

const parsed = vi.hoisted(() => [] as (string | null | undefined)[]);
vi.mock("react-markdown", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-markdown")>();
  return {
    ...real,
    default: (props: ComponentProps<typeof real.default>) => {
      parsed.push(props.children);
      return real.default(props);
    },
  };
});

afterEach(() => vi.unstubAllGlobals());

const payload = JSON.stringify({ report: "x".repeat(30 * 1024) });

it.each([
  ["MdBlock", MdBlock],
  ["StreamingMdBlock", StreamingMdBlock],
] as const)("bounds oversized parses in %s", (_name, Block) => {
  parsed.length = 0;
  const view = render(<Block>{`Before.\n\n\`\`\`json\n${payload}`}</Block>);
  view.rerender(<Block>{`Before.\n\n\`\`\`json\n${payload}\n\`\`\`\n\nAfter.`}</Block>);
  expect(parsed.length).toBeGreaterThan(0);
  for (const source of parsed) expect(source?.length).toBeLessThanOrEqual(24 * 1024);
  expect(view.container.querySelector("pre code")?.textContent).toBe(payload);
  expect(view.getByText("After.")).toBeTruthy();
});

it("preserves a details summary and fold around an oversized report", () => {
  const { container } = render(
    <StreamingMdBlock>{`<details open><summary>Report</summary>\n\n${payload}\n\n</details>`}</StreamingMdBlock>,
  );
  expect(container.querySelector("details[open] > summary")?.textContent).toBe("Report");
  expect(container.querySelector("details pre code")?.textContent).toBe(payload);
});

it("keeps an oversized worker report's Finished prefix before its placeholder", () => {
  const { container } = render(
    <MdBlock workerAgent={agent("a", { name: "Worker" })} workerPrefix="Finished:">
      {`Finished:\n${payload}`}
    </MdBlock>,
  );
  const prefix = container.querySelector(".worker-report-prefix")!;
  expect(prefix.textContent).toContain("Worker Finished:");
  const block = container.querySelector(".code-block")!;
  expect(prefix.parentElement?.nextElementSibling).toBe(block);
  expect(block.querySelector("code")?.textContent).toBe(payload);
});

it("copies the full PlainText fallback when no raw opener is provided", async () => {
  const raw = "a long plain-text line\r\n".repeat(1600) + "end  ";
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const view = render(<MdBlock>{`\`\`\`text\n${raw}\n\`\`\``}</MdBlock>);
  const code = view.container.querySelector(".code-block pre code")!;
  expect(code.querySelectorAll(":scope > span").length).toBeGreaterThan(1);
  expect(code.textContent).toBe(raw);
  expect(view.container.querySelector(".raw-excerpt-btn")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Copy" }));
  await view.findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(raw);
});

it("keeps existing DOM mounted when a streaming block crosses 24 KB", () => {
  const view = render(
    <StreamingMdBlock
      excerpt
    >{`<details open><summary>Report</summary>\n\nshort\n\n</details>`}</StreamingMdBlock>,
  );
  const details = view.container.querySelector("details")!;
  view.rerender(
    <StreamingMdBlock
      excerpt
    >{`<details open><summary>Report</summary>\n\n${payload}\n\n</details>`}</StreamingMdBlock>,
  );
  expect(view.container.querySelector("details")).toBe(details);
  expect(details.open).toBe(true);
  expect(view.container.querySelector("button.raw-excerpt-btn")).toBeNull();
  expect(view.container.querySelector("span.raw-excerpt-btn")?.textContent).toContain("streaming");
});

it("opens a chat excerpt with its RawBlock and opener instead of a code copy action", () => {
  const source = `\`\`\`json\n${payload}\n\`\`\``;
  const [block] = planSource(source).raws;
  const open = vi.fn<(raw: RawBlock, opener: HTMLElement) => void>();
  const { container, getByRole } = render(<MdBlock onOpenRaw={open}>{source}</MdBlock>);
  const opener = getByRole("button", { name: block.elisionLabel });
  expect(opener.title).toBe(block.openLabel);
  expect(container.querySelector(".raw-excerpt .raw-excerpt-btn")).toBe(opener);
  expect(container.querySelector(".code-block, .copy-btn")).toBeNull();
  fireEvent.click(opener);
  expect(open).toHaveBeenCalledExactlyOnceWith(block, opener);
});

it("isolates external navigation and only opens a file reference through the workspace", () => {
  const open = vi.fn();
  const { container, getByRole } = render(
    <FileOpenContext.Provider value={open}>
      <MdBlock>
        {[
          "[`local`](file:///repo/my%20file.ts#L3-L5)",
          "[docs](https://example.test/guide)",
          "[unsafe](javascript:void)",
          "[unsupported](irc://example.test/room)",
          "[fragment](#local)",
        ].join(" · ")}
      </MdBlock>
    </FileOpenContext.Provider>,
  );
  const links = [...container.querySelectorAll("a")];
  expect(links.map((a) => [a.textContent, a.getAttribute("href"), a.target, a.rel])).toEqual([
    ["docs", "https://example.test/guide", "_blank", "noopener noreferrer"],
  ]);
  const local = getByRole("button", { name: "local" });
  expect(local.querySelector("code")).toBeNull();
  expect(container.querySelectorAll(".file-ref")).toHaveLength(1);
  const inert = [...container.querySelectorAll("code:not(.file-ref)")];
  expect(inert.map((el) => el.textContent)).toEqual(["unsafe", "unsupported", "fragment"]);
  inert.forEach((el) => fireEvent.click(el));
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(local);
  expect(open).toHaveBeenCalledExactlyOnceWith("/repo/my file.ts#L3-L5");
});

it("admits Markdown line breaks and block folds, not raw HTML or event attributes", () => {
  const { container } = render(
    <MdBlock>
      {[
        "- first<br>second",
        "| Head |\n|---|\n| one<BR />two |",
        "<details open><summary>Facts</summary>\n\n**body**\n\n</details>",
        'use <details> here; <script>probe</script> and <kbd onmouseover="probe">key</kbd>',
      ].join("\n\n")}
    </MdBlock>,
  );
  expect(container.querySelector("li br")).not.toBeNull();
  expect(container.querySelector("td br")).not.toBeNull();
  expect(container.querySelector("details[open] summary")?.textContent).toBe("Facts");
  expect(container.querySelector("details strong")?.textContent).toBe("body");
  expect(container.querySelectorAll("details")).toHaveLength(1);
  expect(container.querySelector("script, kbd, [onmouseover]")).toBeNull();
  expect(container.textContent).toContain("use <details> here; <script>probe</script>");
});

it.each([
  "Intro\n\n- one\n\n- two\n\n  continued\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nEnd.",
  "```x``` is inline.\n\n<!--\nhidden\n\ncomment\n-->\n\nAfter.",
  "Intro\n\n<details><summary>S</summary>\n\n- x\n\n</details>\n\nEnd.",
])("matches a full Markdown parse during streaming: %s", (source) => {
  for (let end = 1; end <= source.length; end++) {
    const text = source.slice(0, end);
    expect(renderToStaticMarkup(<StreamingMdBlock>{text}</StreamingMdBlock>)).toBe(
      renderToStaticMarkup(<MdBlock>{text}</MdBlock>),
    );
  }
});

it("resolves escaped reference labels across streamed blocks", () => {
  const { getByRole } = render(
    <StreamingMdBlock>{"See [docs][a\\]b].\n\n[a\\]b]: https://example.test"}</StreamingMdBlock>,
  );
  expect(getByRole("link", { name: "docs" }).getAttribute("href")).toBe("https://example.test");
});

it("re-parses only the growing block", () => {
  const head = "First paragraph.\n\n```ts\nconst a = 1;\n```\n\nSecond ";
  const { rerender } = render(<StreamingMdBlock>{head}</StreamingMdBlock>);
  parsed.length = 0;
  rerender(<StreamingMdBlock>{head + "paragraph"}</StreamingMdBlock>);
  expect(parsed).toEqual(["Second paragraph"]);
});

it("highlights supported code without interpreting an unknown language", () => {
  const { container } = render(
    <MdBlock>{"```cpp\nint x = 0;\n```\n\n```unknown\nx = 1\n```"}</MdBlock>,
  );
  const [known, unknown] = container.querySelectorAll("pre code");
  expect(known.querySelector(".hljs-type, .hljs-keyword")).not.toBeNull();
  expect(unknown.childElementCount).toBe(0);
  expect(unknown.textContent).toBe("x = 1\n");
});

it("preserves CJK emphasis and separates bare URLs at punctuation, not explicit URLs", () => {
  const { container } = render(
    <MdBlock>
      {"状态是**“done”**。链接：**https://x.com/a**，https://y.com/b。 [中文](https://z.com/中文)"}
    </MdBlock>,
  );
  expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
    "https://x.com/a",
    "https://y.com/b",
    encodeURI("https://z.com/中文"),
  ]);
  expect([...container.querySelectorAll("strong")].map((el) => el.textContent)).toEqual([
    "“done”",
    "https://x.com/a",
  ]);
});

it("renders real math and emphasis in thinking without interpreting shell or path syntax", async () => {
  await loadMath();
  const literal = String.raw`find . \( -name '*.ts' \); echo $(a):$(b); test \[ $a = $b \]; /a/_b_/c`;
  const { container } = render(
    <EventItem
      ev={{
        kind: "thinking",
        content: `${literal}; **src/foo/*/bar.ts**; ${String.raw`\(-x_1 + x_2\)`}`,
      }}
    />,
  );
  const body = container.querySelector(".event-thinking .event-content")!;
  expect(body.textContent).toContain(literal);
  expect([...body.querySelectorAll("em, strong")].map((node) => node.textContent)).toEqual([
    "src/foo/*/bar.ts",
  ]);
  expect(body.querySelectorAll(".katex")).toHaveLength(1);
  expect(body.querySelector(".katex-error")).toBeNull();
});

it("retries the math chunk after a failed load", async () => {
  vi.resetModules();
  let fail = true;
  vi.doMock("../src/chat/mathPlugins", async (importOriginal) => {
    if (fail) throw new Error("chunk gone");
    return importOriginal();
  });
  try {
    const { loadMath: load } = await import("../src/chat/markdown");
    await expect(load()).rejects.toThrow();
    fail = false;
    await expect(load()).resolves.toHaveProperty("remark");
  } finally {
    vi.doUnmock("../src/chat/mathPlugins");
  }
});

it("renders inline row formatting without promoting list or tag markers", () => {
  const { container } = render(<InlineMd>{"1. **scan** <details> ~/file ~~old~~"}</InlineMd>);
  expect(container.textContent).toBe("1. scan <details> ~/file old");
  expect(container.querySelector("strong")?.textContent).toBe("scan");
  expect(container.querySelector("del")?.textContent).toBe("old");
  expect(container.querySelector("li, details")).toBeNull();
});
