import { setLocaleOverride } from "../src/ui/i18n";
import { readTracePage } from "../../shared/subagent-trace";
import { SubagentTraceContext } from "../src/chat/subagentTrace";
import { streamEvent as event } from "./helpers/fixtures";
import { describe, it, expect, vi } from "vitest";
import { act, render, fireEvent } from "@testing-library/react";
import { MessageBoundary, SubAgentItem } from "../src/chat/messages";
import type { StreamEvent, Message } from "../src/domain/client";
import stopped from "./fixtures/pi-stopped.json";
import { messageView } from "./helpers/appTestKit";
import { agent, message } from "./helpers/fixtures";

type TestTrace = NonNullable<Parameters<typeof readTracePage>[1]>;
const sa = (over: Partial<NonNullable<TestTrace[number]["subagent"]>> = {}) => ({
  kind: "subagent_start",
  content: "",
  subagent: { taskId: "task-1", description: "explore the repo", agentType: "Explore", ...over },
});

describe("SubAgentItem", () => {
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

  it("omits an unmeasured runtime on restored Pi cards", () => {
    const view = render(<SubAgentItem ev={stopped as StreamEvent} />);
    expect(view.getByRole("img", { name: "stopped" })).toBeTruthy();
    expect(view.queryByTitle("How long it ran")).toBeNull();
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
