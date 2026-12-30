import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { EventItem, MessageItem } from "../src/chat/messages";
import { loadMath } from "../src/chat/markdown";
import { planSource } from "../src/ui/planSource";
import { message } from "./helpers/fixtures";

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
function copy(target: Element) {
  const write = vi.fn();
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
  window.getSelection()?.removeAllRanges();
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

it("copies complete formulas as TeX but a partial formula as its visible glyphs", async () => {
  await loadMath();
  const source = "area $x^2$ here\n\n$$\n\\int_0^1 x\\,dx\n$$";
  const { container } = render(
    <MessageItem msg={message("m1", { content: source })} agents={[]} />,
  );
  const body = container.querySelector(".message-content")!;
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
