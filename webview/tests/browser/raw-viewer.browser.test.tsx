import { fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { MdBlock } from "../../src/chat/markdown";
import { MessageItem } from "../../src/chat/messages";
import { initFrame } from "../fakeSocket";
import {
  box,
  button,
  centerY,
  cleanupSocketApp,
  emulateMotion,
  emulateTouch,
  expectNoHorizontalOverflow,
  expectTouchCorners,
  get,
  mountSocketApp,
  socketReceiver,
  styleOf,
  tapCenter,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import { changesAt, jsonReply } from "../helpers/fileFixtures";
import { agent, message, workspace } from "../helpers/fixtures";
import { stubHealth } from "../helpers/sidebar";
import "../../src/styles.css";

const room = workspace("raw-viewer", { agents: [agent("a")] });
const formattedNeedle = "FORMATTED_INCIDENT_END";
const formattedJson = (lines: number) =>
  JSON.stringify(
    Array.from({ length: lines - 2 }, (_, i) =>
      i === 29_998 ? formattedNeedle : `${String(i).padStart(5, "0")}:abcdefghijklmnop`,
    ),
    null,
    2,
  );
const excerptJson = formattedJson(1050);
const excerptButton = () => get<HTMLButtonElement>(".raw-excerpt-btn");
const rawPanel = () => page.getByRole("complementary", { name: "Message text", exact: true });
const changesPanel = () => get('.side-panel[aria-label="Changes"]');

let touch = false;
afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  cleanupSocketApp();
  if (touch) await emulateTouch(false);
  touch = false;
  await emulateMotion();
});

function bootMessage(json: string, extra: ReturnType<typeof message>[] = []) {
  const { sock } = mountSocketApp(room.id, initFrame([room, workspace("Other room")]));
  socketReceiver(sock).historyPage(
    room.id,
    [
      message("incident", {
        kind: "user",
        agentId: null,
        content: `Inspect this JSON payload.\n\n\`\`\`json\n${json}\n\`\`\``,
      }),
      ...extra,
    ],
    { hasMore: false },
  );
}

async function dragPanelEdge(panel: Element, dx: number) {
  const edge = box(get(".side-panel-resize", panel));
  const frame = box(window.frameElement!);
  const point = (offset: number) => ({
    x: frame.left + ((edge.left + edge.width / 2 + offset) * frame.width) / innerWidth,
    y: frame.top + (centerY(edge) * frame.height) / innerHeight,
  });
  const session = cdp();
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    ...point(0),
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  try {
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...point(dx),
      buttons: 1,
    });
  } finally {
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...point(dx),
      button: "left",
      clickCount: 1,
    });
  }
}

async function openToPaint() {
  const start = performance.now();
  fireEvent.click(excerptButton());
  await nextPaint();
  return performance.now() - start;
}

function expectFindInRaw(needle: string) {
  const view = get(".raw-text-view", rawPanel().element());
  expect(view.scrollTop).toBe(0);
  expect((window as typeof window & { find(text: string): boolean }).find(needle)).toBe(true);
  const selection = window.getSelection()!;
  expect(selection.toString()).toBe(needle);
  expect(view.contains(selection.anchorNode) && view.contains(selection.focusNode)).toBe(true);
  selection.removeAllRanges();
}

it.each([
  { dock: "1", layout: "docked" },
  { dock: "0", layout: "floating" },
])("keeps $layout Changes and the transcript intact under Message text", async ({ dock }) => {
  await themedViewport(1280, 800, "light");
  await emulateMotion("reduce");
  localStorage.setItem("panelDock", dock);
  localStorage.setItem("filesPanelWidth", "380");
  const changes = changesAt(
    room.cwd,
    Array.from({ length: 96 }, (_, i) => ({
      path: `src/file-${String(i).padStart(2, "0")}.ts`,
      status: "modified",
      added: 1,
      removed: 0,
    })),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) =>
      jsonReply(
        new URL(input, "http://raw-viewer.test/").pathname === "/api/diff"
          ? changes
          : { issues: [] },
      ),
    ),
  );
  bootMessage(excerptJson);

  await button("Changes").click();
  await expect
    .element(
      page
        .getByRole("complementary", { name: "Changes", exact: true })
        .getByText("96 files", { exact: true }),
    )
    .toBeVisible();
  const panel = changesPanel();
  const transcript = get(".messages");
  const overlapsChat = box(panel).left < box(transcript).right - 1;
  expect(overlapsChat).toBe(dock === "0");
  const list = get(".fp-body", panel);
  list.scrollTop = 180;
  const scrollTop = list.scrollTop;
  const width = transcript.clientWidth;
  const expectUnchanged = () => {
    expect(get(".messages").clientWidth).toBe(width);
    expect(get(".fp-body", changesPanel()).scrollTop).toBe(scrollTop);
    expect(localStorage.getItem("filesPanelWidth")).toBe("380");
    expect(localStorage.getItem("panelDock")).toBe(dock);
  };

  const opener = page.elementLocator(excerptButton());
  await opener.click();
  const raw = rawPanel();
  await expect.element(raw).toHaveFocus();
  expect(raw.element().querySelector(".side-panel-pin")).toBeNull();
  expect(panel.inert).toBe(true);
  expectUnchanged();

  const rawWidth = box(raw.element()).width;
  await dragPanelEdge(raw.element(), -2);
  await expect.poll(() => box(raw.element()).width).toBeGreaterThan(rawWidth);
  expectUnchanged();
  await button("Maximise over the chat", raw).click();
  await expect.poll(() => box(raw.element()).width).toBeGreaterThan(rawWidth);
  expectUnchanged();
  await button("Back beside the chat", raw).click();
  await expect.element(button("Maximise over the chat", raw)).toBeVisible();
  expectUnchanged();

  await userEvent.keyboard("{Escape}");
  await expect.element(raw).not.toBeInTheDocument();
  expect(panel.inert).toBe(false);
  expectUnchanged();
  await expect.element(opener).toHaveFocus();
  if (dock === "0") return;
  await opener.click();
  await button("Changes").click();
  await expect.element(raw).not.toBeInTheDocument();
  expectUnchanged();
  await opener.click();
  await button("Files").click();
  await expect.element(raw).not.toBeInTheDocument();
  await expect.element(page.getByRole("complementary", { name: "Files" })).toBeVisible();
  await opener.click();
  await page.getByText("Other room", { exact: true }).click();
  await expect.element(raw).not.toBeInTheDocument();
  await page.getByText(room.name, { exact: true }).click();
  await expect.element(raw).not.toBeInTheDocument();
});

it("renders 30,474 lines of formatted JSON and 874 KB single-line JSON responsively", async () => {
  await themedViewport(1280, 800, "light");
  stubHealth();
  const formatted = formattedJson(30_474);
  expect(formatted.split("\n")).toHaveLength(30_474);

  const start = performance.now();
  bootMessage(formatted);
  await expect.element(page.elementLocator(excerptButton())).toBeVisible();
  await nextPaint();
  const chatMs = performance.now() - start;
  expect(get("#msg-incident").textContent).not.toContain(formattedNeedle);
  const formattedOpenMs = await openToPaint();
  console.info(
    `Raw viewer: formatted JSON (${formatted.length} ASCII bytes), chat ${chatMs.toFixed(1)} ms, open ${formattedOpenMs.toFixed(1)} ms`,
  );
  const formattedPre = get(".raw-text-pre", rawPanel().element());
  expect(formattedPre.querySelectorAll("code > span").length).toBeGreaterThan(10);
  expectFindInRaw(formattedNeedle);

  cleanupSocketApp();
  const needle = "MINIFIED_INCIDENT_END";
  const fill = (n: number) => "0123456789abcdef".repeat(Math.ceil(n / 16)).slice(0, n);
  const minified = `{"data":"${fill(800_000 - 9)}${needle}${fill(74_000 - needle.length - 2)}"}`;
  expect(minified.length).toBe(874_000);
  bootMessage(minified);
  await expect.element(page.elementLocator(excerptButton())).toBeVisible();
  const singleOpenMs = await openToPaint();
  console.info(
    `Raw viewer: single-line JSON (${minified.length} ASCII bytes), open ${singleOpenMs.toFixed(1)} ms`,
  );

  const view = get(".raw-text-view", rawPanel().element());
  const pre = get("pre", view);
  expect(pre.querySelectorAll("code > span").length).toBeGreaterThan(100);
  expect(pre.scrollWidth).toBeLessThanOrEqual(view.clientWidth + 4);
  expectFindInRaw(needle);

  view.scrollTop = 0;
  const [first, second] = pre.querySelectorAll("code > span");
  const boundary = first.textContent.length;
  window.getSelection()!.setBaseAndExtent(first.firstChild!, boundary - 21, second.firstChild!, 37);
  const clipboardData = new DataTransfer();
  const copy = new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true });
  pre.dispatchEvent(copy);
  expect(copy.defaultPrevented).toBe(true);
  expect(clipboardData.getData("text/plain")).toBe(minified.slice(boundary - 21, boundary + 37));
});

it("copies the selected raw block and the standalone text fallback through Chromium", async () => {
  await themedViewport(1280, 800, "light");
  const browser = cdp();
  const { targetInfo } = await browser.send("Target.getTargetInfo");
  const clipboardPermission = (
    name: "clipboard-read" | "clipboard-write",
    setting: "granted" | "prompt",
  ) =>
    browser.send("Browser.setPermission", {
      permission: { name },
      setting,
      origin: window.location.origin,
      browserContextId: targetInfo.browserContextId,
    });
  onTestFinished(async () => {
    await clipboardPermission("clipboard-read", "prompt");
    await clipboardPermission("clipboard-write", "prompt");
  });
  await clipboardPermission("clipboard-read", "granted");
  await clipboardPermission("clipboard-write", "granted");

  const raw = `{\n"result": "${"x".repeat(30 * 1024)}"\n}`;
  const other = "a long plain-text line\n".repeat(1600) + "end  ";
  const { sock } = mountSocketApp(room.id, initFrame([room]));
  const recv = socketReceiver(sock);
  const report = message("report", {
    agentId: "a",
    status: "streaming",
    content: `Report.\n\n\`\`\`json\n${raw}`,
  });
  recv.historyPage(room.id, [report], { hasMore: false });
  const row = page.elementLocator(get("#msg-report"));
  await expect.element(row.getByText(/streaming/i)).toBeVisible();
  expect(row.element().querySelector("button.raw-excerpt-btn")).toBeNull();
  recv.receive({
    type: "message_done",
    workspaceId: room.id,
    messageId: report.id,
    status: "done",
    content: `${report.content}\n\`\`\`\n\n\`\`\`text\n${other}\n\`\`\``,
  });

  const openers = row.element().querySelectorAll("button.raw-excerpt-btn");
  expect(openers).toHaveLength(2);
  await page.elementLocator(openers[0]).click();
  const viewer = rawPanel();
  const time = get(".message-time", row.element()).textContent;
  const author = room.agents[0].name;
  expect(get(".side-panel-sub", viewer.element()).textContent).toBe(
    `${author} · ${time} · 3 lines · 30.0 KB`,
  );
  await button("Copy", viewer).click();
  await expect.element(button("Copied", viewer)).toBeVisible();
  // Windows may translate LF to CRLF on the platform clipboard.
  const clipboardText = async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n");
  expect(await clipboardText()).toBe(raw);

  cleanupSocketApp();
  const { container, unmount } = render(<MdBlock>{`\`\`\`text\n${other}\n\`\`\``}</MdBlock>);
  expect(container.querySelector(".raw-excerpt-btn")).toBeNull();
  const block = page.elementLocator(container);
  await button("Copy", block).click();
  await expect.element(button("Copied", block)).toBeVisible();
  expect(await clipboardText()).toBe(other);
  unmount();

  const compact = "## Heading\r\n\r\n* item  \r\n";
  const reply = render(
    <MessageItem msg={message("compact", { content: compact })} agents={[]} compact />,
  );
  const compactRow = page.elementLocator(reply.container);
  await button("Copy message", compactRow).click();
  await expect.element(button("Copied", compactRow)).toBeVisible();
  expect(await clipboardText()).toBe(compact.replaceAll("\r\n", "\n"));
});

function backgrounds(element: Element) {
  const colors: string[] = [];
  for (let layer: Element | null = element; layer; layer = layer.parentElement) {
    colors.unshift(styleOf(layer).backgroundColor);
  }
  return colors;
}

it.each([
  { width: 1280, height: 800, theme: "light" },
  { width: 390, height: 844, theme: "dark" },
] as const)(
  "keeps the raw excerpt compact and readable at $width px in $theme",
  async ({ width, height, theme }) => {
    await themedViewport(width, height, theme);
    const mobile = width === 390;
    if (mobile) {
      touch = true;
      await emulateTouch(true);
      expect(matchMedia("(hover: none) and (pointer: coarse)").matches).toBe(true);
    }
    stubHealth();
    bootMessage(excerptJson);
    await document.fonts.ready;
    const opener = excerptButton();
    expect(
      paintedContrast(styleOf(opener).color, backgrounds(opener), { opaque: true }),
    ).toBeGreaterThanOrEqual(4.5);
    expectNoHorizontalOverflow(0, document.documentElement);

    if (mobile) {
      opener.scrollIntoView({ block: "center" });
      expect(box(opener).height).toBeGreaterThanOrEqual(32);
      expectTouchCorners(opener, 36, 32);
      await tapCenter(opener, true);
    } else {
      await page.elementLocator(opener).click();
    }

    const raw = rawPanel();
    const panelEl = raw.element();
    const copyBtn = raw.getByRole("button", { name: "Copy", exact: true }).element();
    const closeBtn = get<HTMLButtonElement>(".side-panel-head .side-panel-close", panelEl);
    const bodyPre = get(".raw-text-pre", panelEl);
    expect(Math.abs(centerY(box(copyBtn)) - centerY(box(closeBtn)))).toBeLessThanOrEqual(2);
    expect(
      paintedContrast(styleOf(copyBtn).color, backgrounds(copyBtn), { opaque: true }),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      paintedContrast(styleOf(bodyPre).color, backgrounds(bodyPre), { opaque: true }),
    ).toBeGreaterThanOrEqual(4.5);
    if (mobile) {
      const rect = box(panelEl);
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(innerWidth);
    }
    expectNoHorizontalOverflow(0, document.documentElement);
    if (!mobile) {
      opener.remove();
      await userEvent.keyboard("{Escape}");
      await expect.element(page.elementLocator(get("#msg-incident"))).toHaveFocus();
    }
  },
);

it("restores focus to a visible transcript message when the opener row virtualizes out", async () => {
  await themedViewport(1280, 640, "light");
  stubHealth();
  bootMessage(
    excerptJson,
    Array.from({ length: 120 }, (_, i) =>
      message(`m${i + 1}`, {
        kind: i % 2 === 0 ? "agent" : "user",
        agentId: i % 2 === 0 ? "a" : null,
        content: `Follow-up message ${i + 1}\n\nLine two for message ${i + 1}.`,
      }),
    ),
  );
  const scroller = get(".messages");
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event("scroll"));
  await expect.poll(() => document.getElementById("msg-incident")).not.toBeNull();
  await page.elementLocator(excerptButton()).click();
  await expect.element(rawPanel()).toHaveFocus();

  scroller.scrollTop = scroller.scrollHeight;
  scroller.dispatchEvent(new Event("scroll"));
  await nextPaint();
  await expect.poll(() => document.getElementById("msg-incident")).toBeNull();
  const scrolledTop = scroller.scrollTop;

  await userEvent.keyboard("{Escape}");
  await expect.element(rawPanel()).not.toBeInTheDocument();
  expect(scroller.scrollTop).toBe(scrolledTop);
  const active = document.activeElement as HTMLElement | null;
  expect(scroller.contains(active)).toBe(true);
  expect(active?.id).toMatch(/^msg-/);
});
