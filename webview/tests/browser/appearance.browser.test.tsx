import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Appearance } from "../../src/sidebar/Appearance";
import { GLASS_STORAGE_KEY, GLASS_STYLE_PROPERTIES } from "../../src/sidebar/glassSettings";
import { storedWallpaper } from "../../src/sidebar/wallpaper";
import { button, get } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await storedWallpaper(null).catch(() => {});
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.body.dataset.wallpaper;
  document.body.style.removeProperty("--wallpaper-image");
  for (const property of GLASS_STYLE_PROPERTIES) document.body.style.removeProperty(property);
  document.querySelectorAll("[data-test-glass-regions]").forEach((node) => node.remove());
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

const sliders = () => ({
  master: page.getByRole("slider", { name: "Glass translucency" }),
  sidebar: page.getByRole("slider", { name: "Sidebar glass translucency" }),
  chat: page.getByRole("slider", { name: "Chat glass translucency" }),
  panel: page.getByRole("slider", { name: "Panel glass translucency" }),
});
const allSliders = () => Object.values(sliders());
type SliderLocator = ReturnType<typeof sliders>["master"];
const setSlider = (locator: SliderLocator, value: number) =>
  fireEvent.change(locator.element(), { target: { value: String(value) } });

const presets = () => ({
  airy: button("Airy"),
  standard: button("Standard"),
  focused: button("Focused"),
});
const allPresets = () => Object.values(presets());
const expectPressed = async (pressed: "airy" | "standard" | "focused" | null) => {
  for (const [name, preset] of Object.entries(presets()) as [
    "airy" | "standard" | "focused",
    ReturnType<typeof button>,
  ][]) {
    await expect
      .element(preset)
      .toHaveAttribute("aria-pressed", name === pressed ? "true" : "false");
  }
};

const bodyVariable = (name: string) =>
  getComputedStyle(document.body).getPropertyValue(name).trim();

function mountGlassRegions() {
  const host = document.createElement("div");
  host.dataset.testGlassRegions = "";
  host.innerHTML = `
    <div class="sidebar"></div>
    <button type="button" class="mobile-menu-btn" aria-expanded="false"></button>
    <div class="chat-lane"></div>
    <aside class="side-panel"></aside>
  `;
  document.body.append(host);
  const region = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  return {
    sidebar: region(".sidebar"),
    menu: region(".mobile-menu-btn"),
    chat: region(".chat-lane"),
    panel: region(".side-panel"),
  };
}

const surfaceStyles = (regions: ReturnType<typeof mountGlassRegions>) => {
  const sidebar = getComputedStyle(regions.sidebar);
  const menu = getComputedStyle(regions.menu);
  const chat = getComputedStyle(regions.chat, "::before");
  const panel = getComputedStyle(regions.panel);
  return {
    sidebar: { background: sidebar.backgroundColor, filter: sidebar.backdropFilter },
    menu: { background: menu.backgroundColor, filter: menu.backdropFilter },
    chat: { background: chat.backgroundColor, filter: chat.backdropFilter },
    panel: { background: panel.backgroundColor, filter: panel.backdropFilter },
  };
};

it("persists a scaled wallpaper, releases replaced and restored URLs, and clears to a pure surface", async () => {
  await themedViewport(1280, 800, "light");
  const first = mountAppearance("light");
  const panel = await open();

  await button("Dark").click();
  await expect.element(button("Dark")).toHaveAttribute("aria-pressed", "true");
  await button("Light").click();
  await expect.element(button("Light")).toHaveAttribute("aria-pressed", "true");

  await expect.element(choose()).toBeEnabled();
  await expect.element(sliders().master).not.toBeInTheDocument();
  for (const preset of allPresets()) {
    await expect.element(preset).not.toBeInTheDocument();
  }
  const file = await makeImage();
  fireEvent.change(get('input[type="file"]', panel), { target: { files: [file] } });
  const preview = button("Hold to preview");
  await expect.element(preview).toHaveAccessibleDescription(/2048 × 1024 · WEBP/);
  await expect.element(sliders().master).toBeVisible();
  for (const preset of allPresets()) {
    await expect.element(preset).toBeVisible();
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
  await expect.element(sliders().master).toBeVisible();
  await expect.poll(blobUrl).toBeTruthy();
  const restored = blobUrl()!;
  await clear().click();
  await expect.element(choose()).toBeEnabled();
  await expect.element(sliders().master).not.toBeInTheDocument();
  for (const preset of allPresets()) {
    await expect.element(preset).not.toBeInTheDocument();
  }
  await expectRevoked(restored);

  second.unmount();
  mountAppearance();
  await open();
  await expect.element(choose()).toBeEnabled();
  expect(image()).toBe("");
});

it("shows percentage glass controls only with a wallpaper and persists master adjustments across remounts", async () => {
  await themedViewport(1280, 800, "light");
  const first = mountAppearance("light");
  const panel = await open();

  await expect.element(choose()).toBeEnabled();
  for (const slider of allSliders()) {
    await expect.element(slider).not.toBeInTheDocument();
  }
  for (const preset of allPresets()) {
    await expect.element(preset).not.toBeInTheDocument();
  }

  fireEvent.change(get('input[type="file"]', panel), { target: { files: [await makeImage()] } });
  await expect.element(button("Hold to preview")).toBeVisible();

  for (const preset of allPresets()) {
    await expect.element(preset).toBeVisible();
  }
  await expectPressed("standard");
  for (const slider of allSliders()) {
    await expect.element(slider).toBeVisible();
    await expect.element(slider).toHaveAttribute("value", "78");
    await expect.element(slider).toHaveAttribute("aria-valuetext", "78%");
  }
  expect(bodyVariable("--glass-sidebar-opacity")).toBe("78%");
  expect(bodyVariable("--glass-sidebar-blur")).toBe("23px");
  expect(bodyVariable("--glass-chat-opacity")).toBe("78%");
  expect(bodyVariable("--glass-chat-blur")).toBe("23px");
  expect(bodyVariable("--glass-panel-opacity")).toBe("78%");
  expect(bodyVariable("--glass-panel-blur")).toBe("23px");
  expect(bodyVariable("--glass-opacity")).toBe("78%");
  expect(bodyVariable("--glass-blur")).toBe("23px");

  setSlider(sliders().master, 40);
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "40");
    await expect.element(slider).toHaveAttribute("aria-valuetext", "40%");
  }
  await expectPressed(null);
  expect(get(".glass-master .glass-value").textContent).toBe("40%");
  expect(bodyVariable("--glass-sidebar-opacity")).toBe("40%");
  expect(bodyVariable("--glass-sidebar-blur")).toBe("12px");
  expect(bodyVariable("--glass-chat-opacity")).toBe("40%");
  expect(bodyVariable("--glass-chat-blur")).toBe("12px");
  expect(bodyVariable("--glass-panel-opacity")).toBe("40%");
  expect(bodyVariable("--glass-panel-blur")).toBe("12px");
  expect(bodyVariable("--glass-opacity")).toBe("40%");
  expect(bodyVariable("--glass-blur")).toBe("12px");
  expect(JSON.parse(localStorage.getItem(GLASS_STORAGE_KEY)!)).toEqual({
    sidebar: 40,
    chat: 40,
    panel: 40,
  });

  first.unmount();
  await expect.poll(() => bodyVariable("--glass-sidebar-opacity")).toBe("");
  expect(document.body.style.getPropertyValue("--glass-opacity")).toBe("");
  for (const property of GLASS_STYLE_PROPERTIES) {
    expect(document.body.style.getPropertyValue(property), property).toBe("");
  }

  const second = mountAppearance();
  await open();
  await expect.element(sliders().master).toBeVisible();
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "40");
  }
  await expectPressed(null);
  second.unmount();
});

it("applies and persists glass presets and highlights only exact matches", async () => {
  await themedViewport(1280, 800, "light");
  const first = mountAppearance("light");
  const panel = await open();

  fireEvent.change(get('input[type="file"]', panel), { target: { files: [await makeImage()] } });
  await expect.element(button("Hold to preview")).toBeVisible();
  expect(page.getByRole("group", { name: "Glass presets" }).element()).toBeTruthy();
  for (const preset of allPresets()) await expect.element(preset).toBeVisible();
  await expectPressed("standard");
  await expect
    .poll(() => get(".glass-presets .segmented-thumb").getBoundingClientRect().width)
    .toBeGreaterThan(0);

  await button("Airy").click();
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "56");
    await expect.element(slider).toHaveAttribute("aria-valuetext", "56%");
  }
  expect(get(".glass-master .glass-value").textContent).toBe("56%");
  await expectPressed("airy");
  expect(JSON.parse(localStorage.getItem(GLASS_STORAGE_KEY)!)).toEqual({
    sidebar: 56,
    chat: 56,
    panel: 56,
  });
  await expect.poll(() => bodyVariable("--glass-sidebar-opacity")).toBe("56%");

  first.unmount();
  const second = mountAppearance();
  await open();
  await expect.element(sliders().master).toBeVisible();
  await expectPressed("airy");
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "56");
  }

  await button("Focused").click();
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "88");
    await expect.element(slider).toHaveAttribute("aria-valuetext", "88%");
  }
  expect(get(".glass-master .glass-value").textContent).toBe("88%");
  await expectPressed("focused");
  expect(JSON.parse(localStorage.getItem(GLASS_STORAGE_KEY)!)).toEqual({
    sidebar: 88,
    chat: 88,
    panel: 88,
  });

  second.unmount();
  const third = mountAppearance();
  await open();
  await expect.element(sliders().master).toBeVisible();
  await expectPressed("focused");
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "88");
  }

  setSlider(sliders().master, 40);
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "40");
  }
  await expectPressed(null);

  await button("Standard").click();
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "78");
  }
  await expectPressed("standard");

  setSlider(sliders().sidebar, 62);
  await expect.element(sliders().sidebar).toHaveAttribute("value", "62");
  await expectPressed(null);
  expect(get(".glass-master .glass-value").textContent).toBe("Custom");

  await button("Airy").click();
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "56");
  }
  await expectPressed("airy");
  third.unmount();
});

it("adjusts each region independently, persists custom values, resets, and restores pure surfaces", async () => {
  await themedViewport(1280, 800, "light");
  const regions = mountGlassRegions();
  const pure = surfaceStyles(regions);
  const first = mountAppearance("light");
  const panel = await open();

  fireEvent.change(get('input[type="file"]', panel), { target: { files: [await makeImage()] } });
  await expect.element(button("Hold to preview")).toBeVisible();
  await expect.poll(() => document.body.hasAttribute("data-wallpaper")).toBe(true);

  await expect.element(button("Reset")).not.toBeInTheDocument();
  expect(get(".glass-master .glass-value").textContent).toBe("78%");

  setSlider(sliders().sidebar, 30);
  setSlider(sliders().chat, 50);
  setSlider(sliders().panel, 0);

  await expect.element(sliders().sidebar).toHaveAttribute("value", "30");
  await expect.element(sliders().chat).toHaveAttribute("value", "50");
  await expect.element(sliders().panel).toHaveAttribute("value", "0");
  await expect.element(sliders().master).toHaveAttribute("value", "27");
  await expectPressed(null);
  expect(get(".glass-master .glass-value").textContent).toBe("Custom");
  await expect.element(button("Reset")).toBeVisible();

  expect(bodyVariable("--glass-sidebar-opacity")).toBe("30%");
  expect(bodyVariable("--glass-sidebar-blur")).toBe("9px");
  expect(bodyVariable("--glass-chat-opacity")).toBe("50%");
  expect(bodyVariable("--glass-chat-blur")).toBe("15px");
  expect(bodyVariable("--glass-panel-opacity")).toBe("0%");
  expect(bodyVariable("--glass-panel-blur")).toBe("0px");
  expect(bodyVariable("--glass-opacity")).toBe("27%");
  expect(bodyVariable("--glass-blur")).toBe("8px");
  expect(document.body.style.getPropertyValue("--glass-panel-saturation")).toBe("100%");

  const adjusted = surfaceStyles(regions);
  expect(adjusted.sidebar.background).not.toBe(pure.sidebar.background);
  expect(adjusted.sidebar.filter).toContain("blur(9px)");
  await expect.poll(() => surfaceStyles(regions).menu.background).toBe(adjusted.sidebar.background);
  expect(adjusted.menu.filter).toContain("blur(9px)");
  expect(adjusted.chat.background).not.toBe(pure.chat.background);
  expect(adjusted.chat.filter).toContain("blur(15px)");
  expect(adjusted.panel.background).not.toBe(pure.panel.background);
  expect(adjusted.panel.filter).toContain("blur(0px)");
  expect(adjusted.panel.filter).not.toContain("saturate(1.85");
  expect(JSON.parse(localStorage.getItem(GLASS_STORAGE_KEY)!)).toEqual({
    sidebar: 30,
    chat: 50,
    panel: 0,
  });

  first.unmount();
  const second = mountAppearance();
  await open();
  await expect.element(sliders().sidebar).toBeVisible();
  await expect.element(sliders().sidebar).toHaveAttribute("value", "30");
  await expect.element(sliders().chat).toHaveAttribute("value", "50");
  await expect.element(sliders().panel).toHaveAttribute("value", "0");
  expect(get(".glass-master .glass-value").textContent).toBe("Custom");
  await expect.element(button("Reset")).toBeVisible();

  await button("Reset").click();
  for (const slider of allSliders()) {
    await expect.element(slider).toHaveAttribute("value", "78");
  }
  expect(get(".glass-master .glass-value").textContent).toBe("78%");
  await expect.element(button("Reset")).not.toBeInTheDocument();
  await expectPressed("standard");
  expect(bodyVariable("--glass-sidebar-opacity")).toBe("78%");
  expect(bodyVariable("--glass-chat-opacity")).toBe("78%");
  expect(bodyVariable("--glass-panel-opacity")).toBe("78%");
  expect(JSON.parse(localStorage.getItem(GLASS_STORAGE_KEY)!)).toEqual({
    sidebar: 78,
    chat: 78,
    panel: 78,
  });

  await clear().click();
  await expect.element(choose()).toBeEnabled();
  await expect.poll(() => document.body.hasAttribute("data-wallpaper")).toBe(false);
  await expect.element(sliders().master).not.toBeInTheDocument();
  for (const preset of allPresets()) {
    await expect.element(preset).not.toBeInTheDocument();
  }

  const restored = surfaceStyles(regions);
  expect(restored.sidebar.background).toBe(pure.sidebar.background);
  expect(restored.sidebar.filter).toBe("none");
  await expect.poll(() => surfaceStyles(regions).menu.background).toBe(pure.menu.background);
  expect(restored.menu.filter).toBe("none");
  expect(restored.chat.background).toBe(pure.chat.background);
  expect(restored.chat.filter).toBe("none");
  await expect.poll(() => surfaceStyles(regions).panel.background).toBe(pure.panel.background);
  expect(restored.panel.filter).toBe("none");

  second.unmount();
  for (const property of GLASS_STYLE_PROPERTIES) {
    expect(document.body.style.getPropertyValue(property), property).toBe("");
  }
});

it("fits the glass controls without horizontal overflow on desktop and narrow mobile in light and dark themes", async () => {
  await themedViewport(1280, 800, "light");
  const { unmount } = mountAppearance("light");
  const panel = await open();
  fireEvent.change(get('input[type="file"]', panel), { target: { files: [await makeImage()] } });
  await expect.element(sliders().master).toBeVisible();

  setSlider(sliders().sidebar, 20);
  setSlider(sliders().chat, 55);
  setSlider(sliders().panel, 90);
  expect(get(".glass-master .glass-value").textContent).toBe("Custom");
  await expect.element(button("Reset")).toBeVisible();

  for (const [width, height, theme] of [
    [1280, 800, "light"],
    [1280, 800, "dark"],
    [320, 640, "light"],
    [320, 640, "dark"],
  ] as const) {
    await themedViewport(width, height, theme);
    const popover = page.getByRole("region", { name: "Appearance" }).element();
    const box = popover.getBoundingClientRect();
    expect(box.left, `${width} ${theme}`).toBeGreaterThanOrEqual(0);
    expect(box.right, `${width} ${theme}`).toBeLessThanOrEqual(window.innerWidth);
    expect(popover.scrollWidth, `${width} ${theme}`).toBeLessThanOrEqual(popover.clientWidth + 1);
    const presetGroup = get(".glass-presets", popover);
    expect(presetGroup.scrollWidth, `${width} ${theme} presets`).toBeLessThanOrEqual(
      presetGroup.clientWidth + 1,
    );
    for (const child of popover.querySelectorAll<HTMLElement>(
      ".glass-presets, .glass-presets > button, .glass-row, .glass-label, .glass-slider, .glass-value, .glass-reset",
    )) {
      const rect = child.getBoundingClientRect();
      expect(rect.left, `${width} ${theme} ${child.className}`).toBeGreaterThanOrEqual(
        box.left - 1,
      );
      expect(rect.right, `${width} ${theme} ${child.className}`).toBeLessThanOrEqual(box.right + 1);
    }
  }
  unmount();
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
  await expect.element(sliders().master).not.toBeInTheDocument();

  vi.spyOn(indexedDB, "open").mockImplementation(() => {
    throw new DOMException("Blocked");
  });
  fireEvent.change(input, { target: { files: [await makeImage()] } });
  await expect.element(page.getByText(/Could not save wallpaper/)).toBeVisible();
  expect(image()).toBe("");
  await expect.element(sliders().master).not.toBeInTheDocument();

  await page.elementLocator(document.body).click({ position: { x: innerWidth - 5, y: 5 } });
  await expect.element(button("Appearance")).toHaveAttribute("aria-expanded", "false");
});
