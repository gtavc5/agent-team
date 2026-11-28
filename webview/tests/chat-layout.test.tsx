import { fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { FileOpenContext } from "../src/chat/fileRef";
import { MessageItem } from "../src/chat/messages";
import { agent, message } from "./helpers/fixtures";
import { advanceTime } from "./helpers/stateTestKit";

it("keeps live tool time in sync and clears it when a turn stops with the tool open", () => {
  vi.useFakeTimers();
  try {
    const author = agent("a");
    const call = {
      kind: "tool_use",
      toolName: "Cursor",
      content: "**Cursor** waiting",
      startedAt: Date.now() - 37_000,
    };
    const msg = message("m", { status: "streaming", events: [call] });
    const { container, rerender, unmount } = render(<MessageItem msg={msg} agents={[author]} />);
    const elapsed = () =>
      [".turn-footer", ".event-time"].map((s) => container.querySelector(s)?.textContent);
    expect(elapsed()).toEqual(["Cursor · 37s", undefined]);
    fireEvent.click(container.querySelector(".step-header")!);
    expect(elapsed()).toEqual(["Cursor · 37s", "37s"]);
    advanceTime(25_000);
    expect(elapsed()).toEqual(["Cursor · 1m 2s", "1m 2s"]);
    rerender(<MessageItem msg={msg} agents={[{ ...author, activity: "Bash · 40s" }]} />);
    expect(elapsed()).toEqual(["Bash · 40s", "1m 2s"]);
    const ended = { ...call, toolResult: "done", durationMs: 63_000 };
    rerender(<MessageItem msg={{ ...msg, events: [ended] }} agents={[author]} />);
    expect(elapsed()).toEqual([undefined, "1m 3s"]);
    rerender(<MessageItem msg={{ ...msg, status: "done" }} agents={[author]} />);
    expect(container.querySelector(".event-row")).not.toBeNull();
    expect(elapsed()).toEqual([undefined, undefined]);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("opens a message attachment as an isolated link, not a workspace file reference", () => {
  const openFile = vi.fn();
  const url = "/uploads/shot.png";
  const { getByRole } = render(
    <FileOpenContext.Provider value={openFile}>
      <MessageItem
        msg={message("m", { kind: "user", images: [{ name: "Screenshot", url }] })}
        agents={[]}
      />
    </FileOpenContext.Provider>,
  );
  const link = getByRole("link", { name: "Screenshot" });
  expect([
    link.getAttribute("href"),
    link.getAttribute("target"),
    link.getAttribute("rel"),
  ]).toEqual([url, "_blank", "noopener noreferrer"]);
  expect(getByRole("img", { name: "Screenshot" }).getAttribute("src")).toBe(url);
  link.addEventListener("click", (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);
  expect(openFile).not.toHaveBeenCalled();
});
