import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import PerformanceNotice from "../../src/shell/PerformanceNotice";
import { Appearance } from "../../src/sidebar/Appearance";
import { storedWallpaper, transcode } from "../../src/sidebar/wallpaper";
import "../../src/styles.css";

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem("yaat-glass");
  await storedWallpaper(null);
});

it("restores the same saved wallpaper and glass after scrolling in solid mode", async () => {
  await page.viewport(390, 844);
  const canvas = document.createElement("canvas");
  const image = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)));
  const saved = await transcode(new File([image], "wallpaper.png", { type: image.type }));
  await storedWallpaper(saved);
  localStorage.setItem("yaat-glass", "airy");
  const scroller = { current: null as HTMLDivElement | null };
  const { container } = render(
    <>
      <Appearance
        sidebarOpen
        controller={{ get: () => "light", subscribe: () => () => {}, toggle: () => {} }}
      />
      <div className="chat-lane">
        <PerformanceNotice scroller={scroller} />
        <div className="messages" ref={scroller} tabIndex={-1} />
        <div className="search-stepper">
          <span>1/2</span>
          <button aria-label="Previous match" />
          <button aria-label="Next match" />
          <button aria-label="Dismiss matches" />
        </div>
      </div>
    </>,
  );
  const body = getComputedStyle(document.body);
  const glass = getComputedStyle(container.querySelector(".chat-lane")!, "::before");
  const popover = getComputedStyle(document.querySelector(".appearance-popover")!);
  await expect.poll(() => body.backgroundImage).not.toBe("none");
  const original = body.backgroundImage;
  expect(glass.backdropFilter).toContain("blur");
  expect(popover.backdropFilter).toContain("blur");
  expect(getComputedStyle(scroller.current!).maskImage).toBe("none");

  scroller.current!.focus();
  expect(document.hasFocus()).toBe(true);
  // Advance the sampling clock between real paints, without stalling Chromium.
  let now = performance.now() + 3000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  await act(async () => {
    for (let i = 0; i < 5; i++) {
      fireEvent.scroll(scroller.current!);
      now += 125;
      await new Promise(requestAnimationFrame);
    }
  });
  clock.mockRestore();
  expect(document.body.hasAttribute("data-perf-degraded")).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("Performance degraded due to lag");
  expect(body.backgroundImage).toBe("none");
  expect(getComputedStyle(document.body, "::before").content).toBe("none");
  expect(glass.backdropFilter).toBe("none");
  expect(popover.backdropFilter).toBe("none");
  expect(getComputedStyle(scroller.current!).maskImage).toBe("none");
  fireEvent.keyDown(window, { altKey: true, key: "p" });
  expect(body.backgroundImage).toBe(original);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(body.backgroundImage).toBe("none");
  for (const name of ["Restore", "Next match"]) {
    const button = screen.getByRole("button", { name });
    const { x, y, width, height } = button.getBoundingClientRect();
    expect(document.elementFromPoint(x + width / 2, y + height / 2)).toBe(button);
  }
  fireEvent.click(screen.getByRole("button", { name: "Restore" }));
  expect(document.body.hasAttribute("data-perf-degraded")).toBe(false);
  expect(screen.queryByRole("status")).toBeNull();
  expect(body.backgroundImage).toBe(original);
  expect(glass.backdropFilter).toContain("blur");
  expect(popover.backdropFilter).toContain("blur");
  expect(localStorage.getItem("yaat-glass")).toBe("airy");
  expect(await (await storedWallpaper())?.blob.arrayBuffer()).toEqual(
    await saved.blob.arrayBuffer(),
  );
});
