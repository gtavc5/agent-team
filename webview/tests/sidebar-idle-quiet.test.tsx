import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StreamSilence } from "../src/sidebar/StreamSilence";
import { advanceTime } from "./helpers/appTestKit";
import { agent, workspace } from "./helpers/fixtures";

const NOW = 1_800_000_000_000;
afterEach(() => {
  vi.useRealTimers();
});

it("keeps Queued until the quiet threshold, then shows the current elapsed time on focus", () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const busy = { busy: true, lastStreamAt: NOW - 119_999 };
  const view = render(
    <StreamSilence workspace={workspace("w", { queued: true, agents: [agent("a", busy)] })} />,
  );
  expect(screen.getByRole("img", { name: "Queued" }).title).toBe("Queued");
  advanceTime(1);
  expect(screen.queryByRole("img", { name: "Queued" })).toBeNull();
  const quiet = screen.getByLabelText("Quiet: No new events for 120s");
  advanceTime(30_000);
  fireEvent.focus(quiet);
  expect(screen.getByRole("tooltip").textContent).toBe("No new events for 150s");
  fireEvent.blur(quiet);
  expect(screen.queryByRole("tooltip")).toBeNull();
  view.rerender(
    <StreamSilence workspace={workspace("w", { agents: [agent("a", { busy: true })] })} />,
  );
  expect(screen.queryByText("Quiet")).toBeNull();
});
