import { fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { MdBlock } from "../../src/chat/markdown";
import { MessageItem } from "../../src/chat/messages";
import { initFrame } from "../fakeSocket";
import {
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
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

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanupSocketApp();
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

it.each([false, true])("opens HTML in the sandboxed panel (oversized: %s)", async (large) => {
  await themedViewport(1280, 800, "light");
  const source = `<script>document.title='demo'</script><p>${"x".repeat(large ? 26000 : 10)}</p>`;
  const { sock } = mountSocketApp(room.id, initFrame([room]));
  socketReceiver(sock).historyPage(
    room.id,
    [message("html", { content: `\`\`\`html\n${source}\n\`\`\`` })],
    { hasMore: false },
  );
  const opener = page.getByRole("button", { name: large ? /^Preview HTML · / : "Open in panel" });
  await expect.element(opener).toBeVisible();
  expect(!!get("#msg-html iframe")).toBe(!large);
  await opener.click();
  const panel = rawPanel();
  await expect.element(panel).toBeVisible();
  const frame = () => get<HTMLIFrameElement>("iframe", panel.element());
  expect(frame().srcdoc).toContain(source);
  expect(frame().getAttribute("sandbox")).toBe("");
  const viewport = panel.getByRole("combobox", { name: "Viewport width" });
  await viewport.selectOptions("desktop");
  await expect.element(viewport).toHaveValue("desktop");
  await panel.getByRole("button", { name: "Run JS" }).click();
  expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
  expect(panel.element().querySelector("a[href],iframe[src]")).toBeNull();
  await panel.getByRole("button", { name: "Source" }).click();
  expect(get("pre", panel.element()).textContent).toBe(source);
  await panel.getByRole("button", { name: "Close Message text" }).click();
  await expect.element(opener).toHaveFocus();
});

function expectFindInRaw(needle: string) {
  const view = get(".raw-text-view", rawPanel().element());
  expect(view.scrollTop).toBe(0);
  expect((window as typeof window & { find(text: string): boolean }).find(needle)).toBe(true);
  const selection = window.getSelection()!;
  expect(selection.toString()).toBe(needle);
  expect(view.contains(selection.anchorNode) && view.contains(selection.focusNode)).toBe(true);
  selection.removeAllRanges();
}

it("keeps Changes and local preferences intact under Message text and closes on navigation", async () => {
  await themedViewport(1280, 800, "light");
  localStorage.setItem("panelDock", "1");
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
  const list = get(".fp-body", panel);
  list.scrollTop = 180;
  const scrollTop = list.scrollTop;
  const expectUnchanged = () => {
    expect(get(".fp-body", changesPanel()).scrollTop).toBe(scrollTop);
    expect(localStorage.getItem("filesPanelWidth")).toBe("380");
    expect(localStorage.getItem("panelDock")).toBe("1");
  };

  fireEvent.click(excerptButton());
  const raw = rawPanel();
  await expect.element(raw).toHaveFocus();
  expect(raw.element().querySelector(".side-panel-pin")).toBeNull();
  expect(panel.inert).toBe(true);
  expectUnchanged();

  await button("Maximise over the chat", raw).click();
  await expect.element(button("Back beside the chat", raw)).toBeVisible();
  expectUnchanged();
  await button("Back beside the chat", raw).click();
  await expect.element(button("Maximise over the chat", raw)).toBeVisible();
  expectUnchanged();

  await userEvent.keyboard("{Escape}");
  await expect.element(raw).not.toBeInTheDocument();
  expect(panel.inert).toBe(false);
  expectUnchanged();
  expect(document.activeElement).toBe(excerptButton());

  fireEvent.click(excerptButton());
  await button("Changes").click();
  await expect.element(raw).not.toBeInTheDocument();
  expectUnchanged();

  fireEvent.click(excerptButton());
  await button("Files").click();
  await expect.element(raw).not.toBeInTheDocument();
  await expect.element(page.getByRole("complementary", { name: "Files" })).toBeVisible();

  fireEvent.click(excerptButton());
  await page.getByText("Other room", { exact: true }).click();
  await expect.element(raw).not.toBeInTheDocument();
  await page.getByText(room.name, { exact: true }).click();
  await expect.element(raw).not.toBeInTheDocument();
});

it("renders 30,474 lines of formatted JSON and 874 KB single-line JSON with find and cross-span copy", async () => {
  await themedViewport(1280, 800, "light");
  stubHealth();
  const formatted = formattedJson(30_474);
  expect(formatted.split("\n")).toHaveLength(30_474);

  bootMessage(formatted);
  await expect.poll(() => excerptButton()).not.toBeNull();
  expect(get("#msg-incident").textContent).not.toContain(formattedNeedle);
  fireEvent.click(excerptButton());
  await nextPaint();
  const formattedPre = get(".raw-text-pre", rawPanel().element());
  expect(formattedPre.querySelectorAll("code > span").length).toBeGreaterThan(10);
  expectFindInRaw(formattedNeedle);

  cleanupSocketApp();
  const needle = "MINIFIED_INCIDENT_END";
  const fill = (n: number) => "0123456789abcdef".repeat(Math.ceil(n / 16)).slice(0, n);
  const minified = `{"data":"${fill(800_000 - 9)}${needle}${fill(74_000 - needle.length - 2)}"}`;
  expect(minified.length).toBe(874_000);
  bootMessage(minified);
  await expect.poll(() => excerptButton()).not.toBeNull();
  fireEvent.click(excerptButton());
  await nextPaint();

  const view = get(".raw-text-view", rawPanel().element());
  const pre = get("pre", view);
  expect(pre.querySelectorAll("code > span").length).toBeGreaterThan(100);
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
  await expect.element(page.getByText(/streaming/i)).toBeVisible();
  expect(get("#msg-report").querySelector("button.raw-excerpt-btn")).toBeNull();
  recv.receive({
    type: "message_done",
    workspaceId: room.id,
    messageId: report.id,
    status: "done",
    content: `${report.content}\n\`\`\`\n\n\`\`\`text\n${other}\n\`\`\``,
  });

  const openers = get("#msg-report").querySelectorAll("button.raw-excerpt-btn");
  expect(openers).toHaveLength(2);
  fireEvent.click(openers[0]);
  const viewer = rawPanel();
  const time = get(".message-time", get("#msg-report")).textContent;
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
  await button("Copy").click();
  await expect.element(button("Copied")).toBeVisible();
  expect(await clipboardText()).toBe(other);
  unmount();

  const compact = "## Heading\r\n\r\n* item  \r\n";
  render(<MessageItem msg={message("compact", { content: compact })} agents={[]} compact />);
  await button("Copy message").click();
  await expect.element(button("Copied")).toBeVisible();
  expect(await clipboardText()).toBe(compact.replaceAll("\r\n", "\n"));
});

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
  fireEvent.click(excerptButton());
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
