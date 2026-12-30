import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { suppressMotion } from "../src/ui/useExitMotion";
import { ViewportTracker, isTextInput } from "../src/viewport/viewportHeal";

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
