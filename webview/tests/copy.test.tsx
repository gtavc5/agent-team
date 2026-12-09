import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { EventItem, MessageItem } from "../src/chat/messages";
import { loadMath, MdBlock } from "../src/chat/markdown";
import { FileOpenContext } from "../src/ui/fileRef";
import { copySelectionAsMarkdown, MAX_COPY_HTML } from "../src/ui/clipboard";
import { PlainText } from "../src/ui/PlainText";
import { planSource } from "../src/ui/planSource";
import type { Message } from "../src/domain/client";
import { message } from "./helpers/fixtures";

const reply =
  "## Done\n\nSee `src/a_b.ts` and C:\\Users\\u\\x_y.txt.\n\n- item one\n\n```bash\nls *.cpp\necho [x]\n```";
const renderReply = (content = reply, fields?: Partial<Message>) =>
  render(<MessageItem msg={message("m1", { content, ...fields })} agents={[]} />).container;
const text = (el: Element) =>
  document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() as Text;

function range(start: Node, from: number, end: Node, to: number) {
  const r = document.createRange();
  r.setStart(start, from);
  r.setEnd(end, to);
  return r;
}
function select(r: Range) {
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(r);
}
const contents = (el: Node) => range(el, 0, el, el.childNodes.length);
function copy(target: Element, write = vi.fn()) {
  const event = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { setData: write } });
  target.dispatchEvent(event);
  return { prevented: event.defaultPrevented, calls: write.mock.calls };
}
function expectCopy(target: Element, value: string) {
  expect(copy(target)).toEqual({ prevented: true, calls: [["text/plain", value]] });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
  Reflect.deleteProperty(document, "execCommand");
});

it("copies a full reply as exact rendered Markdown, without the code action", () => {
  const body = renderReply().querySelector(".message-content")!;
  body.querySelector(".copy-btn")!.append("Copy");
  select(contents(body));
  expectCopy(body, reply.replace("- item one", "*   item one"));
});

it.each([
  ["Write:\n\n````md\n```ts\nx\n```\n````", "Write:\n\n````md\n```ts\nx\n```\n````"],
  ["[`src/a_b.ts`](src/a_b.ts)", "src/a_b.ts"],
])("serializes the selection %j without corrupting fences or file paths", (source, expected) => {
  const body = renderReply(source).querySelector(".message-content")!;
  select(contents(body));
  expectCopy(body, expected);
});

it("copies inline substrings and complete code as plain text", () => {
  const c = renderReply();
  const inline = c.querySelector("p code")!;
  select(range(text(inline), 4, text(inline), text(inline).length));
  expectCopy(inline, "a_b.ts");
  const pre = c.querySelector("pre")!;
  const r = document.createRange();
  r.setStartBefore(pre);
  r.setEndAfter(pre);
  select(r);
  expectCopy(pre, "ls *.cpp\necho [x]");
});

it("copies an oversized message selection as shown, but its header action copies the original", async () => {
  const raw = JSON.stringify({
    head: "h".repeat(500),
    omitted: "x".repeat(30 * 1024),
    tail: "t".repeat(300),
  });
  const msg = message("m1", { content: `Report:\r\n\r\n\`\`\`json\r\n${raw}\r\n\`\`\`\r\n` });
  const [{ head, elisionLabel, tail }] = planSource(msg.content).raws;
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const { container, getByRole, findByRole } = render(
    <MessageItem msg={msg} agents={[]} onOpenRaw={vi.fn()} />,
  );
  const code = container.querySelector(".raw-excerpt code")!;
  expect(code.querySelector(".raw-excerpt-btn")?.textContent).toBe(elisionLabel);
  const last = code.lastChild as Text;
  select(range(text(code), 0, last, last.length));
  expectCopy(code, [head, elisionLabel, tail].join("\n"));
  fireEvent.click(getByRole("button", { name: "Copy message" }));
  await findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(msg.content);
});

it("copies one minified line across wrapped PlainText chunks without newlines", () => {
  const raw = JSON.stringify(Array.from({ length: 2500 }, (_, i) => ({ index: i })));
  const { container } = render(
    <pre onCopy={copySelectionAsMarkdown}>
      <code>
        <PlainText text={raw} wrap />
      </code>
    </pre>,
  );
  const chunks = container.querySelectorAll("pre code > span");
  expect(chunks.length).toBeGreaterThan(1);
  const last = text(chunks[chunks.length - 1]);
  select(range(text(chunks[0]), 0, last, last.length));
  expectCopy(chunks[0], raw);
});

it("does not absorb the next inline code span on a triple click", () => {
  const [first, next] = renderReply("`src/a_b.ts`\n\n`next.ts` follows").querySelectorAll("p code");
  select(range(text(first), 0, text(next), 0));
  expectCopy(first, "src/a_b.ts");
});

it("stops a triple-click copy at the last code line even across an intervening tool step", () => {
  const content = "```bash\nnpm test\n```\n\nafter";
  const c = renderReply(content, {
    events: [
      {
        kind: "tool_use",
        toolName: "Read",
        content: "**Read** `a.ts`",
        contentOffset: content.indexOf("after"),
      },
    ],
  });
  expect(c.querySelector(".step-header")).not.toBeNull();
  const code = c.querySelector("pre code")!;
  select(range(text(code), 0, text([...c.querySelectorAll(".message-content p")].at(-1)!), 0));
  expectCopy(code, "npm test");
});

it("leaves Firefox cell-only copy native but joins ranges split by a Copy button", () => {
  const cells = [...renderReply("| a | b |\n|---|---|\n| x_y | 2 |").querySelectorAll("td")];
  let ranges = cells.map((td) => {
    const r = document.createRange();
    r.selectNode(td);
    return r;
  });
  vi.stubGlobal("getSelection", () => ({
    isCollapsed: false,
    rangeCount: ranges.length,
    getRangeAt: (i: number) => ranges[i],
  }));
  expect(copy(cells[0])).toEqual({ prevented: false, calls: [] });

  const source = "intro\n\n```\nls\n```\n\noutro";
  const body = renderReply(source).querySelector(".message-content")!;
  const block = body.querySelector(".code-block")!;
  const after = document.createRange();
  after.setStart(block, 1);
  after.setEndAfter(body.lastChild!);
  ranges = [range(body, 0, block, 0), after];
  expectCopy(body, source);
});

it("leaves collapsed and oversized selections native, and does not cancel a rejected clipboard write", () => {
  // Build rich Markdown under both the per-block (24 KB) and chat aggregate (128 KB)
  // budgets whose rendered HTML still exceeds MAX_COPY_HTML (200 KB).
  const richParagraph = "**a** ".repeat(1200).trimEnd();
  const richBlocks = Array.from({ length: 10 }, () => richParagraph).join("\n\n");
  const body = renderReply(`short\n\n${richBlocks}`).querySelector(".message-content")!;
  const p = body.querySelectorAll("p");
  expect(p.length).toBeGreaterThan(1);
  select(range(text(p[0]), 0, text(p[0]), 0));
  expect(copy(p[0])).toEqual({ prevented: false, calls: [] });
  select(contents(body));
  expect(body.innerHTML.length).toBeGreaterThan(MAX_COPY_HTML);
  expect(copy(body)).toEqual({ prevented: false, calls: [] });
  select(contents(p[0]));
  const denied = vi.fn(() => {
    throw new Error("denied");
  });
  expect(copy(p[0], denied)).toEqual({ prevented: false, calls: [["text/plain", "short"]] });
});

it("copies complete formulas as TeX but a partial formula as its visible glyphs", async () => {
  await loadMath();
  const source = "area $x^2$ here\n\n$$\n\\int_0^1 x\\,dx\n$$";
  const body = renderReply(source).querySelector(".message-content")!;
  select(contents(body));
  expectCopy(body, source);
  const visible = body.querySelector(".katex-html")!;
  select(contents(visible));
  expectCopy(visible, "x2");
});

it("copies across reply actions without their label", () => {
  const { container } = render(
    ["first", "second"].map((content) => (
      <MessageItem
        key={content}
        msg={message(content, { content })}
        agents={[]}
        onQuote={vi.fn()}
      />
    )),
  );
  container.querySelectorAll(".btn-quote")[1].append("quote action");
  const [first, last] = [...container.querySelectorAll(".message-content p")].map(text);
  const across = range(first, 0, last, last.length);
  expect(across.toString()).toContain("quote action");
  select(across);
  const result = copy(first.parentElement!);
  expect(result.prevented).toBe(true);
  expect(result.calls).toEqual([["text/plain", expect.stringMatching(/^first[\s\S]*second$/)]]);
  expect(result.calls[0][1]).not.toContain("quote action");
});

it("does not open a dragged file selection, but a click on an existing selection opens it", () => {
  const open = vi.fn();
  const { getByRole } = render(
    <FileOpenContext.Provider value={open}>
      <MdBlock>{"See `src/a_b.ts`."}</MdBlock>
    </FileOpenContext.Provider>,
  );
  const ref = getByRole("button", { name: "src/a_b.ts" });
  fireEvent.mouseDown(ref, { clientX: 0 });
  select(range(text(ref.parentElement!), 2, text(ref), text(ref).length));
  fireEvent.click(ref, { clientX: 40 });
  expect(open).not.toHaveBeenCalled();
  fireEvent.mouseDown(ref, { clientX: 5 });
  fireEvent.click(ref, { clientX: 6 });
  expect(open).toHaveBeenCalledExactlyOnceWith("src/a_b.ts");
});

it.each<Partial<Message>>([
  { status: "streaming" },
  { kind: "user", status: "queued" },
  { kind: "user", status: "starting" },
  { kind: "user", status: "dispatching" },
  { content: " \n" },
  { kind: "system" },
])("has no message copy for %j", (fields) => {
  expect(renderReply(reply, fields).querySelector('[aria-label="Copy message"]')).toBeNull();
});

it("copies exact raw Markdown from a compact message, including CRLF and trailing spaces", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const content = "## Heading\r\n\r\n* item  \r\n";
  const { getByRole, findByRole } = render(
    <MessageItem msg={message("m1", { content })} agents={[]} compact />,
  );
  fireEvent.click(getByRole("button", { name: "Copy message" }));
  await findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(content);
});

it.each(["missing", "denied", "failed"])(
  "handles %s clipboard support and restores the draft",
  async (mode) => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: mode === "denied" ? { writeText } : undefined,
    });
    const copied: string[] = [];
    document.execCommand = vi.fn((command) => {
      const el = document.activeElement as HTMLTextAreaElement;
      expect(command).toBe("copy");
      copied.push(el.value.slice(el.selectionStart, el.selectionEnd));
      return mode !== "failed";
    });
    const { getByRole, unmount } = render(
      <>
        <textarea defaultValue="draft" />
        <MdBlock>{"```sh\nls foo_bar/\n```"}</MdBlock>
      </>,
    );
    const draft = getByRole("textbox");
    draft.focus();
    const timer = vi.spyOn(globalThis, "setTimeout");
    const button = getByRole("button", { name: "Copy" });
    fireEvent.click(button);
    await waitFor(() =>
      expect(button.getAttribute("aria-label")).toBe(mode === "failed" ? "Copy" : "Copied"),
    );
    expect(copied).toEqual(["ls foo_bar/"]);
    expect(document.activeElement).toBe(draft);
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    if (mode !== "failed") {
      const feedback =
        timer.mock.results[timer.mock.calls.findIndex(([, delay]) => delay === 1500)];
      const clear = vi.spyOn(globalThis, "clearTimeout");
      unmount();
      expect(clear).toHaveBeenCalledWith(feedback.value);
    }
  },
);

it("copies a tool summary path, but never offers a Copy button for a truncated path", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const ev = { kind: "tool_use", toolName: "Read", bodyLength: 260 };
  const view = render(
    <EventItem ev={{ ...ev, content: "**Read** `/a_b/b.ts`" }} onLoadDetails={vi.fn()} />,
  );
  fireEvent.click(view.getByRole("button", { name: "Copy" }));
  await view.findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith("/a_b/b.ts");
  view.rerender(
    <EventItem
      ev={{ ...ev, content: "**Read** `/" + "a".repeat(190) + "…" }}
      onLoadDetails={vi.fn()}
    />,
  );
  expect(view.container.querySelector(".event-summary-line code")).not.toBeNull();
  expect(view.container.querySelector(".event-summary-line .copy-btn")).toBeNull();
});
