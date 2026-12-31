import { fireEvent, render, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { MdBlock } from "../../src/chat/markdown";
import type { UiDialogRequest } from "../../src/domain/client";
import { initFrame } from "../fakeSocket";
import { renderAgents } from "../helpers/agentsPanel";
import {
  box,
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { deferred } from "../helpers/deferred";
import { changesAt, directory } from "../helpers/fileFixtures";
import { agent, message, project, workspace } from "../helpers/fixtures";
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

const LIGHT_PORTRAIT =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#ffffff"/><circle cx="32" cy="32" r="22" fill="#4f8ef7"/></svg>',
  );

async function settleAnimations() {
  await nextPaint();
  for (const a of document.getAnimations()) {
    if (a.effect?.getComputedTiming().iterations !== Infinity) a.finish();
  }
  await nextPaint();
}

function expectCircularAvatar(el: HTMLElement, expectedPx: number) {
  const rect = box(el);
  expect(Math.round(rect.width)).toBe(expectedPx);
  expect(Math.round(rect.height)).toBe(expectedPx);
  expect(getComputedStyle(el).borderRadius).toBe("50%");
  const img = el.querySelector("img");
  if (img) expect(getComputedStyle(img).borderRadius).toBe("50%");
}

function expectNoHorizontalOverflow(el: HTMLElement) {
  expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth + 1);
}

it("renders circular upgraded avatars without clipping or overflow across desktop and mobile", async () => {
  const portraitAgent = (id: string, name: string, extra: Partial<ReturnType<typeof agent>> = {}) =>
    agent(id, { name, avatar: LIGHT_PORTRAIT, ...extra });

  const alice = portraitAgent("a1", "Alice", { isDefault: true, busy: true });
  const bob = portraitAgent("a2", "Bob", { isDefault: false, busy: true });
  const cara = portraitAgent("a3", "Cara", { isDefault: false, busy: true });
  const dave = portraitAgent("a4", "Dave", { isDefault: false, busy: true });
  const team = project("team", { name: "Team", leadWorkspaceId: "lead" });

  const lead = workspace("lead", {
    name: "Lead session",
    agents: [alice, bob, cara, dave],
    projectLink: { projectId: team.id, role: "lead" },
  });
  const worker = workspace("worker", {
    name: "Worker session",
    agents: [bob],
    hasTerminalFailure: true,
    lastResult: "failed",
    projectLink: { projectId: team.id, role: "worker" },
  });
  const groupChat = workspace("group-chat", {
    name: "Group chat",
    agents: [alice, bob, cara, dave],
  });
  const archived = workspace("old", {
    name: "Archived chat",
    agents: [cara],
    archivedAt: Date.now() - 60_000,
  });
  const aside = workspace("aside-1", {
    agents: [bob, cara],
    messagesLoaded: true,
    messages: [
      message("au1", { kind: "user", agentId: null, content: "Check sizing", timestamp: 20 }),
      message("ar1", { agentId: bob.id, content: "Looks crisp", timestamp: 21, replyTo: "au1" }),
    ],
    aside: {
      parentWorkspaceId: lead.id,
      anchorMessageId: "m2",
      anchor: { messageId: "m2", author: "Alice", content: "Agent reply" },
      advisors: {},
      turnCount: 2,
      latestPreview: "Looks crisp",
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });

  const snapshot = initFrame([lead, worker, groupChat, archived], {
    projects: [team],
    asides: [aside],
    config: {
      user: { name: "Owner", avatar: LIGHT_PORTRAIT },
      presets: [
        { name: "Alice", avatar: LIGHT_PORTRAIT, color: "#4f8ef7", model: alice.model },
        { name: "Bob", avatar: LIGHT_PORTRAIT, color: "#34a853", model: bob.model },
      ],
    },
  });

  const history = [
    message("m1", { kind: "user", agentId: null, content: "Hello team", timestamp: 10 }),
    message("m2", { agentId: alice.id, content: "Ready to review", timestamp: 11, replyTo: "m1" }),
  ];

  async function verifyAgentsAndPresetDialog(stackedPreset: boolean) {
    await page.getByRole("button", { name: "Agents and sessions" }).click();
    await expect.poll(() => get(".ap-brief-agent .agent-avatar")).toBeTruthy();
    await settleAnimations();
    expectCircularAvatar(get(".ap-brief-agent .agent-avatar"), 20);
    expectNoHorizontalOverflow(get(".agents-panel"));

    fireEvent.click(get<HTMLButtonElement>(".ap-toggle"));
    await expect.poll(() => get(".ap-agent .agent-avatar")).toBeTruthy();
    await settleAnimations();
    expectCircularAvatar(get(".ap-agent .agent-avatar"), 30);
    expectNoHorizontalOverflow(get(".agents-panel"));

    await page.getByRole("button", { name: "+ Agent" }).click();
    await expect.poll(() => get(".agent-dialog")).toBeTruthy();
    await settleAnimations();
    const dialog = get(".agent-dialog");
    expectCircularAvatar(get('.preset-item[aria-pressed="false"] .agent-avatar', dialog), 36);
    expectNoHorizontalOverflow(dialog);
    expectNoHorizontalOverflow(get(".preset-list", dialog));

    const selected = get('.preset-item[aria-pressed="true"]', dialog);
    const selectedAvatar = box(get(".agent-avatar", selected));
    const selectedRow = box(selected);
    expect(selectedAvatar.top).toBeGreaterThanOrEqual(selectedRow.top);
    expect(selectedAvatar.bottom).toBeLessThanOrEqual(selectedRow.bottom);
    if (stackedPreset) {
      expect(selectedAvatar.bottom).toBeLessThanOrEqual(box(get(".clip", selected)).top);
    }

    within(dialog).getByRole("button", { name: "Cancel" }).click();
    if (document.querySelector(".agent-popover")) {
      await page.getByRole("button", { name: "Close Agents" }).click();
    }
  }

  // Desktop light (1440x900)
  await themedViewport(1440, 900, "light");
  const { sock } = mountSocketApp(lead.id, snapshot);
  socketReceiver(sock).historyPage(lead.id, history, { hasMore: false });
  await settleAnimations();

  expectCircularAvatar(get("#msg-m1 .message-gutter .agent-avatar"), 32);
  expectCircularAvatar(get("#msg-m2 .message-gutter .agent-avatar"), 32);
  expectNoHorizontalOverflow(get(".messages"));

  const chipAvatars = [
    ...document.querySelectorAll<HTMLElement>(".agents-chip-avatars > .agent-avatar"),
  ];
  expect(chipAvatars).toHaveLength(3);
  for (const el of chipAvatars) expectCircularAvatar(el, 24);
  expect(getComputedStyle(chipAvatars[0]).maskImage).toContain("radial-gradient");

  // Sidebar activity stack, Needs you, and Archive
  const chatRow = [...document.querySelectorAll<HTMLElement>(".task-item")].find(
    (item) => item.querySelector(".task-name-text .clip")?.textContent === "Group chat",
  )!;
  const stackTrigger = get(".activity-trigger", chatRow);
  const stackAvatars = stackTrigger.querySelectorAll<HTMLElement>(".agent-avatar");
  expect(stackAvatars).toHaveLength(3);
  for (const avatar of stackAvatars) expectCircularAvatar(avatar, 16);
  fireEvent.click(stackTrigger);
  await settleAnimations();
  await button("Show 1 more").click();
  await expect
    .poll(() => document.querySelectorAll(".activity-popover .activity-agent .agent-avatar").length)
    .toBe(4);
  expectCircularAvatar(get(".activity-popover .activity-agent .agent-avatar"), 24);
  fireEvent.click(stackTrigger);

  expectCircularAvatar(get(".needs-trigger .agent-avatar"), 22);
  await button("Needs you").click();
  await settleAnimations();
  expectCircularAvatar(get(".needs-popover .needs-row .agent-avatar"), 26);
  await button("Needs you").click();

  await page.getByRole("button", { name: /^Archive/ }).click();
  await expect.poll(() => get(".archive-tabs")).toBeTruthy();
  await button(/^All/).click();
  await expect.poll(() => get(".archive-row .agent-avatar")).toBeTruthy();
  await settleAnimations();
  expectCircularAvatar(get(".archive-row .agent-avatar"), 22);
  await page.getByRole("button", { name: /^Archive/ }).click();

  // Aside header (24px) & expanded turn avatars (26px)
  expectCircularAvatar(get(".aside-avatars .agent-avatar"), 24);
  await page.getByRole("button", { name: "Expand" }).click();
  await settleAnimations();
  expectCircularAvatar(get(".aside-avatar-user"), 26);
  expectCircularAvatar(get(".aside-turn-agent .aside-turn-gutter .agent-avatar"), 26);

  // Composer: TargetAgentSelect, quote bar, mention picker
  const targetBtn = get(".target-select-btn");
  expectCircularAvatar(get(".agent-avatar", targetBtn), 20);
  fireEvent.click(targetBtn);
  await settleAnimations();
  expectCircularAvatar(get(".target-select-option .agent-avatar"), 22);
  fireEvent.click(targetBtn);

  fireEvent.click(get("#msg-m2 .btn-quote"));
  await settleAnimations();
  expectCircularAvatar(get(".quote-bar-agent .agent-avatar"), 18);

  const textbox = get<HTMLTextAreaElement>("textarea.chat-input");
  fireEvent.change(textbox, { target: { value: "@", selectionStart: 1 } });
  await settleAnimations();
  expectCircularAvatar(get(".mention-item .agent-avatar"), 24);
  fireEvent.change(textbox, { target: { value: "", selectionStart: 0 } });

  await verifyAgentsAndPresetDialog(false);
  expectNoHorizontalOverflow(document.documentElement);

  // Mobile dark (375x812) & ultra-narrow light (320x640, <= 360px compact target selector)
  await themedViewport(375, 812, "dark");
  await settleAnimations();
  expectCircularAvatar(get("#msg-m1 .message-gutter .agent-avatar"), 30);
  expectCircularAvatar(get("#msg-m2 .message-gutter .agent-avatar"), 30);
  expectCircularAvatar(get(".agents-chip-avatars > .agent-avatar"), 24);
  expectNoHorizontalOverflow(get(".messages"));
  expectNoHorizontalOverflow(document.documentElement);
  await verifyAgentsAndPresetDialog(true);

  await themedViewport(320, 640, "light");
  await settleAnimations();
  expectCircularAvatar(get("#msg-m2 .message-gutter .agent-avatar"), 30);
  expectNoHorizontalOverflow(get(".messages"));
  expectNoHorizontalOverflow(document.documentElement);
  const narrowTargetBtn = get(".target-select-btn");
  expectCircularAvatar(get(".agent-avatar", narrowTargetBtn), 20);
  expectNoHorizontalOverflow(narrowTargetBtn);
  expect(box(get(".target-select-caret", narrowTargetBtn)).right).toBeLessThanOrEqual(
    box(narrowTargetBtn).right + 1,
  );
});
