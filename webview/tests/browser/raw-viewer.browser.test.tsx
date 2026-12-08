import { fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { initFrame } from "../fakeSocket";
import {
  box,
  button,
  centerY,
  cleanupSocketApp,
  contentsRange,
  emulateMotion,
  emulateTouch,
  expectNoHorizontalOverflow,
  expectTouchCorners,
  get,
  mountSocketApp,
  socketReceiver,
  styleOf,
  tapCenter,
  themes,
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
  const { sock } = mountSocketApp(room.id, initFrame([room]));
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
])(
  "keeps $layout Changes and the transcript intact under Message text",
  async ({ dock, layout }) => {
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
    expect(panel).toHaveClass(layout);
    const list = get(".fp-body", panel);
    list.scrollTop = 180;
    panel.dataset.testPreserved = "changes";
    const scrollTop = list.scrollTop;
    const messages = get(".messages");
    const width = messages.clientWidth;
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const expectUnchanged = () => {
      expect(messages.clientWidth).toBe(width);
      expect(changesPanel()).toBe(panel);
      expect(changesPanel().dataset.testPreserved).toBe("changes");
      expect(list.scrollTop).toBe(scrollTop);
      expect(localStorage.getItem("filesPanelWidth")).toBe("380");
      expect(localStorage.getItem("panelDock")).toBe(dock);
      expect(
        [...setItem.mock.calls, ...removeItem.mock.calls].filter(
          ([k]) => k === "filesPanelWidth" || k === "panelDock",
        ),
      ).toEqual([]);
    };

    const opener = page.elementLocator(excerptButton());
    await opener.click();
    const raw = rawPanel();
    await expect.element(raw).toHaveClass("floating");
    await expect.element(raw).toHaveFocus();
    expect(raw.element().querySelector(".side-panel-pin")).toBeNull();
    expect(panel.inert).toBe(true);
    expectUnchanged();

    const rawWidth = box(raw.element()).width;
    await dragPanelEdge(raw.element(), -2);
    await expect.poll(() => box(raw.element()).width).toBeGreaterThan(rawWidth);
    expectUnchanged();
    await button("Maximise over the chat", raw).click();
    await expect.element(raw).toHaveClass("maximized");
    expectUnchanged();
    await button("Back beside the chat", raw).click();
    await expect.element(raw).not.toHaveClass("maximized");
    expectUnchanged();

    await userEvent.keyboard("{Escape}");
    await expect.element(raw).not.toBeInTheDocument();
    expect(panel.inert).toBe(false);
    expectUnchanged();
    await expect.element(opener).toHaveFocus();
  },
);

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

function backgrounds(element: Element) {
  const colors: string[] = [];
  for (let layer: Element | null = element; layer; layer = layer.parentElement) {
    colors.unshift(styleOf(layer).backgroundColor);
  }
  return colors;
}

it.each(
  themes.flatMap((theme) => [
    { width: 1280, height: 800, theme },
    { width: 390, height: 844, theme },
  ]),
)(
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
    const pre = get(".raw-excerpt");
    expect(
      paintedContrast(styleOf(opener).color, backgrounds(opener), { opaque: true }),
    ).toBeGreaterThanOrEqual(4.5);
    expectNoHorizontalOverflow(0, document.documentElement);

    // Hit box may grow on mobile, but layout must stay one compact row between head and tail.
    const code = get("code", pre);
    const rowsOf = (setup: (r: Range) => void) => {
      const r = contentsRange(code);
      setup(r);
      return new Set([...r.getClientRects()].filter((m) => m.width > 0).map((m) => m.top)).size;
    };
    const css = styleOf(pre);
    const insets = [
      css.paddingTop,
      css.paddingBottom,
      css.borderTopWidth,
      css.borderBottomWidth,
    ].reduce((sum, v) => sum + parseFloat(v), 0);
    const oneRow =
      insets +
      (rowsOf((r) => r.setEndBefore(opener)) + rowsOf((r) => r.setStartAfter(opener)) + 1) *
        parseFloat(css.lineHeight);
    expect(box(pre).height).toBeGreaterThanOrEqual(oneRow - 1);
    expect(box(pre).height).toBeLessThanOrEqual(oneRow + 6);

    if (mobile) {
      opener.scrollIntoView({ block: "center" });
      expect(box(opener).height).toBeGreaterThanOrEqual(32);
      expectTouchCorners(opener, 36, 32);
      await tapCenter(opener, true);
    } else {
      await page.elementLocator(opener).click();
    }

    const raw = rawPanel();
    await expect.element(raw).toHaveClass("floating");
    const panelEl = raw.element();
    const copyBtn = get<HTMLButtonElement>(".side-panel-head .panel-btn", panelEl);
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
      expect(rect.left).toBe(0);
      expect(Math.round(rect.right)).toBe(390);
    }
    expectNoHorizontalOverflow(0, document.documentElement);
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
