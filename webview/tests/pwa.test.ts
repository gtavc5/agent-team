// @vitest-environment node
/// <reference types="vite/client" />
import { describe, it, expect } from "vitest";
import manifestRaw from "../public/manifest.webmanifest?raw";

// The install-to-home-screen path is all static metadata; keep it from
// silently regressing.
const icons = import.meta.glob("../public/icons/*.png");

describe("PWA metadata", () => {
  it("ships a standalone manifest with relative paths and both icons", () => {
    const manifest = JSON.parse(manifestRaw) as {
      display: string;
      start_url: string;
      scope: string;
      icons: Array<{ src: string; sizes: string }>;
    };
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("./");
    expect(manifest.scope).toBe("./");
    expect(new Set(manifest.icons.map((icon) => icon.sizes))).toEqual(
      new Set(["192x192", "512x512"]),
    );
    const shipped = Object.keys(icons).map((k) => k.replace("../public/", ""));
    for (const icon of manifest.icons) expect(shipped).toContain(icon.src);
    expect(shipped).toContain("icons/apple-touch-icon.png");
  });
});
