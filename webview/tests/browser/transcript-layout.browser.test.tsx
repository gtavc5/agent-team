import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, cdp, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import {
  BannerItem,
  EventItem,
  MessageItem,
  StepGroup,
  SubAgentItem,
} from "../../src/chat/messages";
import { CreateWorkspaceDialog } from "../../src/workspace/dialogs";
import { FileOpenContext } from "../../src/chat/fileRef";
import { BoardPage } from "../../src/project/BoardPage";
import { GitBar } from "../../src/workspace/GitBar";
import "../../src/fonts/sarasa-mono-sc/regular/result.css";
import "../../src/fonts/sarasa-mono-sc/bold/result.css";
import "../../src/fonts/sarasa-mono-sc/italic/result.css";
import "../../src/fonts/sarasa-mono-sc/bold-italic/result.css";
import type { Message, StreamEvent } from "../../src/state/useServer";
import { boardProps } from "../helpers/board";
import { paintedContrast } from "../helpers/contrast";
import {
  agent as makeAgent,
  message as makeMessage,
  objective as makeObjective,
  project as makeProject,
} from "../helpers/fixtures";
import {
  expectEllipsis,
  expectNoHorizontalOverflow,
  get,
  lines,
  rect,
  reducedMotion,
  style,
  textRange,
  themedWidths,
  traceCard,
  Transcript,
  renderTranscript,
  resolveColor,
  subagentEvent,
} from "../helpers/transcriptBrowserKit";
import "../../src/styles.css";

afterEach(cleanup);
const long = "A very long title that has to share a row with the other controls ".repeat(10).trim();
const path = `/repo/${"very-long-directory/".repeat(20)}module.ts`;
const no = () => {};
const agent = makeAgent("a", { name: "Alice" });
const message = makeMessage("m", { content: "The tests passed." });

type MessageRowProps = Partial<Omit<ComponentProps<typeof MessageItem>, "msg">>;

function messageRow(fields?: Partial<Message>, props?: MessageRowProps) {
  return (
    <MessageItem key={fields?.id} msg={{ ...message, ...fields }} agents={[agent]} {...props} />
  );
}

function userMessage(fields: Partial<Message>): Message {
  return { ...message, kind: "user", agentId: null, ...fields };
}

function toolUse(content: string, fields?: Partial<StreamEvent>): StreamEvent {
  return { kind: "tool_use", content, ...fields };
}

const toolRow = (content: string, fields?: Partial<StreamEvent>) => (
  <EventItem ev={toolUse(content, fields)} />
);

function expectStepFooterHeight(footer: HTMLElement, width: number) {
  const { height } = rect(footer);
  expect(height).toBeGreaterThanOrEqual(width === 390 ? 44 : 26);
  if (width === 1200) expect(height).toBeLessThan(44);
}

function expectCenteredControl(control: HTMLElement, content: Element) {
  const button = rect(control);
  const body = rect(content);
  const midpoint = ({ left, width }: DOMRect) => left + width / 2;
  expect(Math.abs(midpoint(button) - midpoint(body))).toBeLessThanOrEqual(1);
  expect(button.left).toBeGreaterThanOrEqual(body.left - 1);
  expect(button.right).toBeLessThanOrEqual(body.right + 1);
}

function stepTrace(...events: NonNullable<Message["events"]>) {
  return <StepGroup group={{ step: 0, events }} />;
}

function thinkingSteps(count: number, content: string) {
  return stepTrace(...Array.from({ length: count }, () => ({ kind: "thinking", content })));
}

it.each([320, 1200])("fits subagent fields without trace details at %ipx", async (width) => {
  await page.viewport(width, 720);
  const model = "provider/" + "long-model-identifier-".repeat(12);
  const { container } = renderTranscript(
    traceCard({
      taskId: "obs",
      description: "Reviewer",
      model,
      effort: "high",
      status: "completed",
      durationMs: 3000,
      lastTool: "Read",
      eventCount: 100,
    }),
  );
  const header = get(container, ".subagent-header");
  const compactModel = "long model identifier ".repeat(12);
  expect(header.textContent).toBe(`▸✓Reviewer${compactModel}high3s`);
  for (const selector of [
    ".subagent-desc",
    ".subagent-model",
    ".subagent-effort",
    ".subagent-time",
    ".subagent-status-icon",
  ]) {
    const field = get(header, selector);
    expect(rect(field).width).toBeGreaterThan(0);
    expect(rect(field).right).toBeLessThanOrEqual(rect(header).right + 0.5);
  }
  expectNoHorizontalOverflow(header, 1);
  const modelField = get(header, ".subagent-model");
  expect(modelField.scrollWidth).toBeGreaterThan(modelField.clientWidth);
  expect(modelField.title).toBe(model);
});

it("keeps the native toggle leading and Cancel trailing in a running subagent header", async () => {
  await page.viewport(1200, 720);
  const { container } = render(
    traceCard({ taskId: "running", description: "Reviewer", status: "running" }, no),
  );
  const header = get(container, ".subagent-header");
  const cancel = get(header, ".btn-cancel-subagent");
  const toggle = get(header, ".trace-header-toggle");
  expect(rect(toggle).left).toBeCloseTo(rect(header).left);
  expect(rect(toggle).right).toBeLessThan(rect(get(header, ".subagent-status-icon")).left);
  expect(rect(cancel).right).toBeCloseTo(rect(header).right);
});

it.each([
  { interaction: "click", width: 390, height: 844 },
  { interaction: "click", width: 1200, height: 720 },
  { interaction: "keyboard with normal scroll anchoring", width: 320, height: 720 },
])("restores the off-screen step header on $interaction at $width px", async (scenario) => {
  const { interaction, width, height } = scenario;
  await page.viewport(width, height);
  const keyboard = interaction !== "click";
  const { container } = render(
    <Transcript style={keyboard ? { height: 340 } : { height: 360, overflowAnchor: "none" }}>
      <div style={{ flex: "none", height: keyboard ? 500 : 210 }} />
      {keyboard
        ? thinkingSteps(24, "A long trace paragraph.")
        : thinkingSteps(50, "Thinking about the next step.")}
      {!keyboard && <div style={{ flex: "none", height: 2000 }} />}
    </Transcript>,
  );
  const scroller = get(container, ".messages");
  const header = get(container, ".step-header");
  const toggle = get(header, "button");
  for (let i = 0; i < (keyboard ? 2 : 1); i++) {
    if (keyboard) await page.getByRole("button", { name: "Expand steps" }).click();
    else fireEvent.click(toggle);
    const footer = keyboard
      ? get(container, ".trace-collapse")
      : within(get(container, ".trace-collapse-footer")).getByRole("button", {
          name: "Collapse steps",
        });
    if (keyboard) {
      footer.focus();
    } else {
      expectStepFooterHeight(footer, width);
      expect(rect(footer).width).toBeCloseTo(rect(footer.parentElement!).width, 1);
      expectNoHorizontalOverflow(scroller, 1);
      scroller.scrollTop += rect(footer).bottom - rect(scroller).bottom + 16;
      expect(rect(footer).top).toBeGreaterThan(rect(scroller).top);
      expect(rect(footer).bottom).toBeLessThan(rect(scroller).bottom);
    }
    expect(rect(header).bottom).toBeLessThan(rect(scroller).top);
    if (keyboard) {
      await userEvent.keyboard("{Enter}");
      expect(document.activeElement).toBe(toggle);
      expect(rect(header).bottom).toBeLessThanOrEqual(rect(scroller).bottom + 1);
    } else {
      fireEvent.click(footer);
      expect(footer.isConnected).toBe(false);
      expect(rect(header).bottom).toBeLessThan(rect(scroller).bottom);
    }
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(rect(header).top).toBeGreaterThanOrEqual(rect(scroller).top - 1);
  }
});

it.each([
  [390, 844],
  [1200, 800],
])(
  "keeps empty thinking static and the expanded footer proportional at %ipx",
  async (width, height) => {
    await page.viewport(width, height);
    const liveThinkingSince = Date.now();
    const streaming = { content: "", events: [], status: "streaming" as const, liveThinkingSince };
    const view = (liveThinking: string) => (
      <Transcript>{messageRow({ ...streaming, liveThinking })}</Transcript>
    );
    const { container, rerender } = render(view(""));
    await document.fonts.ready;
    const box = get(container, ".step-group");
    const header = get(container, ".step-header");
    const status = get(header, ".chip-live");
    const headerHeight = rect(header).height;
    const statusLeft = rect(status).left;
    for (const selector of [".trace-header-toggle", ".events-list", ".trace-collapse"]) {
      expect(container.querySelector(selector), selector).toBeNull();
    }

    rerender(view("Reasoning through the trace layout."));
    expect(get(container, ".step-group")).toBe(box);
    expect(get(container, ".step-header")).toBe(header);
    expect(rect(header).height).toBe(headerHeight);
    expect(rect(get(header, ".chip-live")).left).toBeCloseTo(statusLeft, 1);
    fireEvent.click(get(header, ".trace-header-toggle"));

    const footer = get(container, ".trace-collapse");
    const footerBar = get(container, ".trace-collapse-footer");
    const events = get(container, ".events-list");
    expectStepFooterHeight(footer, width);
    expect(Number.parseFloat(style(footer).fontSize)).toBe(width === 390 ? 12 : 11);
    expect(style(footer).color).toBe(resolveColor(container, "var(--text-secondary)"));
    if (width === 1200) {
      await page.elementLocator(footer).hover();
      expect(style(footer).color).toBe(resolveColor(container, "var(--text-primary)"));
    }
    expect(rect(footerBar).width).toBeCloseTo(rect(events).width, 1);
    expect(rect(footer).width).toBeCloseTo(rect(footerBar).width, 1);
    expect(rect(footer).left).toBeGreaterThanOrEqual(rect(footerBar).left - 0.5);
    expect(rect(footer).right).toBeLessThanOrEqual(rect(footerBar).right + 0.5);
    expectNoHorizontalOverflow(container, 1);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it.each([390, 1200])("refocuses the result toggle on repeated collapse at %ipx", async (width) => {
  await page.viewport(width, 720);
  const { container, getByRole } = render(
    <Transcript style={{ height: 340, overflowAnchor: "none" }}>
      <div style={{ flex: "none", height: 500 }} />
      <EventItem
        ev={{
          kind: "tool_result",
          content: "Trace paragraph.\n\n".repeat(90),
          isMarkdown: true,
        }}
      />
      <div style={{ flex: "none", height: 600 }} />
    </Transcript>,
  );
  const scroller = get(container, ".messages");
  const toggle = get(container, ".btn-diff");
  for (let i = 0; i < 2; i++) {
    fireEvent.click(toggle);
    const footer = getByRole("button", { name: "Hide result" });
    footer.focus();
    expect(rect(toggle).bottom).toBeLessThan(rect(scroller).top);
    fireEvent.click(footer);
    expect(document.activeElement).toBe(toggle);
    expect(footer.isConnected).toBe(false);
    expect(rect(toggle).top).toBeGreaterThanOrEqual(rect(scroller).top - 1);
    expect(rect(toggle).bottom).toBeLessThanOrEqual(rect(scroller).bottom);
  }
});

it.each([
  { theme: "light", width: 1200 },
  { theme: "dark", width: 390 },
])("separates tool and container collapse scopes ($theme, $width px)", async ({ theme, width }) => {
  await page.viewport(width, 720);
  const touch = width === 390;
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: touch });
  document.documentElement.dataset.theme = theme;
  try {
    const tool = toolUse("**Bash** `pwd`", {
      toolName: "Bash",
      toolResult: "The current directory is `/repo`.",
      toolResultIsMarkdown: true,
    });
    const review = subagentEvent("subagent_done", {
      taskId: "review",
      description: "Review",
      status: "completed",
    });
    const { container, getByRole } = render(
      <Transcript style={{ height: 400 }}>
        <div style={{ flex: "none", height: 40 }} />
        {stepTrace(tool)}
        <SubAgentItem ev={review} />
        <div style={{ flex: "none", height: 600 }} />
      </Transcript>,
    );
    await document.fonts.ready;
    const button = (name: string | RegExp) => getByRole("button", { name });
    const outerScopes = [
      { open: "Expand steps", close: "Collapse steps", selector: ".events-list" },
      {
        open: "Expand subagent: Review",
        close: "Collapse subagent",
        selector: ".subagent-details",
      },
    ].map(({ open, close, selector }) => {
      const toggle = button(open);
      fireEvent.click(toggle);
      const body = get(container, selector);
      const bar = get(body, ":scope > .trace-collapse-footer");
      const footer = within(bar).getByRole("button", { name: close });
      return { bar, body, toggle, footer };
    });
    const resultToggle = button(/^Result ·/);
    fireEvent.click(resultToggle);
    const inner = button("Hide result");
    const result = get(container, ".event-result");

    expect(inner.previousElementSibling).toBe(result);
    expect(result.parentElement!.querySelector(".trace-collapse-footer")).toBeNull();
    expect(style(inner).borderTopWidth).toBe("0px");
    expectCenteredControl(inner, result);
    expect(rect(inner).width).toBeLessThan(rect(result).width / 2);
    expect(rect(inner).height).toBeGreaterThanOrEqual(touch ? 36 : 24);
    for (const { bar, footer, body } of outerScopes) {
      expect(style(bar).borderTopWidth).toBe("1px");
      expect(rect(bar).width).toBe(rect(body).width);
      expect(rect(footer).width).toBe(rect(bar).width);
      expect(rect(footer).height).toBeGreaterThanOrEqual(touch ? 44 : 28);
    }

    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const paint = canvas.getContext("2d", { willReadFrequently: true })!;
    const controls = [{ footer: inner, toggle: resultToggle }, ...outerScopes];
    for (const { footer } of controls) {
      const backdrop: string[] = [];
      for (let node: HTMLElement | null = footer; node; node = node.parentElement) {
        backdrop.unshift(style(node).backgroundColor);
      }
      expect(
        paintedContrast(style(footer).color, backdrop, { opaque: true }),
      ).toBeGreaterThanOrEqual(4.5);
    }

    const scroller = get(container, ".messages");
    scroller.scrollTop = 32;
    // Tab from the tool's Copy button, then collapse each scope from the bottom.
    for (const { footer: control, toggle } of controls) {
      if (control === inner) {
        button("Copy").focus({ preventScroll: true });
        await userEvent.keyboard("{Tab}");
      } else {
        control.focus({ preventScroll: true });
      }
      expect(document.activeElement).toBe(control);
      expect(control.matches(":focus-visible")).toBe(true);
      const focus = style(control);
      expect(focus.outlineWidth).toBe("2px");
      paint.fillStyle = focus.getPropertyValue("--focus-ring").trim();
      const ring = paint.fillStyle;
      paint.fillStyle = focus.outlineColor;
      expect(paint.fillStyle).toBe(ring);
      const anchor = rect(toggle).top;
      const scrollTop = scroller.scrollTop;
      await userEvent.keyboard("{Enter}");
      expect(control.isConnected).toBe(false);
      expect(document.activeElement).toBe(toggle);
      expect(rect(toggle).top).toBe(anchor);
      expect(scroller.scrollTop).toBe(scrollTop);
    }
  } finally {
    delete document.documentElement.dataset.theme;
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});

it("returns focus to Details rather than Result when both tool folds are open", async () => {
  await page.viewport(1200, 720);
  const event = toolRow("**SomeLongToolName** reading", { toolResult: "completed" });
  const { getByRole } = render(event);
  const details = getByRole("button", { name: "Details" });
  const result = getByRole("button", { name: /^Result/ });
  fireEvent.click(result);
  for (let i = 0; i < 2; i++) {
    fireEvent.click(details);
    const footer = getByRole("button", { name: "Hide details" });
    const content = footer.previousElementSibling!;
    expect(content.classList.contains("event-content")).toBe(true);
    expectCenteredControl(footer, content);
    footer.focus();
    fireEvent.click(footer);
    expect(document.activeElement).toBe(details);
    expect(result.getAttribute("aria-expanded")).toBe("true");
  }
});

it("opens a ViewImage path by mouse and keyboard with visible file-link affordance", async () => {
  await page.viewport(800, 600);
  const open = vi.fn();
  const imagePath = "C:\\captures\\one.png";
  const imageTool = { toolName: "ViewImage", toolUseId: "image-1", toolResult: "done" };
  const { container } = render(
    <FileOpenContext.Provider value={open}>
      <Transcript>{toolRow(`**ViewImage** \`${imagePath}\``, imageTool)}</Transcript>
    </FileOpenContext.Provider>,
  );
  const ref = get(container, ".event-summary-line code");
  expect(ref.getAttribute("role")).toBe("button");
  expect(style(ref).cursor).toBe("pointer");
  expect(container.querySelector(".btn-diff")).toBeNull();
  await page.elementLocator(ref).click();
  expect(open).toHaveBeenCalledExactlyOnceWith(imagePath, { literalPath: true });
  ref.focus();
  expect(document.activeElement).toBe(ref);
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard(" ");
  expect(open).toHaveBeenCalledTimes(3);
  expect(open).toHaveBeenLastCalledWith(imagePath, { literalPath: true });
});

it("keeps the quote control out of the text and truncates a long sender on one line", async () => {
  await page.viewport(320, 820);
  const from = { workspaceId: "w", role: "worker" as const, name: long };
  const { container } = render(
    <Transcript>
      {messageRow(undefined, { onQuote: no })}
      {messageRow(userMessage({ id: "m2", from }))}
    </Transcript>,
  );
  const header = get(container, ".message-header");
  const actions = get(header, ".message-actions");
  expect(rect(actions).bottom).toBeLessThanOrEqual(rect(get(container, ".message-content")).top);
  expect(rect(actions).right).toBeCloseTo(rect(header).right, 0);
  expect(get(actions, ".btn-quote").nextElementSibling).toBe(get(actions, ".btn-copy-message"));
  const phoneBodySize = style(document.documentElement).getPropertyValue("--fs-text").trim();
  expect(style(get(container, ".message-content")).fontSize).toBe(phoneBodySize);
  const sender = get(container, ".from-author");
  expectEllipsis(sender);
  expect(lines(sender)).toBe(1);
  expect(style(sender).textAlign).toBe("left");
});

it("keeps a cross-year timestamp and quote button inside a narrow desktop header", async () => {
  await page.viewport(900, 600);
  const prevYear = new Date(new Date().getFullYear() - 1, 11, 31, 23, 55, 0).getTime();
  const fields = {
    model: "provider/long-model-identifier-for-narrow-header[1m]",
    timestamp: prevYear,
  };
  const { container } = renderTranscript(messageRow(fields, { onQuote: no }), { width: 300 });
  await document.fonts.ready;
  const header = get(container, ".message-header");
  const model = get(header, ".message-model");
  const time = get(header, ".message-time");
  const actions = get(header, ".message-actions");
  expect(lines(time)).toBe(1);
  expect(rect(time).right).toBeLessThanOrEqual(rect(actions).left);
  expect(rect(actions).right).toBeLessThanOrEqual(rect(header).right + 0.5);
  expectEllipsis(model);
  expect(model.title).toBe(model.textContent);
});

it("keeps attached images unstretched and gives queue cancellation a larger target than its glyph", async () => {
  await page.viewport(390, 760);
  const image = (width: number, height: number) => ({
    name: `${width}x${height}`,
    url: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`)}`,
  });
  const { container } = renderTranscript(
    messageRow(
      userMessage({
        status: "queued",
        images: [image(80, 60), image(48, 96)],
      }),
      { onCancelQueued: no },
    ),
  );
  const images = [...container.querySelectorAll(".msg-images img")];
  await Promise.all(images.map((img) => (img as HTMLImageElement).decode()));
  const [wide, tall] = images.map(rect);
  expect(wide.top).toBe(tall.top);
  expect([wide.width, wide.height, tall.width, tall.height]).toEqual([80, 60, 48, 96]);
  const cancel = get(container, ".queued-cancel");
  const glyph = textRange(cancel);
  expect(rect(cancel).width - glyph.getBoundingClientRect().width).toBeGreaterThanOrEqual(10);
});

it("replaces the delayed starting row with a real reply or removes it on failure", () => {
  const cancelled: string[] = [];
  const cancelQueued = (id: string) => cancelled.push(id);
  const input = userMessage({
    id: "input",
    content: "Please start",
    queuedFor: agent.id,
  });
  const view = (
    status: Message["status"],
    pendingDelivery?: "starting",
    replies: Message[] = [],
  ) => (
    <Transcript>
      {messageRow({ ...input, status, pendingDelivery }, { onCancelQueued: cancelQueued })}
      {replies.map((reply) => messageRow(reply))}
    </Transcript>
  );
  const { container, queryByRole, rerender } = render(view("starting"));
  function expectNoStartingRow(queuedControl: string) {
    expect(queryByRole("status")).toBeNull();
    expect(container.querySelector(queuedControl)).toBeNull();
    expect(container.querySelectorAll(".message-agent")).toHaveLength(0);
  }
  expectNoStartingRow(".queued-badge");
  rerender(view("dispatching"));
  expectNoStartingRow(".queued-cancel");

  rerender(view("starting", "starting"));
  expect(queryByRole("status")?.textContent).toBe("Starting…");
  const row = get(container, ".message-starting");
  expect(get(container, "#msg-input").nextElementSibling).toBe(row);
  expect(get(row, ".message-author").textContent).toBe(agent.name);
  expect(get(row, ".agent-avatar").textContent).toBe(agent.avatar);
  expect(get(container, "#msg-input .message-header").textContent).not.toContain("Starting");

  rerender(view("done", undefined, [{ ...message, status: "streaming" }]));
  expect(container.querySelectorAll(".message-agent")).toHaveLength(1);
  expect(container.querySelector(".message-starting")).toBeNull();
  expect(get(container, "#msg-input").nextElementSibling?.id).toBe("msg-m");

  const finishedReplies = [message];
  rerender(view("queued", undefined, finishedReplies));
  fireEvent.click(get(container, ".queued-cancel"));
  expect(cancelled).toEqual([input.id]);
  rerender(view("starting", "starting", finishedReplies));
  expect(container.querySelector(".queued-cancel")).toBeNull();
  expect(queryByRole("status")?.textContent).toBe("Starting…");
  rerender(view("error", undefined, finishedReplies));
  expect(container.querySelector(".message-starting")).toBeNull();
  expect(container.querySelectorAll(".message-agent")).toHaveLength(1);
});

it.each([320, 1200])("shows Sending… inline with zero layout shift at %ipx", async (width) => {
  await page.viewport(width, 720);
  const target = { ...agent, name: long };
  const input = userMessage({ id: "input", queuedFor: target.id });
  const user = { name: width === 320 ? long.replaceAll(" ", "") : long, avatar: "A" };
  const view = (status: Message["status"], pendingDelivery?: "sending") => (
    <Transcript>
      {messageRow({ ...input, status, pendingDelivery }, { agents: [target], user })}
      {messageRow(undefined, { onQuote: no })}
    </Transcript>
  );
  const { container, queryByRole, rerender } = render(view("done"));
  await document.fonts.ready;
  const header = get(container, "#msg-input .message-header");
  const author = get(header, ".message-author");
  const time = get(header, ".message-time");
  if (width === 320) {
    // Without reserved status space, only 4px remain after the timestamp.
    const gap = parseFloat(style(header).columnGap);
    author.style.width = `${rect(header).width - rect(time).width - gap - 4}px`;
  }
  const content = get(container, "#msg-input .message-content");
  // Quote is only available on agent replies, not user messages.
  const quote = get(container, "#msg-m .btn-quote");
  const layout = () => ({
    contentY: rect(content).y,
    headerHeight: rect(header).height,
    authorX: rect(author).x,
    authorWidth: rect(author).width,
    timeX: rect(time).x,
    quoteX: rect(quote).x,
    quoteY: rect(quote).y,
  });
  const before = layout();
  rerender(view("dispatching"));
  expect(queryByRole("status")).toBeNull();
  expect(layout()).toEqual(before);

  rerender(view("dispatching", "sending"));
  const inline = get(container, '[role="status"]');
  expect(inline.textContent?.trim()).toBe("Sending…");
  expect(inline.closest(".message-header")).toBe(header);
  expect(time.nextElementSibling?.contains(inline)).toBe(true);
  expect(layout()).toEqual(before);
  expectNoHorizontalOverflow(inline, 0);
  expect(rect(inline).width).toBeGreaterThanOrEqual(75);
  expect(lines(author)).toBe(1);
  expect(author.scrollWidth).toBeGreaterThan(author.clientWidth);
  expect(author.title).toBe(author.textContent);
  expect(rect(inline).right).toBeLessThanOrEqual(rect(header).right);

  await reducedMotion("reduce");
  try {
    expect(style(get(inline, ".streaming-dot")).animationName).toBe("none");
  } finally {
    await reducedMotion();
  }
  rerender(view("done"));
  expect(queryByRole("status")).toBeNull();
  expect(layout()).toEqual(before);
});

it.each(themedWidths([320, 390, 1200]))(
  "keeps the cold reply slot still ($theme, $width px)",
  async ({ width, theme }) => {
    await page.viewport(width, 720);
    const target = {
      ...agent,
      name: long,
      model: "provider/" + "long-model-identifier-".repeat(6),
      effort: null,
      effectiveEffort: "medium",
      fast: true,
    };
    const input = userMessage({
      id: "input",
      content: "Start the agent",
      queuedFor: target.id,
      timestamp: Date.now(),
      status: "starting",
    });
    const reply: Message = {
      ...message,
      content: "",
      events: [],
      timestamp: input.timestamp + 1_000,
      replyTo: input.id,
      status: "streaming",
      model: target.model,
      effort: target.effectiveEffort,
      fast: target.fast,
    };
    const agents = [target];
    const view = (input: Message, hasReply = false) => (
      <Transcript>
        {messageRow(input, { agents, hasReply })}
        {hasReply && messageRow(reply, { agents })}
        <div data-tail />
      </Transcript>
    );
    const root = document.documentElement;
    const themeBefore = root.getAttribute("data-theme");
    await reducedMotion("reduce");
    try {
      root.setAttribute("data-theme", theme);
      const { container, queryByRole, rerender } = render(view(input));
      await document.fonts.ready;
      expect(queryByRole("status")).toBeNull();
      expect(container.querySelector(".message-agent")).toBeNull();
      // The Workspace publishes the reveal after the 350ms startup delay.
      const opened = { ...input, pendingDelivery: "starting" } as const;
      rerender(view(opened));
      const row = get(container, ".message-starting");
      expect(queryByRole("status")?.textContent).toBe("Starting…");
      expect(get(container, "#msg-input").nextElementSibling).toBe(row);
      const cold = { ...opened, status: "dispatching" } as const;
      // Compare element boxes, plus the visible author/model/chip text line positions and colors.
      const selectors = [
        ".message-gutter .agent-avatar",
        ".message-header",
        ".message-author",
        ".message-model",
        ".message-time",
        ".streaming-dot",
        ".message-status",
        ".status-chip:not(.fast-chip)",
        ".fast-chip",
      ];
      const measure = (row: HTMLElement) => ({
        boxes: [row, ...selectors.map((selector) => get(row, selector))].map((el) => {
          const { x, y, width, height } = rect(el);
          return { x, y, width, height };
        }),
        text: [
          ".message-author",
          ".message-model",
          ".status-chip:not(.fast-chip)",
          ".fast-chip",
        ].map((selector) => {
          const el = get(row, selector);
          const { x, y, height } = rect(textRange(el));
          return { x, y, height, color: style(el).color, text: el.textContent };
        }),
        tailY: rect(get(container, "[data-tail]")).y,
      });
      const before = measure(row);
      expect(style(get(row, ".streaming-dot")).animationName).toBe("none");
      for (const selector of [".message-author", ".message-model", ".message-time"]) {
        const mark = get(row, selector);
        expect(lines(mark)).toBe(1);
        expect(rect(mark).width).toBeGreaterThan(0);
        expect(rect(mark).right).toBeLessThanOrEqual(rect(get(row, ".message-header")).right);
      }
      rerender(view(cold));
      expect(get(container, ".message-starting")).toBe(row);
      expect(queryByRole("status")?.textContent).toBe("Starting…");
      expect(measure(row)).toEqual(before);

      // An individually delivered new_message takes over before the input's message_done.
      rerender(view(cold, true));
      const actual = get(container, "#msg-m");
      expect(container.querySelectorAll(".message-agent")).toHaveLength(1);
      expect(get(container, "#msg-input").nextElementSibling).toBe(actual);
      expect(queryByRole("status")).toBeNull();
      expect(measure(actual)).toEqual(before);
      rerender(view({ ...input, status: "done", queuedFor: undefined }, true));
      expect(get(container, "#msg-m")).toBe(actual);
      expect(measure(actual)).toEqual(before);
      expectNoHorizontalOverflow(container, 1);
    } finally {
      if (themeBefore === null) root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", themeBefore);
      await reducedMotion();
    }
  },
);

it("fits a workspace dialog and board detail on a narrow phone", async () => {
  await page.viewport(320, 820);
  const { container, rerender } = render(
    <CreateWorkspaceDialog
      hosts={[]}
      onClose={no}
      onCreate={no}
      onListDirs={no}
      dirSuggestions={{ prefix: "", dirs: [] }}
    />,
  );
  const dialog = document.querySelector(".dialog")!;
  expect(rect(dialog).left).toBeGreaterThanOrEqual(0);
  expect(rect(dialog).right).toBeLessThanOrEqual(320);
  const objective = makeObjective("web/layout", {
    title: "Layout",
    goal: path,
    context: "First paragraph.\n\nSecond paragraph.",
    updatedAt: 1,
  });
  const project = makeProject("p", { name: "repo", objectives: [objective] });
  rerender(<BoardPage project={project} {...boardProps({}, () => no)} />);
  fireEvent.click(get(container, ".bp-card"));
  const detail = get(container, ".bp-detail");
  const goal = get(detail, ".bp-goal");
  const notes = get(detail, ".bp-md");
  expect(lines(goal)).toBeGreaterThan(1);
  expectNoHorizontalOverflow(goal, 0);
  expect(style(notes).lineHeight).toBe(style(goal).lineHeight);
  expect(parseFloat(style(get(notes, "p")).marginBottom)).toBeGreaterThan(4);
  expect(style(get(detail, ".bp-detail-close")).display).toBe("none");
  expect(rect(get(container, ".bp-close")).width).toBeGreaterThan(0);
});

it("uses the space under board warnings and keeps Archive on a short desktop", async () => {
  await page.viewport(1100, 460);
  const objective = makeObjective("core/index", {
    title: "Index",
    goal: "Build the index",
    updatedAt: 1,
  });
  const project = makeProject("p", {
    name: "repo",
    objectives: [objective, { id: "core/broken", error: "Invalid objective" }],
  });
  const { container, getByRole } = render(
    <BoardPage project={project} {...boardProps({ onArchive: no }, () => no)} />,
  );
  expect(rect(getByRole("button", { name: "Archive project" })).width).toBeGreaterThan(0);
  fireEvent.click(getByRole("button", { name: "Dependencies" }));
  const main = get(container, ".bp-main");
  const graph = get(main, ".bp-graph");
  const warning = get(main, ".bp-broken");
  expect(rect(graph).top).toBeGreaterThanOrEqual(rect(warning).bottom);
  expect(rect(graph).bottom).toBeCloseTo(
    rect(main).bottom - parseFloat(style(main).paddingBottom),
    0,
  );
});

it("keeps the branch and PR number visible on a narrow phone", async () => {
  await page.viewport(320, 820);
  const { container } = render(
    <div className="workspace-info-bar">
      <span className="ws-info-item">/repo</span>
      <GitBar
        git={{
          branch: "feat/really-long-topic-branch-name-for-this-change",
          dirty: 0,
          ahead: 0,
          behind: 0,
        }}
        pr={{
          number: 243,
          url: "https://example.test/pull/243",
          title: long,
          state: "open",
          draft: false,
          checks: null,
        }}
      />
    </div>,
  );
  const branch = get(container, ".ws-info-branch");
  const pr = get(container, ".pr-number");
  expect(rect(branch).width).toBeGreaterThan(60);
  expect(rect(branch).right).toBeLessThanOrEqual(rect(pr).left);
  expect(rect(pr).right).toBeLessThanOrEqual(320);
  expect(pr.textContent).toBe("#243");
  expect(style(pr).color).toBe(style(branch).color);
  for (const selector of [".pr-title", ".pr-state"])
    expect(rect(get(container, selector)).width).toBe(0);
});

it("loads all four real Sarasa faces for Latin and CJK text", async () => {
  const family = style(document.documentElement).getPropertyValue("--font-mono");
  expect(family.trim().split(",")[0]).toBe('"Sarasa Mono SC"');
  for (const face of ["400", "700", "italic 400", "italic 700"]) {
    const loaded = await document.fonts.load(`${face} 14px \"Sarasa Mono SC\"`, "Read 中");
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.every((font) => font.status === "loaded")).toBe(true);
  }
});

it("distinguishes error labels from normal text", () => {
  const { container } = render(
    <>
      <SubAgentItem
        ev={subagentEvent("subagent_done", {
          taskId: "b",
          description: "Run checks",
          taskType: "local_agent",
          status: "failed",
          summary: "Checks failed",
        })}
      />
      <BannerItem ev={{ kind: "error", content: "Checks failed" }} />
      <BannerItem ev={{ kind: "notice", level: "wakeup", content: "Checks complete" }} />
    </>,
  );
  const error = style(get(container, ".banner-error .banner-label")).color;
  expect(style(get(container, ".subagent-failed .subagent-status-icon")).color).toBe(error);
  expect(style(get(container, ".banner-wakeup .banner-label")).color).not.toBe(error);
});

// Headless Chromium may keep hover disabled after touch emulation is turned off.
it("wraps shell commands and tool paths without letting a long name displace controls", async () => {
  await page.viewport(320, 820);
  const command = `npm run build && ${"node scripts/check.ts --all ".repeat(20)}`;
  const task = {
    taskId: "b",
    description: long,
    taskType: "local_bash",
    status: "running" as const,
  };
  const bash = toolRow(`**Bash**\n\`\`\`bash\n${command}\n\`\`\``, { toolName: "Bash" });
  const read = toolRow(`**Read** \`${path}\``, {
    toolName: `Read${"Long".repeat(40)}`,
    durationMs: 4200,
    toolResult: "ok",
  });
  const { container } = render(
    <Transcript>
      {messageRow(undefined, { onQuote: no })}
      {traceCard(task, no)}
      {bash}
      {read}
    </Transcript>,
  );
  const header = get(container, ".subagent-header");
  const desc = get(header, ".subagent-desc");
  expectEllipsis(desc);
  for (const selector of [".event-content pre", ".event-summary-line code"]) {
    const text = get(container, selector);
    expect(lines(text)).toBeGreaterThan(1);
    expect(rect(text).right).toBeLessThanOrEqual(320);
  }
  const cancel = get(header, ".btn-cancel-subagent");
  expect(rect(cancel).right).toBeLessThanOrEqual(rect(header).right);
  const row = get(container, ".event-row:has(.btn-diff)");
  expect(rect(get(row, ".btn-diff")).right).toBeLessThanOrEqual(rect(row).right);
  expect(rect(get(row, ".event-time")).right).toBeLessThanOrEqual(rect(row).right);
  const pre = get(container, ".event-content pre");
  const copy = get(pre.parentElement!, ".copy-btn");
  expect(rect(copy).right).toBeLessThanOrEqual(rect(pre).right);
  expect(rect(copy).top).toBeGreaterThanOrEqual(rect(pre).top);
  const code = get(pre, "code");
  const wrapped = lines(code);
  copy.style.display = "none";
  expect(lines(code)).toBe(wrapped);
  copy.style.removeProperty("display");
  copy.scrollIntoView({ block: "center" });
  const hitbox = rect(copy);
  expect(
    document.elementFromPoint(hitbox.left + hitbox.width / 2, hitbox.top + hitbox.height / 2),
  ).toBe(copy);

  const pathCopy = get(container, ".event-summary-line .copy-btn");
  const firstLine = textRange(get(container, ".event-summary-line code")).getClientRects()[0];
  expect(firstLine.right).toBeLessThanOrEqual(rect(pathCopy).left);
  expect(firstLine.top).toBeLessThan(rect(pathCopy).bottom);
  await page.elementLocator(get(container, ".event-summary-line")).hover();
  await expect.poll(() => style(pathCopy).opacity).toBe("1");
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    expect(matchMedia("(hover: none)").matches).toBe(true);
    await expect.poll(() => style(copy).opacity).toBe("1");
    expect(rect(copy).height).toBeGreaterThan(20);
    expect(rect(pathCopy).height).toBeGreaterThan(20);
    const quote = get(container, ".btn-quote");
    await expect.poll(() => style(quote).opacity).toBe("1");
  } finally {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});
