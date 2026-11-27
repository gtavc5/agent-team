import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { MessageItem } from "../../src/chat/messages";
import type { Message } from "../../src/state/useServer";
import { agent, message } from "../helpers/fixtures";
import { themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import "../../src/fonts/sarasa-mono-sc/regular/result.css";
import "../../src/fonts/sarasa-mono-sc/bold/result.css";
import "../../src/styles.css";

const initialTheme = document.documentElement.getAttribute("data-theme");

afterEach(() => {
  cleanup();
  if (initialTheme === null) document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", initialTheme);
});

const get = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector)!;
const rect = (el: Element) => el.getBoundingClientRect();
const workerAgent = agent("worker", {
  name: "Laffey",
  avatar: "L",
  color: "#765009",
  model: "gpt-6.2-sol",
});
const reportBody =
  "All checks passed and the complete worker report remains readable when it wraps. ".repeat(12);
const themes = ["light", "dark"];

function report(id: string, status: "Finished" | "Progress"): Message {
  return message(id, {
    kind: "user",
    agentId: null,
    content: `${status}:\n\n${reportBody}`,
    status: "done",
    from: { workspaceId: "worker-source", name: "modules", role: "worker" },
  });
}

function statusLineHeight(el: HTMLElement) {
  const text = [...el.childNodes].find(
    (node) =>
      node.nodeType === Node.TEXT_NODE && /^(Finished|Progress):$/.test(node.textContent ?? ""),
  )!;
  const range = document.createRange();
  range.selectNodeContents(text);
  return range.getClientRects()[0].height;
}

it.each([320, 1200].flatMap((width) => themes.map((theme) => ({ width, theme }))))(
  "keeps worker report identity inline without line-box or row-height drift at $width px in $theme",
  async ({ width, theme }) => {
    await themedViewport(width, 820, theme);
    const view = render(
      <div className="messages">
        {(["Finished", "Progress"] as const).flatMap((status) => [
          <MessageItem
            key={`${status}-plain`}
            msg={report(`${status}-plain`, status)}
            agents={[]}
            onOpenWorkspace={() => {}}
          />,
          <MessageItem
            key={`${status}-enhanced`}
            msg={report(`${status}-enhanced`, status)}
            agents={[]}
            workerAgent={workerAgent}
            onOpenWorkspace={() => {}}
          />,
        ])}
      </div>,
    );
    await document.fonts.ready;
    for (const status of ["Finished", "Progress"] as const) {
      const plain = get(view.container, `#msg-${status}-plain`);
      const enhanced = get(view.container, `#msg-${status}-enhanced`);
      const plainPrefix = get(plain, ".message-content p");
      const enhancedPrefix = get(enhanced, ".worker-report-prefix");
      const enhancedLine = enhancedPrefix.parentElement!;
      const avatarSlot = get(enhancedPrefix, ".worker-report-avatar");
      const avatar = get(avatarSlot, ".agent-avatar");
      const name = get(enhancedPrefix, ".worker-report-agent");

      expect(getComputedStyle(enhancedPrefix).lineHeight).toBe(
        getComputedStyle(plainPrefix).lineHeight,
      );
      expect(statusLineHeight(enhancedPrefix)).toBe(statusLineHeight(plainPrefix));
      expect(rect(enhancedLine).height).toBe(rect(plainPrefix).height);
      expect(rect(get(enhanced, ".message-content")).height).toBe(
        rect(get(plain, ".message-content")).height,
      );
      expect(rect(enhanced).height).toBe(rect(plain).height);

      expect(rect(avatar).width).toBe(16);
      expect(rect(avatar).height).toBe(16);
      expect(getComputedStyle(avatarSlot).verticalAlign).toBe("middle");
      expect(rect(avatar).top).toBeGreaterThanOrEqual(rect(enhancedLine).top - 0.5);
      expect(rect(avatar).bottom).toBeLessThanOrEqual(rect(enhancedLine).bottom + 0.5);
      expect(name.textContent).toBe("Laffey");
      expect(enhancedPrefix.textContent).toContain(`${status}:`);
      expect(
        paintedContrast(getComputedStyle(name).color, [
          getComputedStyle(document.body).backgroundColor,
        ]),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        paintedContrast(getComputedStyle(avatar).color, [getComputedStyle(avatar).backgroundColor]),
      ).toBeGreaterThanOrEqual(4.5);

      expect(get(enhanced, ".message-gutter .avatar-from").textContent).toBe("◇");
      expect(get(enhanced, ".message-header .from-author").textContent).toBe("modules");
      expect(get(enhanced, ".message-content").scrollWidth).toBeLessThanOrEqual(
        get(enhanced, ".message-content").clientWidth + 1,
      );
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it.each([
  ["soft", "Finished:\nAll checks passed.", "P"],
  ["setext", "Progress:\n---", "H2"],
] as const)("preserves %s Markdown geometry", async (id, content, tagName) => {
  await page.viewport(1200, 720);
  const view = render(
    <div className="messages">
      {["plain", "enhanced"].map((variant) => (
        <MessageItem
          key={variant}
          msg={message(`${id}-${variant}`, {
            kind: "user",
            agentId: null,
            content,
            status: "done",
            from: { workspaceId: "worker-source", name: "modules", role: "worker" },
          })}
          agents={[]}
          workerAgent={variant === "enhanced" ? workerAgent : undefined}
        />
      ))}
    </div>,
  );
  await document.fonts.ready;
  const plain = get(view.container, `#msg-${id}-plain`);
  const enhanced = get(view.container, `#msg-${id}-enhanced`);
  expect(get(enhanced, ".worker-report-prefix").parentElement?.tagName).toBe(tagName);
  expect([...get(enhanced, ".message-content").children].map((el) => el.tagName)).toEqual(
    [...get(plain, ".message-content").children].map((el) => el.tagName),
  );
  expect(enhanced.querySelector("hr")).toBeNull();
  expect(rect(get(enhanced, ".message-content")).height).toBe(
    rect(get(plain, ".message-content")).height,
  );
  expect(rect(enhanced).height).toBe(rect(plain).height);
});

it.each(["#765009", "yellow"].flatMap((color) => themes.map((theme) => ({ color, theme }))))(
  "keeps inline glyph contrast for $color in $theme",
  async ({ color, theme }) => {
    await themedViewport(1200, 720, theme);
    const view = render(
      <div className="messages">
        <MessageItem
          msg={report("contrast", "Finished")}
          agents={[]}
          workerAgent={{ ...workerAgent, color }}
        />
      </div>,
    );
    const avatar = get(view.container, ".worker-report-avatar .agent-avatar");
    expect(
      paintedContrast(getComputedStyle(avatar).color, [getComputedStyle(avatar).backgroundColor]),
    ).toBeGreaterThanOrEqual(4.5);
  },
);

it.each(themes)("wraps a long worker identity on a narrow phone in %s", async (theme) => {
  await themedViewport(320, 820, theme);
  const longNameAgent = {
    ...workerAgent,
    name: "Shorekeeper with a very long worker identity ".repeat(4).trim(),
  };
  const view = render(
    <div className="messages">
      <MessageItem msg={report("long-name", "Finished")} agents={[]} workerAgent={longNameAgent} />
    </div>,
  );
  await document.fonts.ready;
  const content = get(view.container, ".message-content");
  const prefix = get(content, ".worker-report-prefix");
  const range = document.createRange();
  range.selectNodeContents(prefix);
  const boxes = [...range.getClientRects()];
  expect(new Set(boxes.map((box) => box.top)).size).toBeGreaterThan(1);
  expect(getComputedStyle(prefix).lineHeight).toBe(getComputedStyle(content).lineHeight);
  for (const box of boxes) {
    expect(box.right).toBeLessThanOrEqual(rect(content).right + 0.5);
  }
  expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
});
