import { expect, it } from "vitest";
import uiZen from "../../docs/UI_ZEN.md?raw";
import css from "../src/styles.css?raw";
import usageCss from "../src/usage/UsageOverview.css?raw";

function parseSheet(source: string) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(source);
  return Array.from(sheet.cssRules);
}

function* styleRules(rules: Iterable<CSSRule>): Iterable<CSSStyleRule> {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) yield rule;
    else if ("cssRules" in rule) yield* styleRules(rule.cssRules as CSSRuleList);
  }
}

const rules = parseSheet(css);
const componentRules = [...styleRules(rules)].filter((r) => !r.selectorText.startsWith(":root"));

it("defines an ordered type scale that components consume and phones enlarge", () => {
  const root = (rules: Iterable<CSSRule>) =>
    [...styleRules(rules)].find((rule) => rule.selectorText === ":root")!.style;
  const desktop = root(rules);
  const mobile = rules.find(
    (rule): rule is CSSMediaRule =>
      rule instanceof CSSMediaRule &&
      rule.conditionText === "(max-width: 768px), (max-height: 500px)",
  );
  expect(mobile).toBeDefined();
  const phone = root(mobile!.cssRules);
  let previous = [Infinity, Infinity];
  for (const name of ["--fs-name", "--fs-text", "--fs-meta", "--fs-tag"]) {
    const [base, step] = [desktop, phone].map((style) => {
      const value = style.getPropertyValue(name);
      expect(value, name).toMatch(/^\d+px$/);
      return parseFloat(value);
    });
    expect(base, name).toBeGreaterThan(0);
    expect(step, name).toBeGreaterThan(base);
    expect(base, name).toBeLessThan(previous[0]);
    expect(step, name).toBeLessThan(previous[1]);
    expect(
      componentRules.some(({ style }) => style.cssText.includes(`var(${name})`)),
      name,
    ).toBe(true);
    previous = [base, step];
  }
});

it("keeps documented control and surface selectors present in the stylesheet", () => {
  const documented = [...uiZen.matchAll(/`(\.[\w-]+(?:\s+\.[\w-]+)*)`/g)].flatMap((match) =>
    match[1].split(/\s+/),
  );
  expect(documented).toEqual(
    expect.arrayContaining([".btn-inline", ".side-panel", ".dialog", ".bp-chip"]),
  );
  const classes = new Set(
    componentRules.flatMap(({ selectorText }) => selectorText.match(/\.[\w-]+/g) ?? []),
  );
  for (const name of new Set(documented)) expect(classes.has(name), name).toBe(true);
});

it("uses semantic size tokens for Usage text except the responsive KPI figure", () => {
  const usage = [...componentRules, ...styleRules(parseSheet(usageCss))].filter(
    ({ selectorText }) => selectorText.includes(".usage-"),
  );
  const hero = ".usage-kpis .usage-card > strong";
  expect(usage.some(({ selectorText }) => selectorText === hero)).toBe(true);
  const sized = usage.filter(({ style }) => style.getPropertyValue("font-size"));
  expect(sized.length).toBeGreaterThan(1);
  for (const { selectorText, style } of sized) {
    const size = style.getPropertyValue("font-size");
    if (selectorText === hero) {
      expect(size).toBe("clamp(16px, 3vw, 25px)");
      expect(style.getPropertyValue("font-variant-numeric")).toBe("tabular-nums");
    } else expect(size, selectorText).toMatch(/^(?:inherit|var\(--fs-(?:name|text|meta|tag)\))$/);
  }
});

it("removes the inner tint only inside already-tinted subagent containers", () => {
  const background = (selector: string) =>
    componentRules
      .find((rule) =>
        rule.selectorText
          .split(",")
          .map((s) => s.trim())
          .includes(selector),
      )
      ?.style.getPropertyValue("background");
  expect(background(".subagent-item .subagent-item")).toBe("transparent");
  expect(background(".subagent-details .subagent-prompt")).toBe("transparent");
  expect(background(".ap-session")).toBe("var(--bg-primary)");
  expect(background(".ap-work")).toBe("var(--bg-secondary)");
});
