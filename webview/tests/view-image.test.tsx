import { fireEvent, render } from "@testing-library/react";
import { expect, it } from "vitest";
import { EventItem } from "../src/chat/messages";
import type { StreamEvent } from "../../service/src/session/types";

const image = (path = "/tmp/one.png", over: Partial<StreamEvent> = {}): StreamEvent => ({
  kind: "tool_use",
  toolName: "ViewImage",
  toolUseId: "image-1",
  content: `**ViewImage** \`${path}\``,
  toolResult: "",
  ...over,
});

it("hides successful placeholders but retains real and failed results", () => {
  const row = (ev: StreamEvent) => <EventItem ev={ev} />;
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
    const result = render(row(image(undefined, fields)));
    fireEvent.click(result.getByRole("button", { name: /^Result/ }));
    expect(result.container.querySelector(".event-result")?.textContent).toContain(
      fields.toolResult,
    );
    result.unmount();
  }
});
