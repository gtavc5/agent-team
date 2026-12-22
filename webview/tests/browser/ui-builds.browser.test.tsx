import { cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { App } from "../../src/App";
import { ServerClient } from "../../src/state/serverClient";
import { UiBuilds, canLeavePage } from "../../src/state/uiBuilds";
import { button } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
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

afterEach(() => {
  cleanup();
  document.getElementById("root")?.remove();
  delete document.documentElement.dataset.theme;
});

it("switches UI previews and pauses auto-reload while the popover, busy state, or selection is active", async () => {
  await themedViewport(1280, 720, "light");
  const root = document.createElement("div");
  root.id = "root";
  root.style.cssText = "position: fixed; inset: 0";
  document.body.append(root);
  render(<Switcher client={new ServerClient()} />, { container: root });

  const chip = page.getByRole("button", { name: /Back to Production/ });
  expect(chip.elements()).toHaveLength(0);

  await page.getByRole("button", { name: /^Debug tools/ }).click();
  const trigger = button("Previews");
  await trigger.click();
  await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  const panel = page.getByRole("region", { name: "Previews" });
  await expect.element(panel).toBeVisible();
  expect(canLeavePage()).toBe(false);

  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

  await trigger.click();
  await page.getByRole("button", { name: /Worktree/ }).click();
  await button("Close previews").click();
  await expect.element(chip).toBeVisible();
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
});
