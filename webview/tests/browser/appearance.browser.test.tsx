import { fireEvent, render, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Appearance } from "../../src/sidebar/Appearance";
import {
  box,
  button,
  expectInViewport,
  expectNoHorizontalOverflow,
  get,
} from "../helpers/appBrowserKit";
import { expectSegmentHighlight } from "../helpers/segmented";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

function mountAppearance() {
  return render(
    <Appearance
      controller={{ get: () => "light", subscribe: () => () => {}, toggle: () => {} }}
      sidebarOpen
    />,
  );
}
const open = async () => {
  await button("Appearance").click();
  await expect.element(button("Appearance")).toHaveAttribute("aria-expanded", "true");
  return page.getByRole("region", { name: "Appearance" }).element();
};
async function makeImage() {
  const canvas = document.createElement("canvas");
  canvas.width = 3072;
  canvas.height = 1536;
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((data) => resolve(data!)));
  return new File([blob], "wallpaper.png", { type: blob.type });
}
const choose = () => button("Choose or drop an image");
const clear = () => button("Clear wallpaper");
const image = () => getComputedStyle(document.body).getPropertyValue("--wallpaper-image");
const blobUrl = () => /url\("(blob:[^"]+)"\)/.exec(image())?.[1];
const expectRevoked = async (url: string) => {
  // React 19 flushes passive useEffect cleanups (URL.revokeObjectURL) after DOM commit.
  await expect
    .poll(() =>
      fetch(url).then(
        () => true,
        () => false,
      ),
    )
    .toBe(false);
};

it("persists a scaled wallpaper and glass preference, releases replaced and restored URLs, and clears to a pure surface", async () => {
  await themedViewport(1280, 800, "light");
  const first = mountAppearance();
  const panel = await open();
  expectInViewport(panel);
  await Promise.all(panel.getAnimations().map((animation) => animation.finished));
  for (const name of ["Light", "Dark"]) {
    const mark = box(get("svg", button(name).element()));
    expect(mark.width).toBeGreaterThanOrEqual(16);
  }
  await expect.element(button("Airy")).not.toBeInTheDocument();
  await expect.element(choose()).toBeEnabled();
  const file = await makeImage();
  fireEvent.change(get('input[type="file"]', panel), { target: { files: [file] } });
  const preview = button("Hold to preview");
  await expect.element(preview).toHaveAccessibleDescription(/2048 × 1024 · WEBP/);
  await button("Airy").click();
  const glass = page.getByRole("group", { name: "Glass translucency" });
  for (const width of [1280, 390]) {
    await page.viewport(width, 800);
    await expectSegmentHighlight(glass.element());
    const card = box(get(".wallpaper-drop", panel));
    const footer = box(glass.element());
    expect(footer.top).toBeGreaterThan(box(preview.element()).bottom);
    expect(footer.bottom).toBeLessThan(card.bottom);
    expectNoHorizontalOverflow(1, glass.element(), panel);
  }

  await expect.poll(blobUrl).toBeTruthy();
  const original = blobUrl()!;
  const bitmap = await createImageBitmap(await (await fetch(original)).blob());
  expect([bitmap.width, bitmap.height]).toEqual([2048, 1024]);
  bitmap.close();
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  // Emulate an encoder without WebP support on replacement.
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementationOnce((done) => done(null));
  fireEvent(button("Replace").element(), new DragEvent("drop", { dataTransfer, bubbles: true }));
  await expect.element(preview).toHaveAccessibleDescription(/2048 × 1024 · JPEG/);
  await expect.poll(blobUrl).not.toBe(original);
  const replaced = blobUrl()!;
  await expectRevoked(original);
  first.unmount();
  await expectRevoked(replaced);
  const second = mountAppearance();
  await open();
  await expect.element(button("Airy")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(blobUrl).toBeTruthy();
  const restored = blobUrl()!;
  await clear().click();
  await expect.element(choose()).toBeEnabled();
  await expectRevoked(restored);
  second.unmount();
  mountAppearance();
  await open();
  await expect.element(choose()).toBeEnabled();
  expect(image()).toBe("");
});

it("stays within a compact viewport, dismisses on Escape and outside click, and falls back when the image or storage fails", async () => {
  await themedViewport(375, 340, "dark");
  mountAppearance();
  const panel = await open();
  expectInViewport(panel);
  expectNoHorizontalOverflow(0, panel);
  expect(box(panel).bottom).toBeLessThan(innerHeight);
  await userEvent.keyboard("{Escape}");
  await expect.element(button("Appearance")).toHaveAttribute("aria-expanded", "false");
  await open();
  await expect.element(choose()).toBeEnabled();
  const input = get('input[type="file"]', panel);
  fireEvent.change(input, {
    target: { files: [new File(["invalid"], "fake.png", { type: "image/png" })] },
  });
  await expect.element(page.getByText(/Could not read image/)).toBeVisible();
  expect(image()).toBe("");
  vi.spyOn(indexedDB, "open").mockImplementation(() => {
    throw new DOMException("Blocked");
  });
  fireEvent.change(input, { target: { files: [await makeImage()] } });
  await expect.element(page.getByText(/Could not save wallpaper/)).toBeVisible();
  expect(image()).toBe("");
  await page.elementLocator(document.body).click({ position: { x: innerWidth - 5, y: 5 } });
  await expect.element(button("Appearance")).toHaveAttribute("aria-expanded", "false");
});
