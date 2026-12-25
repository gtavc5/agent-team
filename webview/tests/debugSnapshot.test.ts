import { afterEach, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { createElement, Fragment } from "react";
import activeTurn from "./fixtures/debug-active-turn.html?raw";
import queuedTurn from "./fixtures/debug-queued-turn.html?raw";
import { MessageItem } from "../src/chat/messages";
import { collectSnapshot, trimmedHtml } from "../src/dev/debugSnapshot";
import { CodeView } from "../src/documents/CodeView";
import { PlainText } from "../src/ui/PlainText";
import { agent, message } from "./helpers/fixtures";

afterEach(() => {
  document.body.replaceChildren();
});

it("retains the active turn past trailing messages and bounds the captured history and tools", () => {
  const tools = Array.from(
    { length: 16 },
    (_, i) =>
      `<div class="event event-tool_use"><div class="event-row">
      <span class="event-chip chip-tool">Tool${i + 1}</span>
    </div></div>`,
  ).join("");
  document.body.innerHTML = queuedTurn.replace("TOOL_CHIPS", tools);
  const snapshot = collectSnapshot();
  expect(snapshot.activeTurn).toMatchObject({ id: "live", trailingSiblings: 4 });
  const step = snapshot.activeTurn?.stepGroup;
  expect(step).toMatchObject({ open: true, toolChipsTotal: 16, toolChipsTruncated: true });
  expect(step?.toolChips.map((chip) => chip.label)).toEqual(
    Array.from({ length: 12 }, (_, i) => `Tool${i + 5}`),
  );
  expect(snapshot.html).toContain('id="live"');
  expect(snapshot.html).toContain("Latest queue entry");
  expect(snapshot.html).not.toMatch(/OLD_TRANSCRIPT|OLDER_QUEUE_ENTRY/);
  expect(document.querySelector("#old")).not.toBeNull();
});

it("removes tool, panel action and subagent payloads from the serialized snapshot, not the DOM", () => {
  document.body.innerHTML = activeTurn;
  const snapshot = collectSnapshot();
  expect(snapshot.activeTurn?.stepGroup?.toolChips).toMatchObject([{ label: "Read" }]);
  expect(snapshot.html).toContain('class="action-target">worker');
  expect(snapshot.html).toContain('class="event-chip chip-tool">Read');
  expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_");
  expect(document.querySelector(".event-result")?.textContent).toBe("PRIVATE_TOOL_OUTPUT");
});

it("trimmedHtml clamps transcript and code text only in the cloned DOM", () => {
  const text = "Long text. ".repeat(1000);
  const raw = "Raw payload, ".repeat(40_000);
  const css = `/* ${text} */`;
  const { container } = render(
    createElement(
      Fragment,
      null,
      createElement("div", { className: "message-content" }, createElement("p", null, text)),
      createElement("style", null, css),
      createElement(
        "pre",
        { className: "raw-text-pre" },
        createElement("code", null, createElement(PlainText, { text: raw, wrap: true })),
      ),
      createElement(CodeView, { content: text, lang: null, target: { path: "log.txt" } }),
    ),
  );
  expect(container.querySelectorAll(".raw-text-pre span").length).toBeGreaterThan(100);
  const liveHtml = container.innerHTML;
  const html = trimmedHtml();
  const clone = new DOMParser().parseFromString(html, "text/html");
  for (const selector of [".message-content p", ".code-text code"]) {
    expect(clone.querySelector(selector)?.textContent).toBe(`${text.slice(0, 511)}…`);
  }
  const pre = clone.querySelector(".raw-text-pre")!;
  expect(pre.getAttribute("data-trimmed")).toBe("text");
  expect([...pre.querySelectorAll("span")].map((span) => span.textContent?.length)).toEqual([
    512, 512,
  ]);
  expect(clone.querySelector("body style")?.textContent).toBe(css);
  expect(html.length).toBeLessThan(css.length + 5000);
  expect(container.innerHTML).toBe(liveHtml);
});

it("keeps preview grants and embedded source out of diagnostic snapshots", () => {
  document.body.innerHTML = `<iframe src="html-preview/private-grant/report.html"></iframe>
    <a href="html-preview/private-grant/report.html">Open preview</a>
    <div data-code-source="private-code"><iframe srcdoc="private-snippet"></iframe></div>`;
  const snapshot = collectSnapshot();
  expect(snapshot.html).toContain("Open preview");
  expect(JSON.stringify(snapshot)).not.toContain("private-");
  expect(document.querySelector("iframe")?.src).toContain("private-grant");
});

it("detects a live streaming agent turn whose streaming dot sits in message-status", () => {
  render(
    createElement(
      "div",
      { className: "messages" },
      createElement(MessageItem, {
        msg: message("live-reply", { status: "streaming", agentId: "a1", content: "Streaming…" }),
        agents: [agent("a1", { name: "Alice" })],
      }),
    ),
  );
  const snapshot = collectSnapshot();
  expect(snapshot.activeTurn?.id).toBe("msg-live-reply");
});
