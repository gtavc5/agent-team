import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { App } from "../../src/App";
import { ServerClient } from "../../src/state/serverClient";
import { initFrame, messagePage } from "../fakeSocket";
import { agent, message, workspace } from "../helpers/fixtures";
import { button, box, get } from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { capturePageRegion, trackRegion } from "../../src/composer/regionCapture";
import {
  applyTextHighlight,
  buildTextPick,
  formatPicksMessage,
} from "../../src/composer/multiSelect";
import { buildTextIndex } from "../../src/composer/textInk";
import "../../src/styles.css";
import "../../src/composer/SelectionBar.css";

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

it("keeps the visible edges of a Box on scrolled content and clips them to the scrollport", async () => {
  await themedViewport(390, 740, "light");
  const { container } = render(
    <section style={{ width: 320, height: 200, overflow: "auto" }}>
      <div style={{ padding: "90px 0 320px 60px", width: 600 }}>
        <p style={{ width: 140, height: 36 }}>Context excerpt</p>
      </div>
    </section>,
  );
  const host = get("section", container);
  const text = get("p", host);
  const pick = await capturePageRegion(box(text), container, "ask", [], []);
  expect(pick?.markdown).toContain("Context excerpt");
  const region = pick!.region!;
  const { container: overlay } = render(
    <div className="page-box-strip" ref={(el) => (el ? trackRegion(el, region) : undefined)} />,
  );
  const strip = overlay.firstElementChild!;
  host.scrollTo(30, 50);
  await nextPaint();
  expect(box(strip).left).toBeCloseTo(box(text).left);
  expect(box(strip).top).toBeCloseTo(box(text).top);
  host.scrollBy(0, box(text).top - box(host).top + 12);
  await nextPaint();
  expect(box(strip).top).toBeCloseTo(box(host).top);
  expect(box(strip).bottom).toBeCloseTo(box(text).bottom);
  host.scrollBy(0, 60);
  await expect.element(page.elementLocator(strip)).not.toBeVisible();
});

it("keeps both authors' Aside selections in Main and jumps back into a collapsed, folded reply", async () => {
  await themedViewport(1200, 900, "dark");
  const main = workspace("main-session", { agents: [agent("a", { name: "Allen" })] });
  const anchor = message("reply", { content: "Connection" });
  const first = message("question", {
    kind: "user",
    agentId: null,
    content: "Question",
    images: [
      {
        name: "detail.png",
        url: "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='80'%20height='48'%3E%3C/svg%3E",
      },
    ],
    files: [{ name: "notes.md", url: "uploads/notes.md" }],
  });
  const reply = message("reply", { content: "Perceptive", timestamp: 2 });
  const aside = workspace("side", {
    agents: [agent("a", { name: "Perseus" })],
    messages: [
      first,
      reply,
      ...[3, 4, 5, 6].map((i) => message(String(i), { content: `Followup ${i}`, timestamp: i })),
    ],
    messagesLoaded: true,
    aside: {
      parentWorkspaceId: main.id,
      anchorMessageId: anchor.id,
      anchor: { messageId: anchor.id, author: "Allen", content: anchor.content },
      advisors: {},
      turnCount: 6,
      latestPreview: "Followup 6",
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  const client = new ServerClient({ mode: "replay" });
  client.store.setConnected(true);
  client.handleServerMessage(initFrame([main], { asides: [aside] }));
  client.handleServerMessage(messagePage(main.id, [anchor]));
  render(<App client={client} />);
  await button("Expand").click();
  await button("2 earlier turns").click();
  await expect.element(page.getByRole("link", { name: "notes.md" })).toBeVisible();
  await button("detail.png").click();
  const viewer = page.getByRole("dialog", { name: "detail.png" });
  await expect.element(viewer).toBeVisible();
  await button("Close", viewer).click();
  await expect.element(viewer).not.toBeInTheDocument();

  const image = page.getByRole("img", { name: "detail.png" }).element() as HTMLImageElement;
  await image.decode();
  const crop = await capturePageRegion(
    box(image),
    get(".app"),
    "ask",
    main.agents,
    [anchor],
    main.id,
    [aside],
  );
  expect(crop?.messageId).toBe(first.id);
  expect(crop?.sourceWsId).toBe(aside.id);
  expect(crop?.region?.file?.size).toBeGreaterThan(0);
  await button("Selection mode").click();
  await expect.element(button("Box selection")).toBeVisible();
  const question = page.getByText("Question", { exact: true });
  const answer = page.getByText("Perceptive", { exact: true });
  await question.click();
  await answer.click();
  await page.getByText("Aside", { exact: true }).first().click();
  await expect.element(button("Exit aside")).not.toBeInTheDocument();
  await expect.element(button("Review selections (2)")).toBeVisible();

  const row = answer.element().closest(".aside-turn")!;
  const index = buildTextIndex(row)!;
  const selected = buildTextPick(reply, aside, index, 0, index.text.length)!;
  const mainIndex = buildTextIndex(get("#msg-reply"))!;
  const fromMain = buildTextPick(anchor, main, mainIndex, 0, mainIndex.text.length)!;
  const both = applyTextHighlight([selected], fromMain, index);
  expect(new Set(both.map((p) => p.key)).size).toBe(2);
  expect(formatPicksMessage(both)).toContain("From Perseus (Aside)");

  await button("Hide earlier turns").click();
  await expect.element(answer).not.toBeInTheDocument();
  await button("Collapse").click();
  await button("Review selections (2)").click();
  await page.getByText("From Perseus (Aside)").click();
  await expect.element(answer).toBeVisible();
  await nextPaint();
  const strip = get(".ink-strip", answer.element().closest(".aside-turn")!);
  const range = document.createRange();
  range.selectNodeContents(answer.element());
  const rect = range.getBoundingClientRect();
  expect(Math.abs(box(strip).top - rect.top)).toBeLessThanOrEqual(1);
  expect(box(strip).width).toBeGreaterThanOrEqual(rect.width);
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(button("Edit selections")).toBeVisible();
  await answer.click();
  await expect.element(button("Exit aside")).toBeVisible();
  await button("Selection mode").click();
  await expect.element(button("Box selection")).toBeVisible();
  await answer.click();
  await page.getByText("Connection", { exact: true }).first().click();
  await expect.element(button("Review selections (2)")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Exit aside")).toBeVisible();
  await expect.element(button("Edit selections")).toBeVisible();
  client.stop();
});
