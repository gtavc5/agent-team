import { cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { App } from "../../src/App";
import { ServerClient } from "../../src/state/serverClient";
import { UiBuilds, canLeavePage } from "../../src/state/uiBuilds";
import {
  button,
  emulateMotion,
  expectNoHorizontalOverflow,
  expectInViewport,
  hits,
  themes,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import "../../src/styles.css";

function Switcher({ client }: { client: ServerClient }) {
  const [current, navigate] = useState("production");
  return (
    <UiBuilds.Provider
      value={{
        current,
        navigate,
        workspace: null,
        previews: [{ id: "deadbeef", label: "Worktree", branch: "feat/" + "branch".repeat(20) }],
      }}
    >
      <App client={client} />
    </UiBuilds.Provider>
  );
}

function readable(element: Element) {
  const backgrounds: string[] = [];
  for (let el: Element | null = element; el; el = el.parentElement)
    backgrounds.unshift(getComputedStyle(el).backgroundColor);
  expect(
    paintedContrast(getComputedStyle(element).color, backgrounds, { opaque: true }),
  ).toBeGreaterThanOrEqual(4.5);
}

afterEach(async () => {
  cleanup();
  document.getElementById("root")?.remove();
  delete document.documentElement.dataset.theme;
  await emulateMotion();
});

it.each([1280, 320])(
  "keeps previews reachable and pauses auto-reload in the open popover at %i px",
  async (width) => {
    await emulateMotion("reduce");
    await themedViewport(width, 720, "light");
    const root = document.createElement("div");
    root.id = "root";
    root.style.cssText = "position: fixed; inset: 0";
    document.body.append(root);
    render(<Switcher client={new ServerClient()} />, { container: root });
    const chip = page.getByRole("button", { name: /Back to Production/ });
    expect(chip.elements()).toHaveLength(0);
    if (width < 768) await page.getByRole("button", { name: /Open workspace menu/ }).click();
    if (width < 768) expect(canLeavePage()).toBe(false);
    await page.getByRole("button", { name: /^Debug tools/ }).click();
    const trigger = button("Previews");
    await trigger.click();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    const panel = page.getByRole("region", { name: "Previews" });
    await expect.element(panel).toBeVisible();
    expect(canLeavePage()).toBe(false);
    const worktree = page.getByRole("button", { name: /Worktree/ });
    for (const theme of themes) {
      await themedViewport(width, 720, theme);
      await nextPaint();
      expectInViewport(panel.element());
      expectNoHorizontalOverflow(0, panel.element(), document.documentElement);
      for (const control of [button("Close previews"), worktree]) {
        expect(hits(control.element())).toBe(true);
        expectInViewport(control.element());
      }
      for (const el of panel.element().querySelectorAll("h2,span,small")) readable(el);
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.click();
    await worktree.click();
    await button("Close previews").click();
    if (width < 768) await page.getByRole("button", { name: /Close workspace menu/ }).click();
    await expect.poll(() => hits(chip.element())).toBe(true);
    for (const theme of themes) {
      await themedViewport(width, 720, theme);
      await nextPaint();
      expectInViewport(chip.element());
      readable(chip.element());
    }
    await expect.poll(() => canLeavePage()).toBe(true);
    root.dataset.uiBusy = "recording";
    expect(canLeavePage()).toBe(false);
    delete root.dataset.uiBusy;
    const selection = window.getSelection()!;
    selection.selectAllChildren(chip.element());
    expect(canLeavePage()).toBe(false);
    selection.removeAllRanges();
    await chip.click();
    expect(chip.elements()).toHaveLength(0);
  },
);
