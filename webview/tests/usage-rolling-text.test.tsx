import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RollingText } from "../src/ui/RollingText";

const decorativeReel = (root: HTMLElement) => root.querySelector('[aria-hidden="true"]');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("RollingText restarts its decorative reel for rapid changes, then leaves one copyable value", () => {
  vi.useFakeTimers();
  const { container, rerender } = render(<RollingText value="$25.18" />);
  expect(decorativeReel(container)).toBeNull();

  rerender(<RollingText value="$31.02" />);
  const firstReel = decorativeReel(container);
  expect(firstReel).not.toBeNull();
  expect(screen.getByText("$31.02")).toBeTruthy();

  rerender(<RollingText value="$25.18" />);
  expect(firstReel?.isConnected).toBe(false);
  expect(decorativeReel(container)).not.toBeNull();
  expect(screen.getByText("$25.18")).toBeTruthy();

  act(() => {
    vi.runOnlyPendingTimers();
  });
  expect(decorativeReel(container)).toBeNull();
  const text = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  expect(text.nextNode()?.textContent).toBe("$25.18");
  expect(text.nextNode()).toBeNull();
});

it("RollingText discards an in-flight reel when reduced motion turns on and does not replay it", () => {
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => motion);
  const { container, rerender } = render(<RollingText value="47%" />);
  rerender(<RollingText value="49%" />);
  expect(decorativeReel(container)).not.toBeNull();

  act(() => {
    motion.matches = true;
    motion.dispatchEvent(new Event("change"));
  });
  expect(decorativeReel(container)).toBeNull();
  expect(container.textContent).toBe("49%");

  rerender(<RollingText value="52%" />);
  expect(container.textContent).toBe("52%");
  expect(decorativeReel(container)).toBeNull();

  act(() => {
    motion.matches = false;
    motion.dispatchEvent(new Event("change"));
  });
  expect(decorativeReel(container)).toBeNull();
});
