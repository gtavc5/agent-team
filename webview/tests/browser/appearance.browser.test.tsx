import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Appearance } from "../../src/sidebar/Appearance";
import { button, get } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

function mountAppearance(initial: "light" | "dark" = "light") {
  let theme = initial;
  const listeners = new Set<() => void>();
  const controller = {
    get: () => theme,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    toggle: () => {
      theme = theme === "light" ? "dark" : "light";
      document.documentElement.dataset.theme = theme;
      for (const listener of listeners) listener();
    },
  };
  return render(<Appearance controller={controller} sidebarOpen />);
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

const choose = () => button("Choose or drop wallpaper");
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
  const first = mountAppearance("light");
  const panel = await open();

  await button("Dark").click();
  await expect.element(button("Dark")).toHaveAttribute("aria-pressed", "true");
  await button("Light").click();
  await expect.element(button("Light")).toHaveAttribute("aria-pressed", "true");

  await expect.element(button("Airy")).not.toBeInTheDocument();
  await expect.element(choose()).toBeEnabled();
  const file = await makeImage();
  fireEvent.change(get('input[type="file"]', panel), { target: { files: [file] } });
  const preview = button("Hold to preview");
  await expect.element(preview).toHaveAccessibleDescription(/2048 × 1024 · WEBP/);
  await button("Airy").click();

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

it("dismisses on Escape and outside click, and falls back when the image or storage fails", async () => {
  await themedViewport(1280, 800, "dark");
  mountAppearance();
  const panel = await open();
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
