import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { readTracePage, TRACE_MAX_BYTES, TRACE_MAX_EVENTS } from "../../../shared/subagent-trace";
import type { StreamEvent } from "../../src/state/useServer";
import * as telemetry from "../../src/telemetry";
import type { SubagentStatus } from "../../../shared/subagent-status";
import { FakeSocket, initFrame, messagePage } from "../fakeSocket";
import {
  agent as makeAgent,
  message as makeMessage,
  workspace as makeWorkspace,
} from "../helpers/fixtures";
import { mountFixedApp, nextPaint, rowOffset, scrollTo } from "../helpers/browser";
import {
  expectBalancedInsets,
  expectNoHorizontalOverflow,
  get,
  rect,
  reducedMotion,
  resolveColor,
  style,
  subagentEvent,
  themedWidths,
  traceCard,
  renderTranscript,
} from "../helpers/transcriptBrowserKit";
import "../../src/styles.css";

vi.mock("../../src/telemetry", { spy: true });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  FakeSocket.instances = [];
  delete document.documentElement.dataset.theme;
});

const statuses: SubagentStatus[] = [
  "queued",
  "running",
  "completed",
  "failed",
  "partial",
  "paused",
  "stopped",
  "rejected",
];
it.each(statuses)("renders %s with the correct animation and cancel affordance", async (status) => {
  const { container } = render(
    traceCard({ taskId: "child", description: "Review", status }, () => {}),
  );
  const icon = get(container, ".subagent-status-icon");
  expect(icon.getAttribute("title")).toBe(status);
  const dot = container.querySelector(".streaming-dot");
  expect(!!dot).toBe(status === "running");
  expect(!!container.querySelector(".btn-cancel-subagent")).toBe(
    status === "queued" || status === "running",
  );
  if (status !== "running") {
    expect(style(icon).animationName).toBe("none");
    return;
  }

  try {
    await reducedMotion("no-preference");
    expect(style(icon).animationName).toBe("spin");
    await reducedMotion("reduce");
    expect(style(icon).animationName).toBe("none");
    expect(style(dot!).animationName).toBe("none");
    await expect.element(page.elementLocator(icon)).toBeVisible();
    await expect.element(page.elementLocator(dot!)).toBeVisible();
  } finally {
    await reducedMotion();
  }
});

const agent = makeAgent("a", { model: "model" });
const workspaces = ["work", "other"].map((id) =>
  makeWorkspace(id, {
    agents: [{ ...agent, busy: id === "other" }],
    projectLink: { projectId: "p", role: id === "work" ? "lead" : "worker" },
  }),
);
const init = initFrame(workspaces, {
  hosts: undefined,
  projects: [
    {
      id: "p",
      name: "Project",
      root: "/repo",
      createdAt: 1,
      leadWorkspaceId: "work",
      objectives: [],
    },
  ],
});
const transcript = Array.from({ length: 30 }, (_, i) =>
  makeMessage(`reply-${i}`, {
    timestamp: i + 2,
    content: `Reply ${i}\n\n${"A recorded paragraph to reread. ".repeat(20)}`,
  }),
);
const owner = transcript[12];
const task = {
  taskId: "child",
  description: "Review",
  status: "running" as const,
  lastTool: "Read",
};

function mount() {
  vi.stubGlobal("WebSocket", FakeSocket);
  localStorage.setItem("activeWsId", "work");
  const view = mountFixedApp();
  let sock = FakeSocket.instances.at(-1)!;
  const receive = (frame: object) => act(() => sock.receive(frame));
  const connect = () => {
    act(() => sock.open());
    receive(init);
  };
  connect();
  const requests = () => sock.frames().filter((f) => f.type === "load_subagent_trace");
  const button = (name: string, withinCard?: HTMLElement) =>
    (withinCard ? within(withinCard) : view).getByRole("button", { name });
  const clickButton = (name: string, withinCard?: HTMLElement) =>
    fireEvent.click(button(name, withinCard));
  const openTrace = (description = task.description, withinCard?: HTMLElement) =>
    clickButton(`Expand subagent: ${description}`, withinCard);
  const details = () =>
    view.container.querySelector<HTMLElement>(".subagent-item > .subagent-details");
  const events: TraceEvents = [];
  const meta = {
    prompt: "**Task prompt**\n\n" + "Check the repo carefully. ".repeat(12),
    summary: "**Final result**\n\n" + "All checks passed. ".repeat(12),
    usage: { totalTokens: 4000, toolUses: 3, durationMs: 6000 },
  };
  const publishOwnerEvents = (events: StreamEvent[]) => {
    const messages = transcript.map((msg) => (msg === owner ? { ...owner, events } : msg));
    receive(messagePage("work", messages, { before: null, hasMore: false }));
  };
  type TraceEvents = NonNullable<Parameters<typeof readTracePage>[1]>;
  const answerTrace = (traceEvents: TraceEvents, request = requests().at(-1)!) => {
    const { requestId, taskId } = request;
    const payload = readTracePage(requestId as number, traceEvents, taskId as string, request);
    receive(payload);
    return payload;
  };
  const answer = (transcriptRevision = events.length, request = requests().at(-1)!) => {
    const run = subagentEvent("subagent_start", { ...task, ...meta, transcriptRevision, events });
    return answerTrace([run], { ...request, taskId: task.taskId });
  };
  return {
    ...view,
    receive,
    requests,
    openTrace,
    button,
    clickButton,
    details,
    events,
    meta,
    publishOwnerEvents,
    answerTrace,
    snapshot: (transcriptRevision: number, summary = "First summary") => {
      const summaryFields = { ...task, summary, transcriptRevision, eventCount: events.length };
      publishOwnerEvents([subagentEvent("subagent_start", summaryFields)]);
    },
    disconnect: () => act(() => sock.drop()),
    reconnect: () => {
      const previous = sock;
      act(() => {
        sock.drop();
        window.dispatchEvent(new Event("online"));
      });
      sock = FakeSocket.instances.at(-1)!;
      expect(sock).not.toBe(previous);
      connect();
    },
    grow: (batchSize: number) =>
      act(() => {
        for (let i = 0; i < batchSize; i++) {
          events.push({ kind: "text", content: `Trace row ${events.length}: ${"🧪".repeat(640)}` });
          sock.receive({
            type: "stream_event",
            workspaceId: "work",
            messageId: owner.id,
            event: subagentEvent("subagent_enrichment", {
              taskId: task.taskId,
              description: "",
              eventCount: events.length,
              transcriptRevision: events.length,
            }),
          });
        }
      }),
    answer,
    pageTrace: (name: "Earlier" | "Latest") => {
      clickButton(name);
      return answer();
    },
  };
}

it("preserves a historical reading anchor on open, close, session switch and reconnect", async () => {
  await page.viewport(1280, 800);
  const view = mount();
  view.events.push({ kind: "text", content: "old trace" });
  view.snapshot(0);
  const scroller = () => get(view.container, ".messages");
  const widths = () =>
    [".main-panel", ".messages", "#msg-reply-12"].map(
      (selector) => view.container.querySelector(selector)?.getBoundingClientRect().width,
    );
  const offset = () => rowOffset(scroller(), get(view.container, "#msg-reply-12"));
  const anchor = () => [scroller().scrollTop, offset()];
  await nextPaint();
  // Exercise Chromium's half-pixel scroll rounding regardless of host font metrics.
  const padding = parseFloat(style(scroller()).paddingTop);
  const initialOffset = offset();
  const fixtureStyle = document.createElement("style");
  // Scope the adjustment to this fixture and retain it when the scroller remounts.
  fixtureStyle.textContent = `@scope { .messages { padding-top: ${padding + Math.floor(initialOffset) + 0.5 - initialOffset}px } }`;
  view.container.append(fixtureStyle);
  expect(Math.abs(offset() % 1)).toBe(0.5);
  scrollTo(scroller(), scroller().scrollTop + offset() + 17);
  await nextPaint();
  expect(Math.abs(offset() + 17)).toBeLessThanOrEqual(0.5);
  const original = anchor();
  const initialWidths = widths();
  const sameGeometry = () => {
    expect(anchor()).toEqual(original);
    expect(widths()).toEqual(initialWidths);
  };
  view.openTrace();
  const firstRequest = view.requests().at(-1)!;
  view.answer(0);
  expect(view.details()?.textContent).toContain("old trace");
  expect(scroller().contains(view.details())).toBe(true);
  sameGeometry();
  view.clickButton("Collapse subagent");
  expect(view.details()).toBeNull();
  expect(document.activeElement).toBe(view.button("Expand subagent: Review"));
  sameGeometry();

  view.openTrace();
  fireEvent.click(view.getByText("other", { selector: ".clip" }));
  view.receive(messagePage("other", [{ ...transcript[0], id: "other-reply" }]));
  expect(view.details()).toBeNull();
  expect(widths().slice(0, 2)).toEqual(initialWidths.slice(0, 2));
  fireEvent.click(view.getByTitle("Open the lead of Project"));
  view.snapshot(0);
  await nextPaint();
  sameGeometry();
  view.openTrace();
  view.reconnect();
  view.events[0].content = "new trace of the same size";
  view.snapshot(1, "Final summary");
  view.receive({
    type: "subagent_trace_page",
    requestId: firstRequest.requestId,
    events: [],
    revision: 0,
  });
  view.answer(1);
  await nextPaint();
  expect(view.details()?.textContent).toContain("new trace of the same size");
  expect(scroller().textContent).toContain("Final result");
  sameGeometry();
});

it("reports timeout, unavailable and offline states on the expanded card", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  try {
    const view = mount();
    view.snapshot(0);
    view.openTrace();
    const timedOut = view.requests().at(-1)!;
    void act(() => vi.advanceTimersByTime(5000));
    expect(view.details()?.textContent).toContain("Trace request timed out.");
    view.answer(0, timedOut);
    expect(view.details()?.querySelector(".subagent-trace-page")).toBeNull();
    view.clickButton("Retry");
    const retry = view.requests().at(-1)!;
    expect(retry.requestId).not.toBe(timedOut.requestId);
    view.receive(readTracePage(retry.requestId as number, [], task.taskId, {}));
    expect(view.details()?.textContent).toContain("Trace is unavailable.");
    view.clickButton("Retry");
    expect(view.details()?.textContent).toContain("Loading trace…");
    expect(view.queryByRole("button", { name: "Retry" })).toBeNull();
    view.answer(0);
    expect(view.details()?.textContent).toContain("Final result");
    view.disconnect();
    expect(view.details()?.textContent).toContain("Offline. Waiting to reconnect…");
  } finally {
    vi.useRealTimers();
  }
});

it.each([390, 1280])("balances card and markdown border insets at %ipx", async (width) => {
  await page.viewport(width, 800);
  const view = mount();
  view.meta.prompt = "## Task prompt\n\nReview the call chain.";
  view.meta.summary = "The checks passed.\n\n- One tool call\n- No errors";
  const child = {
    taskId: "nested",
    description: "Child",
    status: "completed" as const,
    prompt: "**Child prompt**",
    summary: "**Child result**",
  };
  view.events.push(subagentEvent("subagent_start", child));
  view.snapshot(0);
  for (const description of [task.description, child.description]) {
    const card = get(view.details() ?? view.container, ".subagent-item");
    const header = get(card, ":scope > .subagent-header");
    expectBalancedInsets(card, header, header, "collapsed card");
    view.openTrace(description, card);
    view.answer(0);
    const details = get(card, ":scope > .subagent-details");
    expectBalancedInsets(
      card,
      header,
      get(details, ":scope > .trace-collapse-footer"),
      "expanded card",
    );
    const trace = get(details, ":scope > .subagent-trace-page");
    for (const selector of [".subagent-prompt", ".subagent-summary"]) {
      const block = get(trace, `:scope > ${selector}`);
      expectBalancedInsets(block, block.firstElementChild!, block.lastElementChild!, selector);
    }
  }
});

it("renders native markdown, steps and concurrently refreshing nested cards inline", async () => {
  await page.viewport(1280, 800);
  const view = mount();
  const child = {
    taskId: "nested",
    description: "Check output",
    status: "failed" as const,
    prompt: "**Nested prompt**",
    summary: "**Nested result**",
    events: [{ kind: "text", content: "Initial inner trace" }],
  };
  view.events.push(
    { kind: "thinking", content: "Inspecting callers" },
    {
      kind: "tool_use",
      toolName: "Read",
      content: "**Read** `source.ts`",
      toolResult: "**Not found**",
      toolResultIsError: true,
      toolResultIsMarkdown: true,
    },
    subagentEvent("subagent_start", child),
    subagentEvent("subagent_done", child),
  );
  view.snapshot(0);
  // The full header, not only the arrow, is the click target.
  fireEvent.click(view.getByText("Review", { selector: ".subagent-desc" }));
  expect(view.details()?.textContent).toContain("Loading trace…");
  view.answer(0);
  const details = view.details()!;
  const renderedText = {
    ".subagent-prompt strong": "Task prompt",
    ".subagent-summary strong": "Final result",
    ".subagent-usage": "4k tokens · 3 tools",
    ".event-thinking .event-content": "Inspecting callers",
    ".event-tool_use .event-chip": "Read",
  };
  for (const [selector, text] of Object.entries(renderedText)) {
    expect(get(details, selector).textContent, selector).toBe(text);
  }
  const paragraph = get(details, ".subagent-prompt p:last-child");
  expect(paragraph.textContent?.trim()).toBe(view.meta.prompt.split("\n\n")[1].trim());
  const result = within(details).getByRole("button", { name: /^Result .*failed$/ });
  expect(details.querySelector(".event-result")).toBeNull();
  fireEvent.click(result);
  expect(get(details, ".event-failed .event-result strong").textContent).toBe("Not found");
  const nested = get(details, ".subagent-item");
  expect(details.querySelectorAll(".subagent-item")).toHaveLength(1);
  expect(nested.querySelector(".subagent-details")).toBeNull();
  view.openTrace("Check output", nested);
  expect(view.requests().at(-1)).toMatchObject({ taskId: task.taskId, path: ["nested"] });
  view.answer(0);
  expect(within(nested).getByText("Initial inner trace")).toBeTruthy();

  const previous = view.requests().length;
  child.events[0].content = "Updated inner trace";
  view.grow(1);
  await waitFor(() => expect(view.requests()).toHaveLength(previous + 2));
  const refreshes = view.requests().slice(previous);
  const inner = refreshes.find((request) => Array.isArray(request.path))!;
  const outer = refreshes.find((request) => request !== inner)!;
  for (const request of [inner, outer]) view.answer(view.events.length, request);
  expect(within(nested).getByText("Updated inner trace")).toBeTruthy();
  expect(details.textContent).toContain("Trace row 4");
  expect(details.querySelectorAll(".subagent-trace-page")).toHaveLength(2);
  view.clickButton("Collapse subagent: Review");
  expect(view.details()).toBeNull();
  expect(view.container.querySelectorAll(".subagent-trace-page")).toHaveLength(0);
  view.openTrace();
  view.answer();
  expect(view.details()?.querySelectorAll(".subagent-trace-page")).toHaveLength(1);
  expect(view.button("Expand subagent: Check output")).toBeTruthy();
});

it("retains one bounded reading window under repeated live growth, paging and open/close cycles", async () => {
  await page.viewport(1280, 800);
  const record = vi.mocked(telemetry.recordTelemetry);
  record.mockClear();
  const view = mount();
  const assertBound = () => {
    const windows = view.container.querySelectorAll<HTMLElement>(".subagent-trace-page");
    expect(windows).toHaveLength(1);
    const [readingWindow] = windows;
    expect(+readingWindow.dataset.traceEntries!).toBeLessThanOrEqual(TRACE_MAX_EVENTS);
    expect(+readingWindow.dataset.traceBytes!).toBeLessThanOrEqual(TRACE_MAX_BYTES);
    expect(view.details()!.querySelectorAll("*").length).toBeLessThanOrEqual(
      TRACE_MAX_EVENTS * 7 + 32,
    );
    expect(view.details()?.querySelectorAll(".subagent-events > .event")).toHaveLength(
      +readingWindow.dataset.traceEntries!,
    );
  };
  view.snapshot(0);
  for (let cycle = 0; cycle < 5; cycle++) {
    const before = view.requests().length;
    view.grow(100);
    await nextPaint();
    expect(view.requests()).toHaveLength(before);
    view.openTrace();
    expect(view.details()?.textContent).not.toContain("Trace row");
    expect(view.answer().totalEvents).toBe(view.events.length);
    assertBound();
    const pageRequests = view.requests().length;
    view.grow(100);
    await waitFor(() => expect(view.requests()).toHaveLength(pageRequests + 1));
    const latest = view.answer();
    expect(latest.totalEvents).toBe(view.events.length);
    assertBound();
    const latestStart = latest.start;
    if (cycle === 0) {
      const pager = page.getByRole("navigation", { name: "Trace pages" });
      const earlier = pager.getByRole("button", { name: "Earlier" });
      const newer = pager.getByRole("button", { name: "Newer" });
      await expect.element(earlier).toBeEnabled();
      await expect.element(newer).toBeDisabled();
      const controlPaint = (control: typeof newer) => {
        const { backgroundColor, color, cursor, opacity } = style(control.element());
        return { backgroundColor, color, cursor, opacity };
      };
      await earlier.hover();
      const disabled = controlPaint(newer);
      expect(disabled.cursor).toBe("default");
      expect(+disabled.opacity).toBeLessThan(1);
      expect(controlPaint(earlier).backgroundColor).not.toBe(disabled.backgroundColor);
      await newer.hover();
      expect(newer.element().matches(":hover")).toBe(true);
      expect(controlPaint(newer)).toEqual(disabled);
    }
    const earlier = view.pageTrace("Earlier");
    expect(earlier.end).toBe(latestStart);
    expect(earlier.hasMore).toBe(true);
    expect(view.details()?.querySelector(".subagent-pagination span")?.textContent).toBe(
      `${earlier.start + 1}–${earlier.end} of ${earlier.totalEvents} steps`,
    );
    assertBound();
    expect(view.pageTrace("Latest").start).toBe(latestStart);
    view.pageTrace("Earlier");
    view.clickButton("Newer");
    // Close with the newer request still outstanding; a late page must be ignored.
    view.clickButton("Collapse subagent");
    view.answer();
    expect(view.details()).toBeNull();
    expect(view.container.querySelectorAll(".subagent-item")).toHaveLength(1);
  }
  const actions = record.mock.calls
    .map(([action]) => action)
    .filter((action) => action.startsWith("trace."));
  const cycleActions = [
    "trace.subagent_toggle",
    ...Array<string>(4).fill("trace.subagent_page"),
    "trace.subagent_toggle",
  ];
  expect(actions).toEqual(Array.from({ length: 5 }, () => cycleActions).flat());
});

function expectVerticalMargins(element: Element, value: string) {
  const { marginTop, marginBottom } = style(element);
  expect({ marginTop, marginBottom }).toEqual({ marginTop: value, marginBottom: value });
}

it.each(themedWidths([1280, 390]))(
  "keeps summaries flat, fence margins compact, and marks and BottomCollapse aligned ($theme $width px)",
  async ({ theme, width }) => {
    document.documentElement.dataset.theme = theme;
    await page.viewport(width, 800);
    const view = mount();
    const child = {
      taskId: "nested-failed",
      description: "Inner check",
      status: "failed" as const,
      prompt: "```ts\nconst child = true;\n```",
      summary: "```txt\nerror: boom\n```",
      events: [{ kind: "thinking", content: "Inspecting failure" }],
    };
    const runs = [
      {
        taskId: "outer-failed",
        description: "Failed Review",
        status: "failed" as const,
        prompt: "```ts\nconst input = 1;\n```\n\nCheck edge cases.",
        summary: "Build failed.\n\n```sh\nexit 1\n```",
        events: [
          { kind: "thinking", content: "Tracing outer step" },
          subagentEvent("subagent_start", child),
          subagentEvent("subagent_done", child),
        ],
      },
      {
        taskId: "outer-completed",
        description: "Completed Review",
        status: "completed" as const,
        prompt: "Before prompt fence.\n\n```ts\nconst midPrompt = 1;\n```\n\nAfter prompt fence.",
        summary: "Before summary fence.\n\n```sh\necho ok\n```\n\nAfter summary fence.",
        events: [{ kind: "thinking", content: "Verifying completed step" }],
      },
    ];
    const revision = { transcriptRevision: 1 };
    const snapshot = runs.map(({ taskId, description, status, events }) => {
      const fields = {
        ...task,
        ...revision,
        taskId,
        description,
        status,
        eventCount: events.length,
      };
      return subagentEvent("subagent_done", fields);
    });
    view.publishOwnerEvents(snapshot);
    const traceEvents = runs.map(({ taskId, prompt, summary, events }) => {
      const fields = {
        ...task,
        ...revision,
        taskId,
        prompt,
        summary,
        events,
        usage: view.meta.usage,
      };
      return subagentEvent("subagent_done", fields);
    });
    for (const { description } of runs) {
      view.openTrace(description);
      view.answerTrace(traceEvents);
    }

    const expectedIndent = width === 390 ? 8 : 18;
    const expectedAxisInset = width === 390 ? 6 : 10;

    const assertCardLayout = (card: HTMLElement, border: string, nested = false) => {
      const header = get(card, ":scope > .subagent-header");
      const details = get(card, ":scope > .subagent-details");
      const trace = get(details, ":scope > .subagent-trace-page");
      const footer = get(details, ":scope > .trace-collapse-footer");
      const prompt = get(trace, ":scope > .subagent-prompt");
      const summary = get(trace, ":scope > .subagent-summary");
      const event = get(trace, ":scope > .subagent-events > .event");
      const markLeft = rect(prompt).left;
      const contentLeft = markLeft + expectedAxisInset;

      const transparent = "rgba(0, 0, 0, 0)";
      if (!nested) expect(style(card).backgroundColor).not.toBe(transparent);
      expect(style(summary).borderLeftColor).toBe(resolveColor(document.body, border));

      // Prompt, event and summary share the same visible mark and reading axis.
      for (const block of [prompt, summary]) {
        expect(style(block).backgroundColor).toBe(transparent);
        expect(Math.abs(rect(block).left - markLeft)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(rect(block.firstElementChild!).left - contentLeft)).toBeLessThanOrEqual(
          0.5,
        );
        const selector = ":scope > .code-block > pre";
        expect(Math.abs(rect(get(block, selector)).left - contentLeft)).toBeLessThanOrEqual(0.5);
        for (const pre of block.querySelectorAll(selector)) {
          expectVerticalMargins(pre, "0px");
        }
        expectBalancedInsets(block, block.firstElementChild!, block.lastElementChild!);
      }

      // Trace indent and BottomCollapse flush alignment with header.
      expect(parseFloat(style(trace).paddingLeft)).toBe(expectedIndent);
      expect(Math.abs(rect(footer).left - rect(header).left)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(rect(footer).right - rect(header).right)).toBeLessThanOrEqual(0.5);

      expect(Math.abs(rect(event).left - markLeft)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(rect(get(event, ".event-row")).left - contentLeft)).toBeLessThanOrEqual(0.5);
      return { markLeft, contentLeft, prompt, summary, trace };
    };

    const failedCard = get(view.container, ".subagent-item.subagent-failed");
    const completedCard = get(view.container, ".subagent-item.subagent-completed");
    const failedMetrics = assertCardLayout(failedCard, "var(--error)");
    const completedMetrics = assertCardLayout(completedCard, "var(--success)");
    // Failed and completed cards share identical reading axes at both viewport widths.
    for (const axis of ["markLeft", "contentLeft"] as const) {
      expect(Math.abs(failedMetrics[axis] - completedMetrics[axis]), axis).toBeLessThanOrEqual(0.5);
    }

    // Middle-fence wrappers in completed prompt & summary own the compact 4px rhythm while <pre> keeps 0px margins.
    for (const block of [completedMetrics.prompt, completedMetrics.summary]) {
      const middleWrap = get(block, ":scope > .code-block");
      const middlePre = get(middleWrap, ":scope > pre");
      expectVerticalMargins(middleWrap, "4px");
      expectVerticalMargins(middlePre, "0px");
    }

    // Nested failed card also renders flat with aligned reading axes, BottomCollapse, and zeroed fence margins.
    const nestedCard = get(failedMetrics.trace, ".subagent-item.subagent-failed");
    expect(style(nestedCard).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    view.openTrace("Inner check", nestedCard);
    view.answerTrace(traceEvents);
    assertCardLayout(nestedCard, "var(--error)", true);
  },
);

it.each([1200, 320])("clusters duration and Cancel on running cards at %ipx", async (width) => {
  await page.viewport(width, 720);
  const cancelled: string[] = [];
  const timed = {
    taskId: "running-timed",
    description: "Review",
    model: "claude-opus-5-5",
    effort: "high",
    status: "running" as const,
    durationMs: 4200,
    cancellable: true,
  };
  const { container } = renderTranscript(traceCard(timed, (id) => cancelled.push(id)));
  const header = get(container, ".subagent-header");
  expect(get(header, ".subagent-model").textContent).toBe("opus 5.5");
  const time = get(header, ".subagent-time");
  const dot = get(header, ".streaming-dot");
  const cancel = get(header, ".btn-cancel-subagent");
  const headerRect = rect(header);
  const timeRect = rect(time);
  const dotRect = rect(dot);
  const cancelRect = rect(cancel);

  // Cancel sits at the right edge; duration and live dot cluster beside it instead of mid-header.
  expect(Math.abs(cancelRect.right - headerRect.right)).toBeLessThanOrEqual(1);
  expect(dotRect.left - timeRect.right).toBeLessThanOrEqual(10);
  expect(cancelRect.left - dotRect.right).toBeLessThanOrEqual(10);
  expect(timeRect.left).toBeGreaterThan(headerRect.left);
  expectNoHorizontalOverflow(header, 1);

  fireEvent.click(cancel);
  expect(cancelled).toEqual(["running-timed"]);
});

it("keeps BottomCollapse reachable after scrolling a tall subagent trace and restores header on collapse", async () => {
  await page.viewport(1280, 720);
  const view = mount();
  view.meta.summary = "Line of detailed output.\n\n".repeat(60);
  view.snapshot(0);
  const scroller = get(view.container, ".messages");
  const header = get(view.container, ".subagent-header");
  for (let i = 0; i < 2; i++) {
    view.openTrace();
    view.answer(0);
    const collapseBtn = view.button("Collapse subagent");
    scroller.scrollTop += rect(collapseBtn).bottom - rect(scroller).bottom + 24;
    expect(rect(header).bottom).toBeLessThan(rect(scroller).top);
    expect(rect(collapseBtn).bottom).toBeLessThanOrEqual(rect(scroller).bottom);
    collapseBtn.focus();
    fireEvent.click(collapseBtn);
    expect(document.activeElement).toBe(header.querySelector(".trace-header-toggle"));
    expect(view.details()).toBeNull();
    expect(rect(header).top).toBeGreaterThanOrEqual(rect(scroller).top - 1);
  }
});
