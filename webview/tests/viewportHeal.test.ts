import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { suppressMotion, suppressMotionUntilPointerEnd } from "../src/ui/useExitMotion";
import { ViewportTracker, healViewport, isTextInput } from "../src/viewport/viewportHeal";

describe("ViewportTracker", () => {
  it("remembers the tallest viewport seen and flags a lasting shrink", () => {
    const t = new ViewportTracker(852);
    t.observe(852);
    expect(t.needsHeal(852, false)).toBe(false);
    // Keyboard up: shrink is expected, do not heal.
    expect(t.needsHeal(500, true)).toBe(false);
    // Keyboard down but still 59px short: the iOS standalone bug.
    expect(t.needsHeal(793, false)).toBe(true);
    // Rounding noise is not a bug.
    expect(t.needsHeal(850, false)).toBe(false);
    t.observe(900);
    expect(t.maxHeight).toBe(900);
  });
});

describe("isTextInput", () => {
  it("recognises the fields that summon the software keyboard", () => {
    expect(isTextInput(document.createElement("textarea"))).toBe(true);
    expect(isTextInput(document.createElement("input"))).toBe(true);
    const editable = document.createElement("div");
    Object.defineProperty(editable, "isContentEditable", { value: true });
    expect(isTextInput(editable)).toBe(true);
    expect(isTextInput(document.createElement("button"))).toBe(false);
    expect(isTextInput(document.body)).toBe(false);
    expect(isTextInput(null)).toBe(false);
  });
});

describe("motion suppression", () => {
  it("ref-counts overlapping holds and ignores repeated release calls", () => {
    const first = suppressMotion(document.body);
    const second = suppressMotion(document.body);
    expect(document.body.hasAttribute("data-motion-off")).toBe(true);
    first();
    first();
    expect(document.body.hasAttribute("data-motion-off")).toBe(true);
    second();
    expect(document.body.hasAttribute("data-motion-off")).toBe(false);
  });

  it("clears pointer-bound holds on matching pointerup, blur, or manual release", () => {
    const handle = document.createElement("div");
    document.body.append(handle);
    try {
      const release = suppressMotionUntilPointerEnd(handle, 7);
      expect(document.body.hasAttribute("data-motion-off")).toBe(true);
      const otherPointerUp = new Event("pointerup", { bubbles: true });
      Object.defineProperty(otherPointerUp, "pointerId", { value: 9 });
      window.dispatchEvent(otherPointerUp);
      expect(document.body.hasAttribute("data-motion-off")).toBe(true);

      const matchingPointerUp = new Event("pointerup", { bubbles: true });
      Object.defineProperty(matchingPointerUp, "pointerId", { value: 7 });
      window.dispatchEvent(matchingPointerUp);
      expect(document.body.hasAttribute("data-motion-off")).toBe(false);
      release();

      suppressMotionUntilPointerEnd(handle, 3);
      expect(document.body.hasAttribute("data-motion-off")).toBe(true);
      window.dispatchEvent(new Event("blur"));
      expect(document.body.hasAttribute("data-motion-off")).toBe(false);
    } finally {
      handle.remove();
    }
  });

  it("suppresses motion only during healViewport's display commit and cleans up on throw", () => {
    const shell = document.createElement("div");
    document.body.append(shell);
    const seen: boolean[] = [];
    Object.defineProperty(shell, "offsetHeight", {
      configurable: true,
      get() {
        seen.push(document.body.hasAttribute("data-motion-off"));
        return 800;
      },
    });
    try {
      healViewport(shell, null);
      expect(seen).toEqual([true, true]);
      expect(document.body.hasAttribute("data-motion-off")).toBe(false);

      Object.defineProperty(shell, "offsetHeight", {
        configurable: true,
        get() {
          throw new Error("layout boom");
        },
      });
      expect(() => healViewport(shell, null)).toThrow("layout boom");
      expect(document.body.hasAttribute("data-motion-off")).toBe(false);
    } finally {
      shell.remove();
    }
  });

  it("forbids document-root :has() selectors in webview CSS to prevent O(N) style recalcs", () => {
    const cssRoot = resolve(import.meta.dirname, "../src");
    const offenders: string[] = [];
    for (const rel of globSync("**/*.css", { cwd: cssRoot }).sort()) {
      const stripped = readFileSync(resolve(cssRoot, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      if (/(?:^|[\s,{;])(?::root|html|body)\s*:has\(/i.test(stripped)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
