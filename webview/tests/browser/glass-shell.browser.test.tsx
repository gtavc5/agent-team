import { fireEvent } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import { initFrame } from "../fakeSocket";
import {
  box,
  button,
  cleanupSocketApp,
  emulateMotion,
  expectNoHorizontalOverflow,
  get,
  hits,
  mountSocketApp,
  socketReceiver,
  styleOf,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import { agent, message, project, workspace } from "../helpers/fixtures";
import { healViewport } from "../../src/viewport/viewportHeal";
import "../../src/styles.css";

afterEach(async () => {
  cleanupSocketApp();
  await emulateMotion();
});

function openLead(mixed = false) {
  const lead = workspace("lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: mixed
      ? [agent("a", { state: "working" }), agent("b", { state: "waiting" })]
      : ["a", "b", "c"].map((id) => agent(id)),
    git: { branch: "branch".repeat(20), ahead: 1, behind: 0, dirty: 2 },
  });
  const { sock } = mountSocketApp(
    lead.id,
    initFrame([lead], { projects: [project("p", { name: "A".repeat(60) })] }),
  );
  socketReceiver(sock).historyPage(
    lead.id,
    [message("wide", { content: "\n```js\n" + ("x".repeat(350) + "\n").repeat(50) + "```" })],
    { hasMore: false },
  );
  expect(document.querySelectorAll('[aria-label="Agents and sessions"]')).toHaveLength(1);
  return button("Agents and sessions").element();
}

it("keeps Agents stationary and the transcript above Send through sidebar, pin and zoom changes", async () => {
  await emulateMotion("reduce");
  await themedViewport(1470, 900, "light");
  const chip = openLead();
  const input = get(".chat-input");
  const card = get(".chat-lane");
  const code = get("pre", card);
  expect(code.scrollWidth).toBeGreaterThan(code.clientWidth);
  expect(code.clientHeight).toBeGreaterThan(box(".messages").height);
  for (const surface of [card, get(".sidebar"), get(".input-row")]) {
    expect(styleOf(surface).backdropFilter).toBe("none");
  }
  // Browser zoom changes the CSS viewport available at a given window size.
  for (const [width, zoom] of [
    [1024, 1],
    [1280, 1.25],
    [1470, 1],
    [1920, 0.75],
    [1470, 1.5],
  ]) {
    await page.viewport(Math.round(width / zoom), Math.round(900 / zoom));
    await nextPaint();
    const header = () =>
      [chip, get(".mobile-menu-btn .icon"), get(".chat-meta-zone")].map((el) => [
        box(el).x,
        box(el).y,
      ]);
    const initial = header();
    const stable = () => {
      expect(header()).toEqual(initial);
      expect(hits(chip)).toBe(true);
      expectNoHorizontalOverflow(0, document.documentElement, get(".app"), card, get(".input-row"));
      const row = box(".input-row");
      expect(row.left - box(card).left).toBe(box(card).right - row.right);
      expect(row.left).toBeGreaterThan(box(card).left);
      expect(box(card).bottom - row.bottom).toBe(row.left - box(card).left);
    };
    const left = box(card).left;
    for (const expanded of [false, true]) {
      fireEvent.keyDown(document, { key: "b", metaKey: true });
      await nextPaint();
      expect(box(".sidebar").width > 0).toBe(expanded);
      if (innerWidth >= 1470) expect(box(card).left).toBe(left);
      stable();
    }
    fireEvent.click(chip);
    await nextPaint();
    stable();
    expect(box(card).right).toBeLessThan(box(".side-panel").left);
    expect(box(".sidebar").bottom).toBe(box(card).bottom);
    input.focus();
    expect(box(".sidebar").width).toBeGreaterThan(0);
    for (const control of [".side-panel-pin", ".side-panel-pin", ".side-panel-max"]) {
      fireEvent.click(get(control));
      await nextPaint();
      stable();
    }
    expect(box(".side-panel").left).toBeGreaterThan(box(".sidebar").right);
    fireEvent.click(chip);
  }
});

async function openSettledSurfaces() {
  await themedViewport(1470, 900, "light");
  fireEvent.click(openLead());
  const surfaces = [get(".sidebar"), get(".side-panel")];
  await nextPaint();
  await Promise.all(surfaces.flatMap((el) => el.getAnimations().map((motion) => motion.finished)));
  return surfaces;
}

function expectSettledSurfaces(surfaces: HTMLElement[]) {
  for (const el of surfaces) {
    const { opacity, transform, translate } = styleOf(el);
    expect(el).toBeVisible();
    expect({ opacity, transform, translate }).toEqual({
      opacity: "1",
      transform: "none",
      translate: "none",
    });
    expect(el.getAnimations()).toHaveLength(0);
  }
}

it("keeps the desktop sidebar and open panel settled after a shorter resize and composer blur", async () => {
  const surfaces = await openSettledSurfaces();
  const app = get(".app");
  const displays: (string | null)[] = [];
  const observer = new MutationObserver((records) => {
    // The delayed display flip can end before styles or animations are sampled.
    displays.push(...records.map((record) => record.oldValue));
  });
  observer.observe(app, { attributeFilter: ["style"], attributeOldValue: true });
  try {
    await page.viewport(1470, 700);
    await nextPaint();
    const input = get("textarea.chat-input");
    input.focus();
    expect(document.activeElement).toBe(input);
    await page.elementLocator(get(".messages")).click();
    expect(document.activeElement).not.toBe(input);
    await new Promise((resolve) => setTimeout(resolve, 420));

    expectSettledSurfaces(surfaces);
    expect(displays.some((style) => style?.includes("display: none"))).toBe(false);
  } finally {
    observer.disconnect();
  }
});

it("does not replay open shell transitions during a viewport heal", async () => {
  const surfaces = await openSettledSurfaces();
  // Run the recovery flip directly; Chromium doesn't develop WebKit's shortfall.
  healViewport(get(".app"), get(".messages"));
  expectSettledSurfaces(surfaces);
  await nextPaint();
  expectSettledSurfaces(surfaces);
});

it.each([
  [375, "light"],
  [430, "dark"],
] as const)("reserves a complete status after long project names at %i", async (width, theme) => {
  await themedViewport(width, 820, theme);
  const chip = openLead();
  const status = get(".agents-chip-status");
  expect(status.textContent).toBe("Ready");
  expect(box(status).right).toBeLessThan(box(chip).right);
  expect(box(".agents-chip-dot").width).toBe(box(".agents-chip-dot").height);
  expect(box(".panel-title").right).toBeLessThan(box(chip).left);
  expect(
    paintedContrast(styleOf(status).color, [styleOf(chip).backgroundColor]),
  ).toBeGreaterThanOrEqual(4.5);
  expectNoHorizontalOverflow(
    0,
    document.documentElement,
    get(".chat-header"),
    get(".messages"),
    get(".agents-chip-label"),
  );
  await page.elementLocator(chip).click();
  await expect.element(page.getByRole("complementary", { name: "Agents" })).toBeVisible();
  get("textarea.chat-input").focus();
  await expect.element(page.getByRole("complementary", { name: "Agents" })).not.toBeInTheDocument();
});

it("keeps mixed status counts legible on a phone", async () => {
  await themedViewport(375, 812, "light");
  openLead(true);
  expect(get(".agents-chip-status").textContent).toBe("1 working, 1 waiting");
  expectNoHorizontalOverflow(0, get(".agents-chip-label"), get(".agents-chip-status"));
});

it("leaves Send reachable when a pinned panel runs out of room", async () => {
  await emulateMotion("reduce");
  await themedViewport(1024, 820, "light");
  const chip = openLead();
  fireEvent.change(get(".chat-input"), { target: { value: "Draft" } });
  fireEvent.click(chip);
  for (const width of [900, 884, 798, 1024]) {
    await page.viewport(width, 820);
    await nextPaint();
    expectNoHorizontalOverflow(0, get(".messages"), get(".message-header"));
    expect(hits(get(".btn-primary-slot"))).toBe(true);
    expect(hits(get(".side-panel-close"))).toBe(true);
    if (width >= 884) expect(box(".messages").right).toBeLessThan(box(".side-panel").left);
    expect(box(".sidebar").width).toBeGreaterThan(0);
  }
});

it("keeps workspace shortcuts out of modal dialogs", async () => {
  await themedViewport(1024, 800, "dark");
  openLead();
  await page.getByTitle("New session", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  for (let i = 0; i < 2; i++)
    fireEvent.keyDown(document.activeElement!, { ctrlKey: true, key: "b" });
  expect(dialog.element().contains(document.activeElement)).toBe(true);
});

it("keeps the same snap point throughout a sidebar drag", async () => {
  await emulateMotion("reduce");
  await themedViewport(1024, 800, "light");
  openLead();
  const edge = get(".resize-handle");
  const origin = box(".sidebar").left;
  const start = box(edge);
  const frame = window.frameElement!.getBoundingClientRect();
  const session = cdp();
  const move = (type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number) =>
    session.send("Input.dispatchMouseEvent", {
      type,
      x: frame.left + (x * frame.width) / innerWidth,
      y: frame.top + frame.height / 2,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
    });
  await move("mousePressed", start.left + start.width / 2);
  try {
    await move("mouseMoved", origin + 120);
    expect(box(".sidebar").width).toBe(0);
    for (const x of [125, 128, 130]) {
      await move("mouseMoved", origin + x);
      expect(box(".sidebar").width).toBe(0);
    }
    await move("mouseMoved", origin + 160);
    expect(box(".sidebar").width).toBeGreaterThan(0);
  } finally {
    await move("mouseReleased", origin + 160);
  }
});
