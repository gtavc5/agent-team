import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { EventItem } from "../src/chat/messages";
import { FileOpenContext } from "../src/ui/fileRef";
import type { StreamEvent } from "../../service/src/session/types";
import { summarizeEvent } from "../../service/src/workspace/summary";

const image = (path = "/tmp/one.png", over: Partial<StreamEvent> = {}): StreamEvent => ({
  kind: "tool_use",
  toolName: "ViewImage",
  toolUseId: "image-1",
  content: `**ViewImage** \`${path}\``,
  toolResult: "",
  ...over,
});

it.each([
  { path: `artifacts/${"nested/".repeat(30)}one.png`, retries: 2 },
  { path: "artifacts/one.png\nfinal.png", retries: 1 },
])("opens the whole filename only after details arrive: $path", async ({ path, retries }) => {
  const full = image(path);
  const summary = summarizeEvent(full);
  expect(summary.content).toMatch(/…$/);
  const open = vi.fn();
  const load = vi.fn();
  const row = (ev: StreamEvent, onLoadDetails?: () => void) => (
    <FileOpenContext.Provider value={open}>
      <EventItem ev={ev} onLoadDetails={onLoadDetails} />
    </FileOpenContext.Provider>
  );
  const view = render(row(summary, load));
  const truncated = view.container.querySelector(".event-summary-line code")!;
  // A disconnected send may be dropped before the details arrive.
  for (let i = 0; i < retries; i++) fireEvent.click(truncated);
  expect(load).toHaveBeenCalledTimes(retries);
  expect(open).not.toHaveBeenCalled();
  view.rerender(row(full));
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(path, { literalPath: true }));
  expect(view.container.querySelector(".event-content")).toBeNull();
});

it.each([false, true])(
  "hides successful placeholders but retains real and failed results (summary: %s)",
  (summary) => {
    const load = summary ? vi.fn() : undefined;
    const row = (ev: StreamEvent) => (
      <EventItem ev={summary ? summarizeEvent(ev) : ev} onLoadDetails={load} />
    );
    const view = render(row(image()));
    for (const toolResult of ["", "done"]) {
      view.rerender(row(image(undefined, { toolResult })));
      expect(view.queryByRole("button", { name: /^Result/ })).toBeNull();
      expect(view.container.querySelector(".event-summary-line code")?.textContent).toBe(
        "/tmp/one.png",
      );
    }
    view.unmount();
    for (const fields of [
      { toolResult: "image rendered" },
      { toolResult: "done", toolResultIsError: true },
      { toolResult: "", toolResultIsError: true },
    ]) {
      load?.mockClear();
      const result = render(row(image(undefined, fields)));
      fireEvent.click(result.getByRole("button", { name: /^Result/ }));
      if (load) expect(load).toHaveBeenCalledOnce();
      else
        expect(result.container.querySelector(".event-result")?.textContent).toContain(
          fields.toolResult,
        );
      result.unmount();
    }
  },
);

it("lets tool paths wrap at directory boundaries without changing the filename", () => {
  const path = "docs/long-name/图/one.png";
  const { container } = render(<EventItem ev={image(path)} />);
  const summary = container.querySelector(".event-summary-line code")!;
  expect(summary.textContent).toBe(path);
  expect(
    [...summary.querySelectorAll("wbr")].map((br) =>
      br.previousSibling?.textContent?.endsWith("/"),
    ),
  ).toEqual([true, true, true]);
});
