import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, fireEvent, within } from "@testing-library/react";
import { imageDownloadLink } from "../src/ui/downloadUrl";
import { StepTimeline } from "../src/chat/StepTimeline";
import { NestedTraceContext } from "../src/chat/TimelineCards";
import {
  attachTranscriptTailSlack,
  hasTranscriptTailSlack,
} from "../src/viewport/transcriptTailSlack";
import { MessageItem, EventItem, BannerItem } from "../src/chat/messages";
import { ConfirmDialog } from "../src/workspace/dialogs";
import type { Message, StreamEvent } from "../src/domain/client";
import { summarizeEvent } from "../../service/src/workspace/summary";
import { formatPiToolUse } from "../../service/src/session/pi-tool-format";
import { applyEventsToMessage } from "../src/state/stream";
import { agent as makeAgent, message } from "./helpers/fixtures";
import { advanceTime, event as ev, messageView } from "./helpers/appTestKit";

const agent = makeAgent("a1", { name: "Alice", model: "claude-fable-5-1", avatar: "🤖" });
const viewMessage = messageView([agent]);
const viewEvent = (event: StreamEvent) => <EventItem ev={event} />;
const viewBanner = (kind: string, content: string, level?: StreamEvent["level"]) => (
  <BannerItem ev={ev(kind, level === undefined ? { content } : { level, content })} />
);
const tool = (name: string, args: Parameters<typeof formatPiToolUse>[1]) =>
  ev("tool_use", formatPiToolUse(name, args));
const turn = (id: string, fields: Partial<Message> = {}) =>
  message(id, { agentId: "a1", timestamp: 0, ...fields });
const streaming = (id: string, fields: Partial<Message> = {}) =>
  turn(id, { status: "streaming", events: [], ...fields });
const readAtStart = ev("tool_use", { toolName: "Read", content: "**Read** `a`", contentOffset: 0 });

describe("EventItem", () => {
  it("opens Markdown sources on live and reloaded WebSearch cards", () => {
    const call = ev("tool_use", {
      toolName: "WebSearch",
      toolUseId: "search",
      content: "**WebSearch** `RFC 9110`",
    });
    const result = ev("tool_result", {
      toolUseId: "search",
      isMarkdown: true,
      content: "Status **418** is reserved.\n\nSources:\n[1] [httpwg.org](https://httpwg.org)",
    });
    const [card] = applyEventsToMessage(streaming("search"), [call, result]).events!;
    for (const reload of [false, true]) {
      const view = render(
        reload ? (
          <EventItem
            ev={summarizeEvent({ ...card, kind: "tool_use" })}
            onLoadDetails={() => view.rerender(viewEvent(card))}
          />
        ) : (
          viewEvent(card)
        ),
      );
      fireEvent.click(view.getByRole("button", { name: /^Result / }));
      expect(view.getByRole("link", { name: "httpwg.org" }).getAttribute("href")).toBe(
        "https://httpwg.org",
      );
      view.unmount();
    }
  });
});

describe("BannerItem folding", () => {
  it("folds a scheduled prompt until opened, and shows a fired wake-up immediately", () => {
    const view = render(
      viewBanner("notice", "Wake up in 25m — watch CI\n\n> Check the report.", "schedule"),
    );
    expect(view.getByText("Scheduled")).toBeTruthy();
    expect(view.queryByText("Check the report.")).toBeNull();
    fireEvent.click(view.getByText("more"));
    expect(view.getByText("Check the report.")).toBeTruthy();
    fireEvent.click(view.getByText("less"));
    expect(view.queryByText("Check the report.")).toBeNull();
    const events = [ev("notice", { content: "Pi carried on", level: "wakeup", contentOffset: 6 })];
    view.rerender(viewMessage(turn("m1", { content: "BeforeAfter", events })));
    expect(view.container.textContent).toMatch(/Before.*Woke up.*Pi carried on.*After/s);
    expect(view.queryByText("more")).toBeNull();
  });
});

it("replaces the retry banner and removes it when the turn recovers or fails", () => {
  const initial = streaming("m1", { events: [ev("retry", { content: "Retrying (1/3)" })] });
  const view = render(viewMessage(initial));
  const updated = applyEventsToMessage(initial, [ev("retry", { content: "Retrying (2/3)" })]);
  view.rerender(viewMessage(updated));
  expect(view.queryByText("Retrying (1/3)")).toBeNull();
  expect(view.getByText("Retrying (2/3)")).toBeTruthy();
  for (const event of [
    ev("retry"),
    ev("text_delta", { content: "Recovered" }),
    ev("error", { content: "Failed" }),
  ]) {
    view.rerender(viewMessage(applyEventsToMessage(updated, [event])));
    expect(view.queryByText(/Retrying/)).toBeNull();
    if (event.content) expect(view.getByText(event.content)).toBeTruthy();
  }
});

it("keeps ACP background tool notifications out of streamed and restored prose", () => {
  // Anonymized projection excerpt, Dec 5, stream rows 5838–5843. Offsets rebased to the excerpt.
  const before = "当前测试/生产";
  const after = "比为 `1:1`。";
  const activity = ev("thinking", {
    content: "\n[Antigravity tool: Running view_file — in_progress]\n",
    backgroundToolActivity: true,
    durationMs: 65,
    contentOffset: before.length,
  });
  const initial = streaming("m1", { content: before });
  const live = applyEventsToMessage(initial, [activity, ev("text_delta", { content: after })]);
  const view = render(viewMessage(live));
  const paragraphs = () =>
    [...view.container.querySelectorAll(".message-content p")].map((p) => p.textContent);
  expect(paragraphs()).toContain("当前测试/生产比为 1:1。");
  expect(view.container.querySelector(".step-summary")).toBeTruthy();
  view.rerender(
    viewMessage(
      turn("m1", {
        content: before + after,
        events: [summarizeEvent({ ...activity, kind: "thinking" })],
      }),
    ),
  );
  expect(paragraphs()).toContain("当前测试/生产比为 1:1。");
});

describe("streaming turn footer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const msg = (over?: Partial<Message>) => streaming("m1", over);
  const view = (fields: Partial<Message>) => viewMessage(msg(fields));
  const footer = (c: HTMLElement) => c.querySelector(".turn-footer");
  it("keeps tool time in sync until the call or its turn ends", () => {
    const call = {
      kind: "tool_use",
      toolName: "Cursor",
      content: "**Cursor** waiting",
      startedAt: Date.now() - 37_000,
    };
    const msg = turn("m", { status: "streaming", events: [call] });
    const { container, rerender } = render(viewMessage(msg));
    const elapsed = () =>
      [".turn-footer", ".event-time"].map((s) => container.querySelector(s)?.textContent);
    expect(elapsed()).toEqual(["Cursor 37s", undefined]);
    fireEvent.click(container.querySelector(".step-header")!);
    expect(elapsed()).toEqual(["Cursor 37s", "37s"]);
    advanceTime(25_000);
    expect(elapsed()).toEqual(["Cursor 1m 2s", "1m 2s"]);
    rerender(<MessageItem msg={msg} agents={[{ ...agent, activity: "Bash 40s" }]} />);
    expect(elapsed()).toEqual(["Bash 40s", "1m 2s"]);
    const ended = { ...call, toolResult: "done", durationMs: 63_000 };
    rerender(viewMessage({ ...msg, events: [ended] }));
    expect(elapsed()).toEqual([undefined, "1m 3s"]);
    rerender(viewMessage({ ...msg, status: "done" }));
    expect(container.querySelector(".event-row")).not.toBeNull();
    expect(elapsed()).toEqual([undefined, undefined]);
  });
  it("keeps the older qualifying parallel call visible until the new one qualifies", () => {
    const first = { ...readAtStart, toolUseId: "read", startedAt: Date.now() - 4000 };
    const second = ev("tool_use", { toolName: "Bash", toolUseId: "bash", startedAt: Date.now() });
    const waitingSince = Date.now() - 90_000;
    const { container, rerender } = render(view({ events: [second], waitingSince }));
    expect(footer(container)).toBeNull();
    rerender(view({ events: [first, second], waitingSince }));
    expect(footer(container)?.textContent).toMatch(/^Read/);
    advanceTime(4_000);
    expect(footer(container)?.textContent).toMatch(/^Bash/);
    rerender(view({ status: "done", waitingSince }));
    expect(footer(container)).toBeNull();
  });
});

describe("ConfirmDialog", () => {
  const dialog = (props: Partial<React.ComponentProps<typeof ConfirmDialog>>) => (
    <ConfirmDialog title="T" body="B" onConfirm={() => {}} onClose={() => {}} {...props} />
  );

  it("leaves focus alone when the parent re-renders with a new onClose", () => {
    // App passes a fresh closure on every render (each stream frame, the
    // 3 s status tick); focus must not jump back to the destructive button.
    const view = (onClose: () => void) =>
      dialog({ confirmLabel: "Delete all", danger: true, onClose });
    const { getByText, rerender } = render(view(() => {}));
    expect(document.activeElement).toBe(getByText("Cancel"));
    getByText("Delete all").focus();
    const onClose = vi.fn();
    rerender(view(onClose));
    expect(document.activeElement).toBe(getByText("Delete all"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("message status row", () => {
  const base = turn("m", { content: "done", timestamp: Date.UTC(2026, 0, 1, 10, 30), events: [] });
  const view = (fields: Partial<Message> = {}) => viewMessage({ ...base, ...fields });

  it("labels a context estimate and clears it on an explicit unknown boundary", () => {
    const { container, rerender } = render(
      view({ context: { tokens: 449, window: 272000, estimated: true } }),
    );
    expect(container.textContent).toContain("0% / 272k");
    expect(container.querySelector('[title^="Context estimate"]')?.getAttribute("title")).toContain(
      "449",
    );
    rerender(view({ context: null }));
    expect(container.textContent).toContain("ctx unknown");
    expect(container.textContent).not.toContain("272k");
  });

  it("places agent effort inline on Line 1 and timestamp + context on Line 2 without effort prefix", () => {
    const { container, rerender } = render(
      view({
        effort: "xhigh",
        fast: true,
        context: { tokens: 279000, window: 450000 },
      }),
    );
    const header = container.querySelector(".message-header")!;
    const status = container.querySelector(".message-status")!;
    expect(header.querySelector(".message-effort")?.textContent).toBe("· xhigh");
    expect(header.textContent).not.toContain("effort");
    expect(header.querySelector(".message-time")).toBeNull();
    expect(status.querySelector(".message-time")?.textContent).toBeTruthy();
    expect(status.textContent).toContain("62% / 450k");
    expect(status.textContent).toContain("⚡ fast");
    expect(status.textContent).not.toContain("effort");

    rerender(
      <MessageItem
        msg={{ ...base, effort: "high", model: "" }}
        agents={[makeAgent("a1", { name: "Alice", model: "" })]}
      />,
    );
    expect(container.querySelector(".message-header .message-effort")?.textContent).toBe("high");
  });

  it("places user and lead dispatch identity on Line 1 and timestamp + delivery badges on Line 2", () => {
    const userMsg = message("u1", {
      kind: "user",
      agentId: null,
      content: "Ship it",
      timestamp: base.timestamp,
      status: "queued",
      triggerId: "sched-1",
    });
    const { container, rerender } = render(viewMessage(userMsg));
    const header = container.querySelector(".message-header")!;
    const status = container.querySelector(".message-status")!;
    expect(header.querySelector(".user-author")?.textContent).toBe("You");
    expect(header.querySelector(".message-time")).toBeNull();
    expect(header.querySelector(".queued-badge")).toBeNull();
    expect(header.querySelector(".message-scheduled")).toBeNull();
    expect(status.querySelector(".message-time")?.textContent).toBeTruthy();
    expect(status.querySelector(".queued-badge")).not.toBeNull();
    expect(status.querySelector(".message-scheduled")?.textContent).toContain("Scheduled");

    rerender(
      viewMessage({
        ...userMsg,
        status: "done",
        triggerId: undefined,
        from: { workspaceId: "ws-lead", name: "Lead", role: "lead" },
      }),
    );
    expect(container.querySelector(".message-header .from-author")?.textContent).toBe("Lead");
    expect(container.querySelector(".message-header .message-time")).toBeNull();
    expect(container.querySelector(".message-status .message-time")?.textContent).toBeTruthy();
  });

  it("keeps compact header single-line without duplicating timestamp or streaming dot", () => {
    const { container } = render(
      viewMessage(
        turn("c1", {
          status: "streaming",
          effort: "high",
          context: { tokens: 1000, window: 100000 },
          content: "Continuation",
          timestamp: base.timestamp,
        }),
        { compact: true },
      ),
    );
    expect(container.querySelector(".message-header")).toBeNull();
    expect(container.querySelector(".compact-header .message-time")?.textContent).toBeTruthy();
    expect(container.querySelectorAll(".message-time")).toHaveLength(1);
    expect(container.querySelectorAll(".streaming-dot")).toHaveLength(1);
    expect(container.querySelector(".message-status .message-time")).toBeNull();
    expect(container.querySelector(".message-status")?.textContent).toContain("1% / 100k");
    expect(container.querySelector(".message-status")?.textContent).not.toContain("effort");
  });
});

it("shows a live branch and its PR, and removes stale git data when absent", async () => {
  const { GitBar } = await import("../src/workspace/GitBar");
  const view = render(
    <GitBar
      git={{ branch: "feat/x", dirty: 3, ahead: 1, behind: 0 }}
      pr={{
        number: 243,
        url: "https://x/pull/243",
        title: "Fix it",
        state: "open",
        draft: false,
        checks: "pending",
      }}
    />,
  );
  expect(view.getByText("feat/x")).toBeTruthy();
  expect(view.container.querySelector(".pr-card")?.textContent).toContain("Fix it");
  view.rerender(<GitBar git={null} pr={null} />);
  expect(view.container.textContent).toBe("");
});

describe("live thinking", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const live = (fields?: Partial<Message>) => streaming("m", fields);
  const viewLive = (fields: Partial<Message>) => viewMessage(live(fields));
  const viewAtStart = (liveThinking: string) =>
    viewLive({ liveThinking, liveThinkingSince: 10_000 });
  const thought = (content: string, startedAt = Date.now()) =>
    ev("thinking_delta", { startedAt, content });

  it("turns the same empty thinking box into an expandable trace when text arrives", () => {
    vi.setSystemTime(10_000);
    const { container, rerender, getByRole, queryByRole } = render(viewAtStart(""));
    expect(queryByRole("button", { name: "Expand steps" })).toBeNull();
    const box = container.querySelector(".step-group")!;
    const header = container.querySelector(".step-header")!;

    rerender(viewAtStart("Weighing the options."));
    expect(container.querySelector(".step-group")).toBe(box);
    expect(container.querySelector(".step-header")).toBe(header);
    const toggle = getByRole("button", { name: "Expand steps" });
    fireEvent.click(toggle);
    expect(container.querySelector(".trace-collapse")?.textContent).toBe("Collapse steps");
    expect(container.querySelector(".live-thinking")!.textContent).toContain(
      "Weighing the options.",
    );

    rerender(viewAtStart("Weighing the options. Still thinking."));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    advanceTime(100);
    expect(container.querySelector(".live-thinking")!.textContent).toContain("Still thinking.");
  });

  it("coalesces live thinking deltas but renders the settled event immediately", () => {
    const startedAt = 10_000;
    vi.setSystemTime(startedAt);
    let msg = applyEventsToMessage(live(), [thought("", startedAt)]);
    const view = render(viewMessage(msg), { reactStrictMode: true });
    const advance = (event: StreamEvent) => {
      msg = applyEventsToMessage(msg, [event]);
      view.rerender(viewMessage(msg));
    };
    const first = "Considering options.";
    const latest = `${first} Checking evidence. Comparing results.`;
    const final = `${latest} Decision made.`;

    advance(thought(first, startedAt));
    fireEvent.click(view.getByRole("button", { name: "Expand steps" }));
    expect(view.getByText(first)).toBeTruthy();

    advanceTime(25);
    advance(thought(" Checking evidence.", startedAt));
    expect(view.queryByText(`${first} Checking evidence.`)).toBeNull();
    advanceTime(25);
    advance(thought(" Comparing results.", startedAt));
    advanceTime(49);
    expect(view.getByText(first)).toBeTruthy();
    expect(view.queryByText(latest)).toBeNull();
    advanceTime(1);
    expect(view.getAllByText(latest)).toHaveLength(1);

    advance(thought(" Decision made.", startedAt));
    expect(view.queryByText(final)).toBeNull();
    advance(ev("thinking", { content: final, durationMs: 100 }));
    expect(view.getByText(final)).toBeTruthy();
    view.unmount();
    advanceTime(100);
  });

  it("clears the live EventItem immediately and cancels a pending flush on unmount", () => {
    vi.setSystemTime(10_000);
    const liveEvent = (content: string) => (
      <EventItem ev={ev("thinking", { content })} liveThinking />
    );
    const view = render(liveEvent(""), { reactStrictMode: true });
    const timers = vi.getTimerCount();
    view.rerender(liveEvent("First thought."));
    expect(view.getByText("First thought.")).toBeTruthy();
    view.rerender(liveEvent("First thought. More detail."));
    expect(vi.getTimerCount()).toBe(timers + 1);

    view.rerender(liveEvent(""));
    expect(view.queryByText("First thought.")).toBeNull();
    expect(vi.getTimerCount()).toBe(timers);
    view.rerender(liveEvent("New thought."));
    expect(view.getByText("New thought.")).toBeTruthy();
    view.rerender(liveEvent("New thought. More detail."));
    expect(vi.getTimerCount()).toBe(timers + 1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(timers);
  });

  it.each([false, true])(
    "keeps the first-thinking box across the closing flush (open: %s)",
    (open) => {
      const { container, rerender } = render(viewLive({}));
      let msg = applyEventsToMessage(live(), [thought("Reasoned.")]);
      const advance = (event: StreamEvent) => {
        msg = applyEventsToMessage(msg, [event]);
        rerender(viewMessage(msg));
      };
      rerender(viewMessage(msg));
      const box = container.querySelector(".step-group")!;
      const toggle = box.querySelector("button")!;
      if (open) fireEvent.click(toggle);

      advance(ev("thinking_delta", { durationMs: 6_000, thinkingFollows: true }));
      expect(container.querySelector(".step-group")).toBe(box);
      expect(box.querySelector("button")).toBe(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
      expect(box.querySelector(".chip-live, .step-summary")).toBeNull();
      expect(box.querySelector(".live-thinking")?.textContent).toBe(open ? "Reasoned." : undefined);
      expect(container.querySelector(".turn-footer")).toBeNull();
      advance(ev("thinking", { content: "Reasoned.", durationMs: 6_000 }));
      expect(container.querySelector(".step-group")).toBe(box);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
      expect(box.querySelector(".step-summary")!.textContent).toBe("1 thinking");
      expect(box.querySelector(".event-content")?.textContent).toBe(open ? "Reasoned." : undefined);
    },
  );

  it("drops the open draft when a duration-only close has no persisted thinking", () => {
    const initial = applyEventsToMessage(live(), [thought("Discarded draft.")]);
    const { container, rerender } = render(viewMessage(initial));
    fireEvent.click(container.querySelector(".step-header")!);
    expect(container.querySelector(".live-thinking")?.textContent).toBe("Discarded draft.");
    rerender(
      viewMessage(applyEventsToMessage(initial, [ev("thinking_delta", { durationMs: 1_000 })])),
    );
    expect(container.querySelector(".step-group")).toBeNull();
    expect(container.textContent).not.toContain("Discarded draft.");
  });

  it("matches a continuous stream and a timestamp-only reconnect snapshot during live thinking", () => {
    vi.setSystemTime(30_000);
    let streamed = live();
    streamed = applyEventsToMessage(streamed, [
      ev("tool_use", {
        toolName: "Read",
        toolUseId: "t1",
        content: "**Read** `a`",
        contentOffset: 0,
      }),
      ev("tool_result", { toolUseId: "t1", content: "ok" }),
      thought("Weighing options.", 26_000),
    ]);
    const snapshot = live({ events: streamed.events, liveThinkingSince: 26_000 });
    const a = render(viewMessage(streamed));
    const b = render(viewMessage(snapshot));
    const header = (root: HTMLElement) => root.querySelector(".step-header")?.textContent;
    expect(header(a.container)).toContain("Thinking 4s");
    expect(header(b.container)).toBe(header(a.container));
    expect(b.container.querySelector(".turn-footer")).toBeNull();
    b.rerender(viewMessage(applyEventsToMessage(snapshot, [thought("Next check.", 26_000)])));
    a.unmount();
    fireEvent.click(b.getByRole("button", { name: "Expand steps" }));
    expect(b.getByText("Next check.")).toBeTruthy();
  });

  it("renders identical expand caret and live thinking body on continuous stream and fresh snapshot", () => {
    vi.setSystemTime(30_000);
    const acpProgress = "[Antigravity tool: read_file]\nChecking stream projection.";
    const streamed = applyEventsToMessage(live(), [thought(acpProgress, 26_000)]);
    const snapshot = live({
      detail: "summary",
      liveThinking: streamed.liveThinking,
      liveThinkingSince: streamed.liveThinkingSince,
    });
    const continuous = render(viewMessage(streamed));
    const fresh = render(viewMessage(snapshot));
    expect(fresh.container.querySelector(".step-header")?.textContent).toBe(
      continuous.container.querySelector(".step-header")?.textContent,
    );
    const continuousExpand = continuous.container.querySelector(
      'button[aria-label="Expand steps"]',
    );
    const freshExpand = fresh.container.querySelector('button[aria-label="Expand steps"]');
    expect(continuousExpand).not.toBeNull();
    expect(freshExpand).not.toBeNull();
    fireEvent.click(continuousExpand!);
    fireEvent.click(freshExpand!);
    expect(fresh.container.querySelector(".live-thinking")?.textContent).toBe(
      continuous.container.querySelector(".live-thinking")?.textContent,
    );
    expect(fresh.container.querySelector(".live-thinking")?.textContent).toContain(
      "[Antigravity tool: read_file]",
    );
  });
});

describe("reply workflow scripts", () => {
  it("buffers a streamed script and keeps retries inside their own tool steps after reload", () => {
    const first = "Starting.\n\n```js workflow\nconst firstAttempt = 1;\n```";
    const retry = "Retrying.\n\n~~~~js workflow\nconst secondAttempt = 2;\n~~~~";
    const call = tool("subagent", { workflow: true });
    const beforeCall = applyEventsToMessage(streaming("workflow"), [
      { kind: "text_delta", content: first.slice(0, -3) },
    ]);
    const quote = vi.fn<(message: Message) => void>();
    const view = render(viewMessage(beforeCall, { onQuote: quote }));
    expect(view.getByText("Starting.")).toBeTruthy();
    expect(view.container.textContent).not.toContain("firstAttempt");

    const awaitingCall = applyEventsToMessage(beforeCall, [
      { kind: "text_delta", content: first.slice(-3) },
    ]);
    view.rerender(viewMessage(awaitingCall));
    expect(view.container.textContent).not.toContain("firstAttempt");

    const retryOffset = first.length + retry.length;
    const completed = applyEventsToMessage(awaitingCall, [
      { ...call, toolUseId: "first", contentOffset: first.length },
      { kind: "tool_result", toolUseId: "first", content: "Failed", isError: true },
      { kind: "text_delta", content: retry },
      { ...tool("read", { path: "example.ts" }), contentOffset: retryOffset },
      {
        ...tool("subagent", { workflow: "true", options: { script: "null" } }),
        toolUseId: "retry",
        contentOffset: retryOffset,
      },
      {
        kind: "subagent_start",
        content: "",
        toolUseId: "retry",
        contentOffset: retryOffset,
        subagent: { taskId: "review", description: "Review", status: "running" },
      },
      { kind: "text_delta", content: "Finished." },
    ]);
    view.rerender(viewMessage(completed, { onQuote: quote }));
    const assertCollapsed = () => {
      expect(view.getByText("Retrying.")).toBeTruthy();
      expect(view.getByText("Finished.")).toBeTruthy();
      expect(view.container.textContent).not.toMatch(/firstAttempt|secondAttempt/);
    };
    const assertExpanded = () => {
      fireEvent.click(view.getAllByRole("button", { name: "Expand steps" })[0]);
      expect(view.container.querySelector(".event-tool_use")?.textContent).toContain(
        "firstAttempt",
      );
      expect(view.container.textContent).not.toContain("secondAttempt");
      fireEvent.click(view.getByRole("button", { name: "Expand steps" }));
      const scripts = view.container.querySelectorAll(".event-tool_use .language-js");
      expect(scripts[1].textContent).toContain("secondAttempt");
      expect(scripts[1].textContent).not.toContain("firstAttempt");
    };
    assertCollapsed();
    assertExpanded();
    view.unmount();

    const persisted = { ...completed, status: "done" as const };
    const load = vi.fn();
    const snapshot = render(
      viewMessage(
        {
          ...persisted,
          detail: "summary",
          events: persisted.events?.map((event) =>
            summarizeEvent({
              ...event,
              kind: event.kind === "subagent_start" ? "subagent_start" : "tool_use",
            }),
          ),
        },
        { onLoadDetails: load, onQuote: quote },
      ),
    );
    expect(snapshot.container.textContent).not.toMatch(/firstAttempt|secondAttempt/);
    fireEvent.click(snapshot.getByRole("button", { name: "Quote this message" }));
    expect(quote.mock.lastCall?.[0].content).toBe("Starting.\n\nRetrying.\n\nFinished.");
    fireEvent.click(snapshot.getAllByRole("button", { name: "Expand steps" })[0]);
    expect(load).toHaveBeenCalledOnce();
    expect(snapshot.container.querySelector(".event-tool_use")?.textContent).toContain(
      "firstAttempt",
    );
    fireEvent.click(snapshot.getByRole("button", { name: "Expand steps" }));
    expect(
      snapshot.container.querySelectorAll(".event-tool_use .language-js")[1].textContent,
    ).toContain("secondAttempt");
  });

  it("keeps regular and nested examples in prose and restores an unpaired workflow at settlement", () => {
    const content =
      "````md\n```js workflow\nnested example\n```\n````\n\n" +
      "```js\nordinary example\n```\n\n```js workflow\ndocumented example\n```";
    const live = streaming("docs", { content });
    const view = render(viewMessage(live));
    expect(view.getByText(/nested example/)).toBeTruthy();
    expect(view.getByText(/ordinary example/)).toBeTruthy();
    expect(view.queryByText(/documented example/)).toBeNull();
    view.rerender(viewMessage({ ...live, status: "done" }));
    expect(view.getByText(/documented example/)).toBeTruthy();
  });

  it("folds reply workflow fences for 0.91.0 subagent_workflow calls live and on summary reload while keeping file calls in prose", () => {
    const body = "Running.\n\n```js workflow\nconst v091Script = 42;\n```";
    const completed = applyEventsToMessage(streaming("wf-091"), [
      { kind: "text_delta", content: body },
      {
        ...tool("subagent_workflow", { async: true }),
        toolUseId: "wf-1",
        contentOffset: body.length,
      },
      { kind: "tool_result", toolUseId: "wf-1", content: "Started", isError: false },
      { kind: "text_delta", content: "Done." },
    ]);
    const view = render(viewMessage(completed));
    expect(view.getByText("Running.")).toBeTruthy();
    expect(view.getByText("Done.")).toBeTruthy();
    expect(view.container.textContent).not.toContain("v091Script");
    fireEvent.click(view.getByRole("button", { name: "Expand steps" }));
    expect(view.container.querySelector(".event-tool_use .language-js")?.textContent).toContain(
      "v091Script",
    );
    view.unmount();

    const summarized = render(
      viewMessage({
        ...completed,
        status: "done",
        detail: "summary",
        events: completed.events?.map((event) => summarizeEvent({ ...event, kind: "tool_use" })),
      }),
    );
    expect(summarized.container.textContent).not.toContain("v091Script");
    fireEvent.click(summarized.getByRole("button", { name: "Expand steps" }));
    expect(
      summarized.container.querySelector(".event-tool_use .language-js")?.textContent,
    ).toContain("v091Script");
    summarized.unmount();

    const fileCall = applyEventsToMessage(streaming("wf-file"), [
      { kind: "text_delta", content: body },
      {
        ...tool("subagent_workflow", { file: "./run.js" }),
        toolUseId: "wf-2",
        contentOffset: body.length,
      },
      { kind: "tool_result", toolUseId: "wf-2", content: "Started", isError: false },
    ]);
    const fileView = render(viewMessage({ ...fileCall, status: "done" }));
    expect(fileView.container.textContent).toContain("v091Script");
    fileView.unmount();

    // Summary reload strips JSON args from tool_use; file-based subagent_workflow must still stay in prose.
    const fileSummary = render(
      viewMessage({
        ...fileCall,
        status: "done",
        detail: "summary",
        events: fileCall.events?.map((event) => summarizeEvent({ ...event, kind: "tool_use" })),
      }),
    );
    expect(fileSummary.container.textContent).toContain("v091Script");
  });
});

it.each([
  ["shot.png", "Screenshot", "Screenshot.png"],
  ["shot.png", ".capture", ".capture.png"],
  ["shot.png?name=", "Screenshot", "Screenshot.png"],
  ["shot.png", "night.jpg", "night.jpg"],
  ["shot.png?name=original.png", "Screenshot", "original.png"],
])("keeps the download name for %s and %s", (file, suggestion, name) => {
  const link = imageDownloadLink("/uploads/" + file, suggestion)!;
  expect(link.download).toBe(name);
  const url = new URL(link.href, document.baseURI);
  expect(url.pathname).toBe("/uploads/shot.png");
  expect(Object.fromEntries(url.searchParams)).toEqual({ name, download: "1" });
});

describe("StepTimeline left-rail skip-to-end", () => {
  const events: StreamEvent[] = [
    ev("thinking", { content: "Checking layout." }),
    ev("tool_use", { toolName: "Read", content: "**Read** `a.ts`" }),
  ];

  function mockRect(el: Element, top: number, bottom: number) {
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      top,
      bottom,
      left: 0,
      right: 400,
      width: 400,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    });
  }

  function renderInScroller({
    nested = false,
    defaultOpen = true,
  }: { nested?: boolean; defaultOpen?: boolean } = {}) {
    const timeline = (
      <StepTimeline blocks={[{ kind: "steps", events }]} defaultOpen={defaultOpen} />
    );
    return render(
      <div className="messages">
        {nested ? (
          <NestedTraceContext.Provider value={true}>{timeline}</NestedTraceContext.Provider>
        ) : (
          timeline
        )}
      </div>,
    );
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("toggles cleanly from both .trace-header-toggle and .step-header without double-firing", () => {
    const { container } = renderInScroller({ defaultOpen: false });
    const toggle = container.querySelector<HTMLButtonElement>(
      ".step-group > .trace-header-toggle",
    )!;
    const header = container.querySelector<HTMLElement>(".step-group > .step-header")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(header);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(header);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows the sticky skip button only on an outer open StepBox scrolled mid-trace", () => {
    const observed = new Map<Element, () => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private targets: Element[] = [];
        constructor(private resized: () => void) {}
        observe(target: Element) {
          this.targets.push(target);
          observed.set(target, this.resized);
        }
        disconnect() {
          for (const target of this.targets) observed.delete(target);
        }
      },
    );
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const { container, queryByRole } = renderInScroller();
    const scroller = container.querySelector<HTMLElement>(".messages")!;
    const header = container.querySelector<HTMLElement>(".step-header")!;
    const footer = container.querySelector<HTMLElement>(".trace-collapse-footer")!;

    // At top: header visible -> hidden.
    mockRect(scroller, 0, 500);
    mockRect(header, 10, 34);
    mockRect(footer, 800, 828);
    fireEvent.scroll(scroller);
    expect(queryByRole("button", { name: "Jump to end of steps" })).toBeNull();

    // Single-update jump from below viewport straight into the middle -> visible.
    mockRect(header, 620, 644);
    mockRect(footer, 1400, 1428);
    fireEvent.scroll(scroller);
    expect(queryByRole("button", { name: "Jump to end of steps" })).toBeNull();
    mockRect(header, -100, -76);
    mockRect(footer, 800, 828);
    fireEvent.scroll(scroller);
    expect(queryByRole("button", { name: "Jump to end of steps" })).not.toBeNull();

    // Near tail: footer inside reading viewport -> hidden.
    mockRect(footer, 460, 488);
    fireEvent.scroll(scroller);
    expect(queryByRole("button", { name: "Jump to end of steps" })).toBeNull();

    // A tool fold can move the footer without changing its size or scrolling the host.
    mockRect(footer, 800, 828);
    act(() => observed.get(footer.closest(".chat-fold-body")!)?.());
    expect(queryByRole("button", { name: "Jump to end of steps" })).not.toBeNull();

    // Nested inside a subagent: never renders a competing guide rail or skip button.
    const nested = renderInScroller({ nested: true });
    const nestedScroller = nested.container.querySelector<HTMLElement>(".messages")!;
    const nestedGroup = nested.container.querySelector<HTMLElement>(".step-group")!;
    const nestedHeader = nested.container.querySelector<HTMLElement>(".step-header")!;
    const nestedFooter = nested.container.querySelector<HTMLElement>(".trace-collapse-footer")!;
    mockRect(nestedScroller, 0, 500);
    mockRect(nestedHeader, -100, -76);
    mockRect(nestedFooter, 800, 828);
    fireEvent.scroll(nestedScroller);
    expect(nestedGroup.classList.contains("step-group-nested")).toBe(true);
    expect(nestedGroup.querySelector(".step-rail-col")).toBeNull();
    expect(within(nestedGroup).queryByRole("button", { name: "Jump to end of steps" })).toBeNull();
  });

  it("smoothly glides BottomCollapse to the bottom of the reading viewport in one click, tracks dynamic layout growth, cancels on user input, respects reduced motion, and preserves BottomCollapse focus restore", () => {
    let reduced = false;
    let nextFrameId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal("matchMedia", () => ({
      get matches() {
        return reduced;
      },
      addEventListener() {},
      removeEventListener() {},
    }));
    const flushFrames = (now: number) => {
      const pending = [...frames.entries()];
      frames.clear();
      for (const [, cb] of pending) cb(now);
    };

    const { container, getByRole } = renderInScroller();
    const scroller = container.querySelector<HTMLElement>(".messages")!;
    const group = container.querySelector<HTMLElement>(".step-group")!;
    const header = container.querySelector<HTMLElement>(".step-header")!;
    const footer = container.querySelector<HTMLElement>(".trace-collapse-footer")!;
    const toggle = container.querySelector<HTMLButtonElement>(
      ".step-group > .trace-header-toggle",
    )!;
    const onPin = vi.fn();
    const slack = attachTranscriptTailSlack(scroller, scroller, onPin);
    try {
      let contentHeight = 2000;
      let footerDocTop = 1100;
      Object.defineProperty(scroller, "scrollHeight", {
        get: () => contentHeight,
        configurable: true,
      });
      Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });
      scroller.scrollTop = 200;

      mockRect(scroller, 0, 500);
      vi.spyOn(header, "getBoundingClientRect").mockImplementation(() => ({
        top: 80 - scroller.scrollTop,
        bottom: 104 - scroller.scrollTop,
        left: 0,
        right: 400,
        width: 400,
        height: 24,
        x: 0,
        y: 80 - scroller.scrollTop,
        toJSON: () => ({}),
      }));
      vi.spyOn(footer, "getBoundingClientRect").mockImplementation(() => ({
        top: footerDocTop - scroller.scrollTop,
        bottom: footerDocTop + 28 - scroller.scrollTop,
        left: 0,
        right: 400,
        width: 400,
        height: 28,
        x: 0,
        y: footerDocTop - scroller.scrollTop,
        toJSON: () => ({}),
      }));
      fireEvent.scroll(scroller);
      flushFrames(16);

      const skip = getByRole("button", { name: "Jump to end of steps" });
      fireEvent.click(skip, { detail: 1 });

      // While skipping: data-skipping disables content-visibility deferral, tail-slack is NOT created,
      // and TranscriptReader's pending motion guard stays active.
      expect(group.hasAttribute("data-skipping")).toBe(true);
      expect(scroller.hasAttribute("data-skipping")).toBe(true);
      expect(slack.pending).toBe(true);
      expect(hasTranscriptTailSlack(scroller)).toBe(false);
      expect(footer.classList.contains("landed")).toBe(false);

      // Frame 1 moves immediately (no 1-frame dead delay); simulate off-screen events
      // expanding mid-flight (footer moves down by +300px) and verify smooth re-targeting.
      flushFrames(100);
      const firstFrameTop = scroller.scrollTop;
      expect(firstFrameTop).toBeGreaterThan(200);
      expect(firstFrameTop).toBeLessThan(684);
      footerDocTop = 1400;
      contentHeight = 2300;
      flushFrames(220);
      expect(scroller.scrollTop).toBeGreaterThan(firstFrameTop);
      expect(scroller.scrollTop).toBeLessThan(984);

      // Arrival lands footer.bottom at scroller.bottom - 56 (1400 + 28 - 500 + 56 = 984),
      // clears data-skipping, releases pending motion, and highlights BottomCollapse on arrival.
      flushFrames(700);
      expect(scroller.scrollTop).toBe(984);
      expect(footer.getBoundingClientRect().bottom).toBe(444);
      expect(group.hasAttribute("data-skipping")).toBe(false);
      expect(scroller.hasAttribute("data-skipping")).toBe(false);
      expect(slack.pending).toBe(false);
      expect(footer.classList.contains("landed")).toBe(true);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(onPin).toHaveBeenCalledTimes(1);

      // Keyboard skip transfers focus once on activation; moving focus elsewhere
      // mid-glide (e.g. clicking the composer) must not have focus stolen on arrival.
      const externalInput = document.createElement("textarea");
      document.body.append(externalInput);
      try {
        footer.classList.remove("landed");
        scroller.scrollTop = 200;
        fireEvent.scroll(scroller);
        flushFrames(760);
        fireEvent.click(getByRole("button", { name: "Jump to end of steps" }), { detail: 0 });
        expect(document.activeElement).toBe(footer.querySelector("button"));
        externalInput.focus();
        expect(document.activeElement).toBe(externalInput);
        flushFrames(800);
        flushFrames(1300);
        expect(document.activeElement).toBe(externalInput);
      } finally {
        externalInput.remove();
      }

      // User wheel input cancels an in-flight glide immediately without forcing arrival.
      footer.classList.remove("landed");
      scroller.scrollTop = 200;
      fireEvent.scroll(scroller);
      flushFrames(800);
      fireEvent.click(getByRole("button", { name: "Jump to end of steps" }), { detail: 1 });
      flushFrames(900);
      flushFrames(960);
      const interruptedTop = scroller.scrollTop;
      fireEvent.wheel(scroller, { deltaY: -40 });
      flushFrames(1500);
      expect(scroller.scrollTop).toBe(interruptedTop);
      expect(group.hasAttribute("data-skipping")).toBe(false);
      expect(footer.classList.contains("landed")).toBe(false);

      // Near-tail skip clamps cleanly to maxScroll (putting BottomCollapse right above composer)
      // with zero artificial tail slack, and reduced motion lands immediately with keyboard focus.
      reduced = true;
      scroller.scrollTop = 200;
      footerDocTop = 1972;
      contentHeight = 2000; // maxScroll = 1500; rawTarget = 1972 + 28 - 500 + 28 = 1528 -> clamped 1500
      fireEvent.scroll(scroller);
      flushFrames(1600);
      fireEvent.click(getByRole("button", { name: "Jump to end of steps" }), { detail: 0 });
      expect(scroller.scrollTop).toBe(1500);
      expect(hasTranscriptTailSlack(scroller)).toBe(false);
      expect(footer.classList.contains("landed")).toBe(false);
      expect(document.activeElement).toBe(footer.querySelector("button"));

      // Existing BottomCollapse closes the group and restores focus to .trace-header-toggle.
      fireEvent.click(footer.querySelector<HTMLButtonElement>("button")!);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(toggle);
    } finally {
      slack.dispose();
    }
  });
});
