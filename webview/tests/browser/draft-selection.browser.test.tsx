import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { App } from "../../src/App";
import { ServerClient } from "../../src/state/serverClient";
import { initFrame, messagePage } from "../fakeSocket";
import { agent, message, workspace } from "../helpers/fixtures";
import { button, box, get } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

it("edits a routing mention at the caret, parks marks and moves the whole draft into a new Aside", async () => {
  await themedViewport(390, 844, "light");
  const agents = [agent("a", { name: "Alpha" }), agent("b", { name: "Beta", isDefault: false })];
  const main = workspace("main", { agents });
  const client = new ServerClient({ mode: "replay" });
  client.store.setConnected(true);
  client.handleServerMessage(initFrame([main]));
  client.handleServerMessage(
    messagePage(main.id, [
      message("anchor", { agentId: "a", content: "Explanation" }),
      message("after", { agentId: "a", content: "Later\n".repeat(8), timestamp: 20 }),
    ]),
  );
  render(<App client={client} />);
  const input = get<HTMLTextAreaElement>(".chat-input");
  await page.elementLocator(input).fill("这里，尾部 @other");
  input.setSelectionRange(2, 2);
  await userEvent.keyboard("@B");
  await page.getByRole("option", { name: /Beta/ }).click();
  expect(input.value).toBe("这里@Beta ，尾部 @other");
  await button("Selection mode").click();
  await expect.element(button("Box selection")).toBeVisible();
  expect(box(get('.pick-btn-send [title="Beta"]')).width).toBe(16);
  await page.getByText("Explanation", { exact: true }).click();
  await button("Review selections (1)").click();
  await button("To Beta ▾").click();
  await page
    .getByRole("group", { name: "Recipient" })
    .getByRole("button", { name: /Alpha/ })
    .click();
  expect(input.value).toBe("这里@Alpha ，尾部 @other");
  await button("Exit selection mode").click();
  await button("Edit selections").click();
  await button("Review selections (1)").click();
  await button("Move to ▾").click();
  await button("New Aside on this message").click();
  await expect.element(button("Exit aside")).toBeVisible();
  expect(input.value).toBe("这里@Alpha ，尾部 @other");
  await expect.element(button("Edit selections")).toBeVisible();
  await expect.element(button("Voice input")).toBeVisible();
  await button("Edit selections").click();
  await expect.element(button("Review selections (1)")).toBeVisible();
  expect(get(".pick-btn-send .agent-avatar")).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Edit selections")).toBeVisible();
  await expect.element(button("Exit aside")).toBeVisible();
  await button("Exit aside").click();
  expect(input.value).toBe("");
  await expect.element(button("Edit selections")).not.toBeInTheDocument();
  client.stop();
});
