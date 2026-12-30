import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { MessageBoundary, SubAgentItem } from "../src/chat/messages";
import type { StreamEvent, Message } from "../src/domain/client";
import { readTracePage } from "../../shared/subagent-trace";
import { SubagentTraceContext } from "../src/chat/subagentTrace";
import { messageView } from "./helpers/appTestKit";
import { agent, message } from "./helpers/fixtures";

type TestTrace = NonNullable<Parameters<typeof readTracePage>[1]>;
const sa = (over: Partial<NonNullable<TestTrace[number]["subagent"]>> = {}) => ({
  kind: "subagent_start",
  content: "",
  subagent: { taskId: "task-1", description: "explore the repo", agentType: "Explore", ...over },
});

describe("SubAgentItem", () => {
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
