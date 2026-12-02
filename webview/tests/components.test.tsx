import { afterEach, describe, it, expect, vi } from "vitest";
import { act, render, fireEvent, within } from "@testing-library/react";
import { SubAgentItem } from "../src/App";
import type { StreamEvent, Message } from "../src/state/useServer";
import { applyEventsToMessage } from "../src/state/stream";
import { readTracePage } from "../../shared/subagent-trace";
import { MessageBoundary } from "../src/chat/messages";
import { SubagentTraceContext } from "../src/chat/subagentTrace";
import { TranscriptChoiceScope } from "../src/chat/transcriptChoices";
import { advanceTime, event, messageView, renderCreateDialog } from "./helpers/appTestKit";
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
    const scope: NonNullable<React.ContextType<typeof SubagentTraceContext>> = {
      workspaceId: "ws",
      epoch: 1,
      requestPage: ({ taskId }, window, receive) => {
        receive(readTracePage(1, trace, taskId, { ...window, limit: 1 }));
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
    expect(view.queryByText("Latest result")).toBeNull();
    expect(view.queryByText("Earlier result")).toBeNull();
    expect(button("Earlier").disabled).toBe(true);
    click("Newer");
    expect(view.getByText("Latest result")).toBeTruthy();
    expect(button("Latest").getAttribute("data-telemetry")).toBe("trace.subagent_page");
    click("Latest");
    expect(button("Latest").disabled).toBe(true);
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
    expect(view.getByText("Trace request timed out.")).toBeTruthy();
    click("Retry");
    expect(view.getByText("Loading trace…")).toBeTruthy();
    expect(request()).not.toBe(retired);
    result(retired, "Late trace");
    expect(view.queryByText("Late trace")).toBeNull();
    reply(request());
    expect(view.getByText("Trace is unavailable.")).toBeTruthy();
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

  it.each([undefined, false] as const)(
    "offers cancel on a running subagent (cancellable: %s)",
    (cancellable) => {
      const onCancel = vi.fn();
      const ev = sa({ status: "running", ...(cancellable === false ? { cancellable } : {}) });
      const { container, getByTitle } = render(<SubAgentItem ev={ev} onCancel={onCancel} />);
      if (cancellable === false) {
        expect(container.querySelector(".btn-cancel-subagent")).toBeNull();
      } else {
        fireEvent.click(getByTitle("Cancel this subagent"));
        expect(onCancel).toHaveBeenCalledWith("task-1");
        expect(container.querySelector(".subagent-details")).toBeNull();
      }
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

  function quotedReply(messageId: string, fromAvatar = "A", fields: Partial<Message> = {}) {
    return msg({
      kind: "user",
      forwardRef: { messageId, fromAgent: "Alice", fromAvatar, preview: "the answer" },
      ...fields,
    });
  }

  it("jumps to the quoted message, but never from an unresolved reference", () => {
    const onJumpToMessage = vi.fn();
    const { getByRole, getByText, queryByRole, rerender } = render(
      view(quotedReply("original"), { onJumpToMessage }),
    );
    fireEvent.click(getByRole("button", { name: /Jump to quoted message from Alice/ }));
    rerender(view(quotedReply(""), { onJumpToMessage }));
    expect(queryByRole("button", { name: /Jump to quoted message/ })).toBeNull();
    fireEvent.click(getByText("the answer"));
    expect(onJumpToMessage).toHaveBeenCalledExactlyOnceWith("original");
  });

  it("wires cancel through to the owning agent", () => {
    const onCancelSubagent = vi.fn();
    const events: StreamEvent[] = [sa({ status: "running" })];
    const { getByTitle } = render(view(msg({ events, status: "streaming" }), { onCancelSubagent }));
    fireEvent.click(getByTitle("Cancel this subagent"));
    expect(onCancelSubagent).toHaveBeenCalledWith("a1", "task-1");
  });
});

describe("CreateWorkspaceDialog", () => {
  afterEach(() => vi.useRealTimers());
  function setup(props?: Parameters<typeof renderCreateDialog>[0]) {
    const view = renderCreateDialog(props);
    const pathInput = view.getByPlaceholderText("~/workspace/...") as HTMLInputElement;
    const typePath = (value: string) => fireEvent.change(pathInput, { target: { value } });
    return { ...view, pathInput, typePath };
  }

  function withSuggestions(path = "/home/ex") {
    const view = setup();
    view.typePath(path);
    view.suggest("/home/ex", "/home/example/");
    return view;
  }

  it("shows suggestions matching the current input and completes on click", () => {
    const { pathInput, getByText } = withSuggestions();
    fireEvent.mouseDown(getByText("/home/example/"));
    expect(pathInput.value).toBe("/home/example/");
  });

  it("ignores stale suggestions for older input", () => {
    const { baseElement } = withSuggestions("/tmp/x");
    expect(baseElement.querySelector(".dir-suggest")).toBeNull();
  });

  it("names the project a folder outside every project starts, and only that", () => {
    const view = setup({ projectFolders: ["/repo/clice", "/wt/clice-x"] });
    for (const known of ["/repo/clice", "/repo/clice/src/", "/wt/clice-x"]) {
      view.typePath(known);
      expect(view.queryByLabelText("Project")).toBeNull();
    }
    view.typePath("/repo/clice2");
    const project = view.getByLabelText("Project") as HTMLInputElement;
    expect(project.placeholder).toBe("clice2");
    fireEvent.change(project, { target: { value: " Clice Two " } });
    fireEvent.click(view.getByText("Create session"));
    expect(view.onCreate).toHaveBeenCalledWith("clice2", "/repo/clice2", "local", "Clice Two");
  });

  it.each([false, true])(
    "closes suggestions only if focus stays away (quick refocus: %s)",
    (quick) => {
      vi.useFakeTimers();
      const { pathInput, baseElement } = withSuggestions();
      const suggestions = () => baseElement.querySelector(".dir-suggest");
      expect(suggestions()).not.toBeNull();
      fireEvent.blur(pathInput);
      if (quick) fireEvent.focus(pathInput); // Tapping a suggestion cancels the pending close.
      advanceTime(quick ? 300 : 200);
      if (!quick) {
        expect(suggestions()).toBeNull();
        fireEvent.focus(pathInput);
      }
      expect(suggestions()).not.toBeNull();
    },
  );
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
        rerender(view("dispatching", "a1", pending));
        expect(getByRole("status").closest(".message-starting")).toBe(row);
        expect(container.querySelector(".queued-cancel")).toBeNull();
      } else {
        expect(indicator.closest(".message-user .message-header")).not.toBeNull();
        expect(indicator.textContent?.trim()).toBe("Sending…");
      }
      rerender(view("dispatching", "a1", pending, true));
      expect(queryByRole("status")).toBeNull();
    },
  );

  it("shows the outcome-unknown alert immediately instead of a pending indicator", () => {
    const { getByRole, queryByRole, rerender } = render(view("dispatching"));
    rerender(view("outcome_unknown"));
    const alert = getByRole("alert");
    expect(alert.matches(".delivery-status.delivery-outcome-unknown")).toBe(true);
    expect(alert.textContent).toContain("Delivery outcome unknown.");
    expect(queryByRole("status")).toBeNull();
  });

  it.each(["direct", "dismiss", "confirm then steer"])("settles queue removal via %s", (action) => {
    const onCancelQueued = vi.fn();
    const props = { onCancelQueued, composerHasDraft: () => action !== "direct" };
    const { getByRole, queryByRole, rerender } = render(viewMessage(queuedMsg, props));
    const remove = "Remove from queue";
    const conflict = /replace composer draft/;
    const click = (name: string | RegExp) => fireEvent.click(getByRole("button", { name }));
    click(remove);
    const closed = () => expect(queryByRole("button", { name: conflict })).toBeNull();
    const preserved = () => {
      expect(onCancelQueued).not.toHaveBeenCalled();
      closed();
    };
    if (action === "dismiss") {
      click("Keep queued message and composer draft");
      preserved();
      click(remove);
      fireEvent.keyDown(document.querySelector(".queued-badge")!, { key: "Escape" });
      preserved();
      return;
    }
    if (action === "confirm then steer") click(conflict);
    expect(onCancelQueued).toHaveBeenCalledExactlyOnceWith(queuedMsg);
    if (action === "direct") return void closed();
    onCancelQueued.mockClear();
    rerender(viewMessage(queuedMsg, props));
    click(remove);
    rerender(viewMessage({ ...queuedMsg, steering: true }, props));
    expect(queryByRole("button", { name: remove })).toBeNull();
    preserved();
  });

  it("shows read-only steering before the agent has read a queued message", () => {
    const { container, queryByTitle } = render(
      viewMessage({ ...queuedMsg, steering: true }, { onCancelQueued: vi.fn() }),
    );
    expect(container.querySelector(".queued-badge")!.textContent).toBe("steering");
    expect(queryByTitle("Remove from queue")).toBeNull();
  });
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

describe("legacy messages without any contentOffset", () => {
  it("renders the work before the answer, as it happened", () => {
    const { container } = render(
      legacyMessage("The answer.", [
        { kind: "thinking", content: "hmm" },
        { kind: "tool_use", content: "**Read** `a`" },
      ]),
    );
    const body = container.querySelector(".message-content")!;
    const order = [...body.querySelectorAll(".step-group, p")].map((el) =>
      el.classList.contains("step-group") ? "step" : "text",
    );
    expect(order).toEqual(["step", "text"]);
  });
});

it("uses the turn's model, not the agent's current model", () => {
  const view = messageView([agent("a", { model: "claude-fable-5-1" })]);
  const { getByText, queryByText } = render(
    view(message("r", { agentId: "a", model: "claude-opus-5-5" })),
  );
  expect(getByText("opus 5.5")).toBeTruthy();
  expect(queryByText("fable 5.1")).toBeNull();
});
