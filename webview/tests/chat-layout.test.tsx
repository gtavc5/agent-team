import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { FileOpenContext } from "../src/ui/fileRef";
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
    expect(elapsed()).toEqual(["Cursor 37s", undefined]);
    fireEvent.click(container.querySelector(".step-header")!);
    expect(elapsed()).toEqual(["Cursor 37s", "37s"]);
    advanceTime(25_000);
    expect(elapsed()).toEqual(["Cursor 1m 2s", "1m 2s"]);
    rerender(<MessageItem msg={msg} agents={[{ ...author, activity: "Bash 40s" }]} />);
    expect(elapsed()).toEqual(["Bash 40s", "1m 2s"]);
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

it.each([
  [
    "/uploads/shot.png",
    "Screenshot",
    "/uploads/shot.png?download=1&name=Screenshot.png",
    "Screenshot.png",
  ],
  [
    "/uploads/shot.png",
    ".capture",
    "/uploads/shot.png?download=1&name=.capture.png",
    ".capture.png",
  ],
  [
    "/uploads/shot.png?name=",
    "Screenshot",
    "/uploads/shot.png?name=Screenshot.png&download=1",
    "Screenshot.png",
  ],
  ["/uploads/shot.png", "night.jpg", "/uploads/shot.png?download=1&name=night.jpg", "night.jpg"],
  [
    "/uploads/shot.png?name=original.png",
    "Screenshot",
    "/uploads/shot.png?name=original.png&download=1",
    "original.png",
  ],
])(
  "previews %s in a lightbox and downloads the original attachment for %s",
  (url, name, href, download) => {
    const openFile = vi.fn();
    const { getByRole } = render(
      <FileOpenContext.Provider value={openFile}>
        <MessageItem msg={message("m", { kind: "user", images: [{ name, url }] })} agents={[]} />
      </FileOpenContext.Provider>,
    );
    const trigger = getByRole("button", { name });
    expect(trigger.closest("a")).toBeNull();
    expect(getByRole("img", { name }).getAttribute("src")).toBe(url);
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name });
    const link = within(dialog).getByRole("link", { name: "Download" });
    expect([
      link.getAttribute("href"),
      link.getAttribute("download"),
      link.getAttribute("target"),
      link.getAttribute("rel"),
    ]).toEqual([href, download, null, null]);
    link.addEventListener("click", (event) => event.preventDefault(), { once: true });
    fireEvent.click(link);
    expect(openFile).not.toHaveBeenCalled();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);
