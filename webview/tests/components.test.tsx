import { Avatar } from "../src/workspace/avatar";
import { afterEach, describe, it, expect, vi } from "vitest";
import { act, render, fireEvent, within } from "@testing-library/react";
import { setLocaleOverride } from "../src/ui/i18n";
import { MessageBoundary, SubAgentItem } from "../src/chat/messages";
import { SidePanel } from "../src/panels/SidePanel";
import type { StreamEvent, Message } from "../src/domain/client";
import { applyEventsToMessage } from "../src/state/stream";
import { readTracePage } from "../../shared/subagent-trace";
import { SubagentTraceContext } from "../src/chat/subagentTrace";
import { TranscriptChoiceScope } from "../src/chat/transcriptChoices";
import * as transcriptChoices from "../src/chat/transcriptChoices";
import * as toolPresentation from "../src/chat/toolPresentation";
import { advanceTime, event, messageView } from "./helpers/appTestKit";
import { agent, message, workspace } from "./helpers/fixtures";
import { initFrame, messagePage } from "./fakeSocket";
import { stubAppSocket } from "./helpers/projectApp";
import { mountStateApp, receive } from "./helpers/stateTestKit";

type TestTrace = NonNullable<Parameters<typeof readTracePage>[1]>;
const sa = (over: Partial<NonNullable<TestTrace[number]["subagent"]>> = {}) => ({
  kind: "subagent_start",
  content: "",
  subagent: { taskId: "task-1", description: "explore the repo", agentType: "Explore", ...over },
});

describe("SubAgentItem", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it("does not copy a positional action's expanded state to an earlier trace page", () => {
    const events = ["Earlier", "Latest"].map((name) => ({
      kind: "tool_use",
      toolName: "mcp__panel__report_progress",
      content: `Progress: ${name}`,
      toolResult: `${name} result`,
    }));
    const ev = sa({ status: "completed" });
    const trace = [{ ...ev, subagent: { ...ev.subagent, events } }];
    let receiveEarlier!: () => void;
    const scope: NonNullable<React.ContextType<typeof SubagentTraceContext>> = {
      workspaceId: "ws",
      epoch: 1,
      requestPage: ({ taskId }, window, receive) => {
        const deliver = () => receive(readTracePage(1, trace, taskId, { ...window, limit: 1 }));
        if (window.direction === "before") receiveEarlier = deliver;
        else deliver();
        return () => {};
      },
    };
    const view = render(
      <TranscriptChoiceScope id="reply" choices={new Map()}>
        <SubagentTraceContext value={scope}>
          <SubAgentItem ev={ev} messageId="reply" />
        </SubagentTraceContext>
      </TranscriptChoiceScope>,
    );
    const button = (name: string | RegExp) =>
      view.getByRole("button", { name }) as HTMLButtonElement;
    const click = (name: string | RegExp) => fireEvent.click(button(name));
    click(/Expand subagent/);
    click("more");
    expect(view.getByText("Latest result")).toBeTruthy();
    click("Earlier");
    expect(button("Earlier").getAttribute("aria-busy")).toBe("true");
    expect(view.getByText("Latest result")).toBeTruthy();
    act(receiveEarlier);
    expect(button("Earlier").hasAttribute("aria-busy")).toBe(false);
    expect(view.queryByText("Latest result")).toBeNull();
    expect(view.queryByText("Earlier result")).toBeNull();
    expect(button("Earlier").disabled).toBe(true);
    click("Newer");
    expect(view.getByText("Latest result")).toBeTruthy();
    expect(button("Latest").getAttribute("data-telemetry")).toBe("trace.subagent_page");
    click("Latest");
    expect(button("Latest").disabled).toBe(true);
  });

  it("translates an already expanded omitted trace row without requesting it again", () => {
    const ev = sa({ status: "completed" });
    const page = readTracePage(
      1,
      [sa({ events: [event("notice", { content: "original" })] })],
      "task-1",
      {},
    );
    const requestPage = vi.fn<
      NonNullable<React.ContextType<typeof SubagentTraceContext>>["requestPage"]
    >((_, __, receive) => {
      receive({ ...page, events: [{ kind: "omitted", content: "", truncated: true }] });
      return () => {};
    });
    const view = render(
      <SubagentTraceContext value={{ workspaceId: "ws", epoch: 1, requestPage }}>
        <SubAgentItem ev={ev} messageId="reply" />
      </SubagentTraceContext>,
    );
    fireEvent.click(view.getByRole("button", { name: /Expand subagent/ }));
    expect(view.getByText("Step shortened to fit this page.")).toBeTruthy();
    try {
      act(() => setLocaleOverride("zh-CN"));
      expect(view.getByText("步骤已缩短以适应当前页面。")).toBeTruthy();
      expect(requestPage).toHaveBeenCalledOnce();
    } finally {
      act(() => setLocaleOverride(null));
    }
  });
  it("ignores a timed-out Pi trace and keeps Retry scoped to its open card", () => {
    stubAppSocket();
    vi.useFakeTimers();
    const ev = sa({ status: "completed" });
    const { view, sock } = mountStateApp(initFrame([workspace("w")]));
    receive(sock, messagePage("w", [message("reply", { events: [ev] })]));
    const click = (name: string | RegExp) => fireEvent.click(view.getByRole("button", { name }));
    const request = () =>
      sock
        .frames()
        .reverse()
        .find((frame) => frame.type === "load_subagent_trace")!.requestId as number;
    const reply = (id: number, ...events: StreamEvent[]) =>
      receive(sock, readTracePage(id, events, "task-1", {}));
    const result = (id: number, content: string) =>
      reply(id, sa({ events: [event("text", { content })] }));
    click(/Expand subagent/);
    const retired = request();
    advanceTime(5000);
    expect(view.getByText("Request timed out.")).toBeTruthy();
    click("Retry");
    expect(view.getByText("Loading…")).toBeTruthy();
    expect(request()).not.toBe(retired);
    result(retired, "Late trace");
    expect(view.queryByText("Late trace")).toBeNull();
    reply(request());
    expect(view.getByText("Details unavailable.")).toBeTruthy();
    click("Retry");
    result(request(), "Recovered trace");
    expect(view.getByText("Recovered trace")).toBeTruthy();
    act(() => sock.drop());
    expect(view.getByText("Offline. Waiting to reconnect…")).toBeTruthy();
  });

  it("keeps inner and outer refresh results at their distinct trace paths", () => {
    vi.useFakeTimers();
    const ev = sa({ status: "completed" });
    const pending: { path: string[]; answer: (events: StreamEvent[]) => void }[] = [];
    const scope: NonNullable<React.ContextType<typeof SubagentTraceContext>> = {
      workspaceId: "ws",
      epoch: 1,
      requestPage: ({ taskId }, window, receive) => {
        pending.push({
          path: [...(window.path ?? [])],
          answer: (events) => receive(readTracePage(1, events, taskId, window)),
        });
        return () => {};
      },
    };
    const view = (revision: number) => (
      <SubagentTraceContext value={scope}>
        <SubAgentItem
          ev={{ ...ev, subagent: { ...ev.subagent, transcriptRevision: revision } }}
          messageId="reply"
        />
      </SubagentTraceContext>
    );
    const trace = (n: number) => [
      sa({
        events: [
          event("text", { content: `Outer ${n}` }),
          sa({
            taskId: "inner",
            description: "Inner",
            events: [event("text", { content: `Inner ${n}` })],
          }),
        ],
      }),
    ];
    const dom = render(view(1));
    fireEvent.click(dom.getByRole("button", { name: /Expand subagent: explore/ }));
    act(() => pending[0].answer(trace(1)));
    const toggle = dom.getByRole("button", { name: "Expand subagent: Inner" });
    const card = within(toggle.closest<HTMLElement>(".subagent-item")!);
    fireEvent.click(toggle);
    expect(pending.map(({ path }) => path)).toEqual([[], ["inner"]]);
    act(() => pending[1].answer(trace(1)));
    expect(card.getByText("Inner 1")).toBeTruthy();
    dom.rerender(view(2));
    advanceTime(400);
    const refreshes = pending.slice(2).sort((a, b) => b.path.length - a.path.length);
    expect(refreshes.map(({ path }) => path)).toEqual([["inner"], []]);
    act(() => refreshes.forEach(({ answer }) => answer(trace(2))));
    expect(card.getByText("Inner 2")).toBeTruthy();
    expect(card.queryByText("Outer 2")).toBeNull();
    expect(dom.getByText("Outer 2")).toBeTruthy();
  });

  it.each([
    ["queued", "Starting…"],
    ["running", "Working…"],
    ["completed", "No steps recorded."],
  ] as const)("shows empty %s details without offering an unsupported cancel", (status, copy) => {
    const base = sa({ status, events: [] });
    const ev = { ...base, subagent: { ...base.subagent, cancellable: false } };
    const view = render(
      <SubagentTraceContext
        value={{
          workspaceId: "ws",
          epoch: 1,
          requestPage: ({ taskId }, window, receive) => {
            receive(readTracePage(1, [ev], taskId, window));
            return () => {};
          },
        }}
      >
        <SubAgentItem
          ev={ev}
          messageId="reply"
          onCancel={() => {
            throw new Error("Unsupported");
          }}
        />
      </SubagentTraceContext>,
    );
    fireEvent.click(view.getByRole("button", { name: /Expand subagent/ }));
    expect(view.queryByRole("button", { name: /Cancel/ })).toBeNull();
    expect(view.getByText(copy)).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/trace/i);
  });

  it.each([
    ["antigravity-acp/claude-opus-5-5-high", "high", "opus 5.5", "high", 1],
    ["claude-opus-5-5-high", "high", "opus 5.5", "high", 1],
    ["antigravity-acp/claude-sonnet-5-5-medium", undefined, "sonnet 5.5", "medium", 1],
    ["kimi-coding/k3.1-pro-highspeed", "high", "k3.1 pro highspeed", "high", 2],
  ] as const)(
    "renders normalized model and effort for %s (%s)",
    (model, effort, expectedModel, expectedEffort, effortMatches) => {
      const ev: StreamEvent = {
        kind: "subagent_start",
        content: "",
        subagent: {
          taskId: "task-1",
          description: "explore the repo",
          agentType: "Explore",
          status: "completed",
          model,
          ...(effort !== undefined ? { effort } : {}),
        },
      };
      const view = render(<SubAgentItem ev={ev} messageId="reply" />);
      expect(view.getByText(expectedModel)).toBeTruthy();
      expect(view.getByText(expectedEffort)).toBeTruthy();
      expect(
        (view.container.textContent ?? "").match(new RegExp(expectedEffort, "gi")),
      ).toHaveLength(effortMatches);
    },
  );
});

it("lets a failed transcript row receive programmatic jump focus", () => {
  using _log = vi.spyOn(console, "error").mockImplementation(() => {});
  function Broken(): never {
    throw new Error("failed transcript row");
  }
  render(
    <MessageBoundary messageId="broken">
      <Broken />
    </MessageBoundary>,
  );
  document.getElementById("msg-broken")!.focus();
  expect(document.activeElement?.id).toBe("msg-broken");
});

describe("MessageItem", () => {
  const view = messageView([agent("a1", { name: "Alice", model: "claude-fable-5", avatar: "🤖" })]);
  const msg = (over: Partial<Message>) => message("m1", { agentId: "a1", timestamp: 0, ...over });

  it("places delayed thinking before the answer without moving a following tool", () => {
    const streamed = applyEventsToMessage(msg({ status: "streaming" }), [
      { kind: "text_delta", content: "Answer" },
      {
        kind: "tool_use",
        content: "**Read** `a.ts`",
        toolName: "Read",
        toolUseId: "call-1",
        contentOffset: 6,
      },
      { kind: "thinking", content: "plan", contentOffset: 0, durationMs: 1_000 },
    ]);
    const { container } = render(view({ ...streamed, status: "done" }));
    const text = container.querySelector(".message-content")!.textContent;
    expect(text).toMatch(/1 thinking.*Answer.*1 tool call/s);
  });

  it("updates only the live step on thinking deltas and reuses its slot on settlement", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      using scopes = vi.spyOn(transcriptChoices, "TranscriptChoiceScope");
      using chips = vi.spyOn(toolPresentation, "chipClassFor");
      const onLoadDetails = vi.fn();
      let streamed = applyEventsToMessage(
        msg({
          status: "streaming",
          events: [
            event("thinking", { content: "First thought" }),
            event("tool_use", { toolName: "Read", content: "**Read** `a.ts`" }),
          ],
        }),
        [event("thinking_delta", { content: "Live thought" })],
      );
      const dom = render(view(streamed, { onLoadDetails }));
      fireEvent.click(dom.getByRole("button", { name: "Expand steps" }));
      const rows = () => Array.from(dom.container.querySelectorAll(".events-list > .event"));
      const [first, second, live] = rows();
      expect(first.textContent).toContain("First thought");
      expect(second.textContent).toContain("a.ts");
      expect(live.textContent).toBe("Live thought");

      for (const content of [" grows", " again"]) {
        scopes.mockClear();
        chips.mockClear();
        streamed = applyEventsToMessage(streamed, [event("thinking_delta", { content })]);
        dom.rerender(view(streamed, { onLoadDetails }));
        advanceTime(100);
        expect(live.textContent).toBe(streamed.liveThinking);
        expect(rows()[0]).toBe(first);
        expect(rows()[1]).toBe(second);
        expect(rows()[2]).toBe(live);
        expect(
          scopes.mock.calls.map(([{ id }]) => id).filter((id) => id.startsWith("step:")),
        ).toEqual(["step:2"]);
        expect(chips.mock.calls.some(([name]) => name === "Read")).toBe(false);
      }

      streamed = applyEventsToMessage(streamed, [
        event("thinking", { content: "Live thought grows again" }),
      ]);
      dom.rerender(view(streamed, { onLoadDetails }));
      expect(rows()[2]).toBe(live);
      expect(live.classList.contains("live-thinking")).toBe(false);
      expect(live.textContent).toContain("Live thought grows again");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("MessageItem delivery state", () => {
  const viewMessage = messageView([
    agent("a1", { name: "Alice", model: "m", effort: "high", fast: true }),
  ]);
  const queuedMsg = message("mq", {
    kind: "user",
    agentId: null,
    content: "do this next",
    timestamp: 0,
    status: "queued",
    queuedFor: "a1",
  });

  const view = (
    status: Message["status"],
    queuedFor = "a1",
    pendingDelivery?: Message["pendingDelivery"],
    hasReply = false,
  ) => viewMessage({ ...queuedMsg, status, queuedFor, pendingDelivery }, { hasReply });

  it.each(["starting", "sending"] as const)(
    "shows delivery status only between reveal and reply (%s)",
    (pending) => {
      const cold = pending === "starting";
      const status = cold ? "starting" : "dispatching";
      const { container, getByRole, queryByRole, rerender } = render(view(status));
      expect(queryByRole("status")).toBeNull();
      rerender(view(status, "a1", pending));
      const indicator = getByRole("status");
      if (cold) {
        const row = indicator.closest(".message-starting");
        expect(row?.textContent).toContain("Alice");
        expect(row?.querySelector(".message-header .message-effort")?.textContent).toBe("· high");
        expect(indicator.closest(".message-starting .message-status")).not.toBeNull();
        expect(row?.querySelector(".message-status")?.textContent).not.toContain("effort");
        rerender(view("dispatching", "a1", pending));
        expect(getByRole("status").closest(".message-starting")).toBe(row);
        expect(container.querySelector(".queued-cancel")).toBeNull();
      } else {
        expect(indicator.closest(".message-user .message-status")).not.toBeNull();
        expect(indicator.textContent?.trim()).toBe("Sending…");
      }
      rerender(view("dispatching", "a1", pending, true));
      expect(queryByRole("status")).toBeNull();
    },
  );

  it("keeps delivery uncertainty attached to its sender", () => {
    const { container, getByRole, rerender } = render(view("outcome_unknown"));
    expect(container.querySelector(".delivery-inline-slot")?.textContent).toBe("Unconfirmed");
    expect(getByRole("status").textContent).toContain("Check for a reply");
    rerender(
      viewMessage({
        ...queuedMsg,
        status: "outcome_unknown",
        from: { workspaceId: "worker", name: "Worker", role: "worker" },
      }),
    );
    expect(getByRole("status").textContent).toBe(
      "The agent may have received this report. It will not be sent again automatically.",
    );
  });
});

it("hides the legacy generated delivery banner on restored histories", () => {
  const content =
    "⚠ Delivery outcome unknown for message report-123. Verify it before retrying; it will not be resent automatically.";
  const view = messageView([]);
  const restored = render(view(message("legacy", { kind: "system", content })));
  expect(restored.container.textContent).toBe("");
  restored.rerender(view(message("quoted", { kind: "user", content })));
  expect(restored.container.textContent).toContain(content);
});

const legacyMessage = (content: string, events: StreamEvent[]) =>
  messageView([agent("a1", { name: "A", model: "m", avatar: "x", color: "#fff" })])(
    message("m", { agentId: "a1", timestamp: 0, content, events }),
  );

describe("MessageItem subagent lifecycle placement", () => {
  it("keeps terminal events with their start even without an offset", () => {
    const events = [
      event("subagent_start", {
        contentOffset: 0,
        subagent: { taskId: "t", description: "search", agentType: "Explore", status: "running" },
      }),
      event("subagent_done", { subagent: { taskId: "t", description: "", status: "completed" } }),
    ];
    const { container } = render(legacyMessage("Delegating.", events));
    const items = container.querySelectorAll(".subagent-item");
    expect(items).toHaveLength(1);
    expect(items[0].className).toContain("subagent-completed");
    expect(items[0].querySelector(".subagent-desc")!.textContent).toBe("search");
  });
});

describe("live tool output and subagent preview", () => {
  it("shows live output on a running tool call and transitions to final result", () => {
    const view = messageView([agent("a1", { name: "A", model: "m", avatar: "x", color: "#fff" })]);
    const runningEv = event("tool_use", {
      toolName: "Bash",
      toolUseId: "cmd_1",
      content: "**Bash**\n```bash\nsleep 10\n```",
      liveOutput: "step 1\n",
      startedAt: Date.now() - 1000,
    });
    const dom = render(
      view(message("m1", { agentId: "a1", status: "streaming", events: [runningEv] })),
    );
    fireEvent.click(dom.getByRole("button", { name: "Expand steps" }));
    const toggle = dom.getByRole("button", { name: /Live output \(7 chars, live\)/ });
    fireEvent.click(toggle);
    expect(dom.getByText("step 1")).toBeTruthy();

    dom.rerender(
      view(
        message("m1", {
          agentId: "a1",
          status: "done",
          events: [
            { ...runningEv, liveOutput: undefined, toolResult: "finished", durationMs: 500 },
          ],
        }),
      ),
    );
    expect(dom.getByRole("button", { name: /Hide result \(8 chars\)/ })).toBeTruthy();
    expect(dom.getByText("finished")).toBeTruthy();
  });

  it("renders running subagent liveText and child tool liveOutput from trace pages", () => {
    const ev = sa({
      status: "running",
      liveText: "Scanning files…",
      events: [
        event("tool_use", {
          toolName: "Bash",
          toolUseId: "child_cmd",
          content: "**Bash**\n```bash\nls\n```",
          liveOutput: "fileA\n",
        }),
      ],
    });
    const view = render(
      <SubagentTraceContext
        value={{
          workspaceId: "ws",
          epoch: 1,
          requestPage: ({ taskId }, window, receive) => {
            receive(readTracePage(1, [ev], taskId, window));
            return () => {};
          },
        }}
      >
        <SubAgentItem ev={ev} messageId="reply" />
      </SubagentTraceContext>,
    );
    fireEvent.click(view.getByRole("button", { name: /Expand subagent/ }));
    expect(view.getByText("Scanning files…")).toBeTruthy();
    expect(view.queryByText("Working…")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /Live output \(6 chars, live\)/ }));
    expect(view.getByText("fileA")).toBeTruthy();
  });
});

it("shows a monogram after an image error and retries when the avatar changes", () => {
  const avatar = (src: string) => <Avatar avatar={src} name="Alice" color="blue" />;
  const view = render(avatar("avatars/a.jpg"));
  fireEvent.error(view.getByRole("img"));
  expect(view.queryByRole("img")).toBeNull();
  expect(view.getByText("A")).toBeTruthy();
  view.rerender(avatar("avatars/b.jpg"));
  expect(view.getByRole("img").getAttribute("src")).toBe("avatars/b.jpg");
});

describe("SidePanel resize motion suppression", () => {
  const pointerEvent = (type: string, pointerId: number, extra: MouseEventInit = {}) => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...extra });
    Object.defineProperty(ev, "pointerId", { value: pointerId });
    return ev;
  };

  it("suppresses motion during a primary resize drag and isolates secondary pointers", () => {
    const panelProps = (maximized: boolean) => ({
      title: "Files",
      maximized,
      width: null,
      onMaximize: () => {},
      onClose: () => {},
      onWidth: () => {},
    });
    const view = render(
      <SidePanel {...panelProps(false)}>
        <div>body</div>
      </SidePanel>,
    );
    const handle = view.container.querySelector(".side-panel-resize")!;
    fireEvent(handle, pointerEvent("pointerdown", 1, { button: 2, clientX: 300, clientY: 100 }));
    expect(document.body.hasAttribute("data-motion-off")).toBe(false);

    // Multitouch: a second finger pressing and lifting must not end finger 1's hold.
    fireEvent(handle, pointerEvent("pointerdown", 1, { button: 0, clientX: 300, clientY: 100 }));
    expect(document.body.hasAttribute("data-motion-off")).toBe(true);
    fireEvent(handle, pointerEvent("pointerdown", 2, { button: 0, clientX: 302, clientY: 100 }));
    fireEvent(handle, pointerEvent("pointerup", 2, { button: 0 }));
    expect(document.body.hasAttribute("data-motion-off")).toBe(true);
    fireEvent(handle, pointerEvent("pointerup", 1, { button: 0 }));
    expect(document.body.hasAttribute("data-motion-off")).toBe(false);

    // Window blur clears both motion suppression and active drag so the next drag works.
    fireEvent(handle, pointerEvent("pointerdown", 3, { button: 0, clientX: 300, clientY: 100 }));
    expect(document.body.hasAttribute("data-motion-off")).toBe(true);
    window.dispatchEvent(new Event("blur"));
    expect(document.body.hasAttribute("data-motion-off")).toBe(false);

    fireEvent(handle, pointerEvent("pointerdown", 4, { button: 0, clientX: 300, clientY: 100 }));
    expect(document.body.hasAttribute("data-motion-off")).toBe(true);
    view.rerender(
      <SidePanel {...panelProps(true)}>
        <div>body</div>
      </SidePanel>,
    );
    expect(document.body.hasAttribute("data-motion-off")).toBe(false);
    view.unmount();
  });
});
