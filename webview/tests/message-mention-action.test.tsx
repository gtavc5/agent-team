import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { MessageItem } from "../src/chat/messages";
import { resetLocaleForTests, setServerLanguage } from "../src/ui/i18n";
import { agent, message } from "./helpers/fixtures";

const alice = agent("a1", { name: "Alice" });
const bob = agent("a2", { name: "Bob", isDefault: false });
const reply = message("m1", { agentId: alice.id, content: "Done" });
const mention = vi.fn();
const row = (props: Partial<ComponentProps<typeof MessageItem>> = {}) => (
  <MessageItem msg={reply} agents={[alice, bob]} onMentionAgent={mention} {...props} />
);
afterEach(() => {
  cleanup();
  resetLocaleForTests();
  mention.mockClear();
});
it("offers a localized reply to the author of a finished turn tail", () => {
  const view = render(row());
  const button = screen.getByRole("button", { name: "Reply to @Alice" });
  expect(button.getAttribute("title")).toBe("Reply to @Alice");
  expect(button.dataset.agentId).toBe(alice.id);
  expect(button.textContent).toBe("@Alice");
  expect(mention).not.toHaveBeenCalled();
  view.rerender(row({ isTurnTail: true }));
  act(() => setServerLanguage("zh-CN"));
  const localized = screen.getByRole("button", { name: "回复 @Alice" });
  expect(localized.title).toBe("回复 @Alice");
  fireEvent.click(localized);
  expect(mention).toHaveBeenCalledExactlyOnceWith(alice);
});
it.each([
  ["single recipient", { agents: [alice] }],
  ["streaming", { msg: { ...reply, status: "streaming" } }],
  ["user", { msg: { ...reply, kind: "user", agentId: null } }],
  ["intermediate row", { isTurnTail: false }],
  ["missing author", { agents: [bob, agent("other")] }],
  ["no handler", { onMentionAgent: undefined }],
] satisfies [string, Partial<ComponentProps<typeof MessageItem>>][])(
  "hides the action: %s",
  (_, fields) => {
    expect(render(row(fields)).container.querySelector(".btn-mention-agent")).toBeNull();
  },
);
