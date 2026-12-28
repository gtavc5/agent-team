import { fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { MdBlock } from "../../src/chat/markdown";
import type { UiDialogRequest } from "../../src/domain/client";
import { initFrame } from "../fakeSocket";
import { renderAgents } from "../helpers/agentsPanel";
import {
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { deferred } from "../helpers/deferred";
import { changesAt, directory } from "../helpers/fileFixtures";
import { agent, workspace } from "../helpers/fixtures";
import "../../src/styles.css";

const originalTheme = document.documentElement.getAttribute("data-theme");

afterEach(() => {
  cleanupSocketApp();
  if (originalTheme !== null) document.documentElement.setAttribute("data-theme", originalTheme);
});

it("lets Escape close a confirmation immediately after the Actions popover hides", async () => {
  await themedViewport(1280, 840, "light");
  const lead = agent("a", { name: "Alpha" });
  renderAgents([workspace("lead", { agents: [lead] })]);
  const trigger = button("Actions for Alpha");
  await trigger.click();
  const clear = button("Clear Alpha's context");
  await expect.element(clear).toHaveFocus();

  // The menu action calls hidePopover(). Dispatch before the browser delivers its queued toggle.
  fireEvent.click(clear.element());
  const dialog = get('[role="dialog"]');
  expect(dialog.contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await expect.poll(() => dialog.isConnected).toBe(false);
  await expect.element(trigger).toHaveFocus();
});

it("announces pending changes to screen readers", async () => {
  await themedViewport(1280, 840, "light");
  const pending = deferred<Response>();
  vi.stubGlobal("fetch", (input: string) =>
    new URL(input, "http://workbench.test/").pathname === "/api/diff"
      ? pending.promise
      : Promise.resolve(new Response(null, { status: 404 })),
  );
  mountSocketApp("lead", initFrame([workspace("lead")]));
  await button("Changes").click();
  const changes = page.getByRole("complementary", { name: "Changes", exact: true });
  await expect
    .element(changes.getByRole("status", { name: "Loading changes" }))
    .toBeInTheDocument();
  pending.resolve(Response.json(changesAt("/repo", [])));
});

it("offers a direct download for an image preview", async () => {
  await themedViewport(1280, 840, "light");
  const imageName = "preview.svg";
  const image = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>';
  vi.stubGlobal("fetch", (input: string) => {
    const url = new URL(input, "http://workbench.test/");
    const path = url.searchParams.get("path");
    if (url.pathname === "/api/file/raw" && path?.endsWith(`/${imageName}`)) {
      return Promise.resolve(new Response(image, { headers: { "Content-Type": "image/svg+xml" } }));
    }
    if (url.pathname === "/api/file" && path === ".") {
      return Promise.resolve(
        Response.json(directory("/repo", [{ name: imageName, dir: false, size: image.length }])),
      );
    }
    if (url.pathname === "/api/file" && path?.endsWith(`/${imageName}`)) {
      return Promise.resolve(Response.json({ kind: "image", path, size: image.length }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  const lead = workspace("lead");
  mountSocketApp(lead.id, initFrame([lead]));
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const files = page.getByRole("complementary", { name: "Files", exact: true });
  await files.getByText(imageName, { exact: true }).click();
  const download = files.getByRole("link", { name: "Download" });
  await expect.element(download).toHaveAttribute("download", imageName);
  expect(new URL((download.element() as HTMLAnchorElement).href).searchParams.get("download")).toBe(
    "1",
  );
});

it("retains a usable original link when the browser cannot decode a preview", async () => {
  await themedViewport(1280, 800, "light");
  const src = "data:image/png;base64,AAAA";
  render(<MdBlock>{`![Broken](${src})`}</MdBlock>);
  await expect.element(page.getByText("Broken · Preview unavailable")).toBeVisible();
  await expect.element(page.getByRole("img")).not.toBeInTheDocument();
  await button(/Broken/).click();
  const modal = page.getByRole("dialog");
  await expect.element(button("Zoom in", modal)).toBeDisabled();
  await expect.element(modal.getByRole("link", { name: "Download" })).toHaveAttribute("href", src);
});

it("shows a rejected question answer and preserves its selection", async () => {
  await themedViewport(1280, 740, "light");
  const rooms = ["lead", "other"].map((id) => workspace(id, { agents: [agent("a")] }));
  const { sock } = mountSocketApp("lead", initFrame(rooms));
  const { receive } = socketReceiver(sock);
  const dialog: UiDialogRequest = {
    requestId: "request-1",
    workspaceId: "other",
    agentId: "a",
    processGeneration: 3,
    timeoutMs: 60_000,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    method: "questions",
    title: "Choose next step",
    questions: [{ id: "step", question: "Continue?", options: [{ label: "Continue" }] }],
  };
  receive({ type: "ui_dialog_request", dialog });
  await page.getByRole("button", { name: "Open session" }).click();
  const form = page.getByRole("dialog", { name: dialog.title });
  await expect.element(form).toBeVisible();
  await form.getByRole("radio", { name: "Continue" }).click();
  await form.getByRole("button", { name: "Submit" }).click();
  const reason = "Check your answer and try again.";
  receive({ type: "ui_dialog_rejected", ...dialog, reason });
  await expect.element(form.getByRole("status")).toHaveTextContent(reason);
  await expect.element(form.getByRole("button", { name: "Submit" })).toBeEnabled();
  await expect.element(form.getByRole("radio", { name: "Continue" })).toBeChecked();
});

it("opens active workspace panels directly and launches Usage from the palette", async () => {
  await themedViewport(1280, 840, "light");
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 404 })));
  const ws = workspace("current", { agents: [agent("a")] });
  mountSocketApp(ws.id, initFrame([ws]));
  const run = async (name: RegExp) => {
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    await button("Actions").click();
    await page.getByRole("option", { name }).click();
  };
  await button("Files").click();
  await run(/Open Files/);
  await expect.element(page.getByRole("complementary", { name: "Files" })).toBeVisible();
  await run(/Open Session Context/);
  await expect.element(page.getByRole("complementary", { name: "Session context" })).toBeVisible();
  const url = "http://localhost:5173/editor";
  window.dispatchEvent(new CustomEvent("yaat:preview", { detail: url, cancelable: true }));
  const address = page.getByRole("textbox", { name: "Preview address" });
  await expect.element(address).toHaveValue(url);
  await run(/Open Terminal/);
  await expect.element(button("WebShell")).toHaveAttribute("aria-pressed", "true");
  await button("Preview").click();
  expect((address.element() as HTMLInputElement).value).toBe(url);
  await run(/Open Agents/);
  await expect.element(page.getByRole("dialog", { name: "Agents" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await run(/Usage/);
  await expect.element(page.getByRole("dialog", { name: "Usage" })).toBeVisible();
});
