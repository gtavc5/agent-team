import { globSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Visitor, type ESTree } from "rolldown/utils";
import { parseSource } from "./source-syntax.ts";

// Dedicated icon-only button classes in webview/src. Text inside these classes
// breaks button chrome and icon-first sizing contracts.
export const ICON_ONLY_BUTTON_CLASSES = new Set([
  "icon-btn",
  "side-panel-btn",
  "rail-btn",
  "ap-icon-action",
  "ap-more",
  "btn-quote",
  "btn-aside",
  "aside-stop-btn",
  "aside-turn-more",
  "aside-expand-btn",
  "aside-collapse-btn",
  "aside-scope-jump",
  "aside-scope-add",
  "aside-scope-close",
  "ws-actions-toggle",
  "ws-group-add",
  "ws-archive-btn",
  "task-archive",
  "task-delete",
  "search-clear",
  "sidebar-debug-action",
  "attachment-chip-remove",
  "copy-btn",
  "queued-cancel",
  "bp-back",
  "bp-close",
  "bp-box",
  "bp-menu-trigger",
  "events-toggle",
  "trace-header-toggle",
  "wallpaper-clear",
  "quote-bar-close",
  "image-preview-remove",
  "quote-bundle-chip-remove",
  "voice-error-close",
  "voice-btn-pen",
  "pick-dock-icon",
  "pick-dock-done",
  "pick-tray-btn",
  "attached-picks-action",
  "attached-pick-remove",
]);

const ACTION_LINK_CLASSES = new Set([
  "fp-btn",
  "lightbox-btn",
  "sidebar-debug-action",
  "side-panel-btn",
  "panel-btn",
  "btn-inline",
  "btn-ghost",
  "btn-primary",
  "btn-secondary",
  "btn-danger",
  "icon-btn",
]);

const CONTROL_ROLES = new Set(["button", "menuitem", "treeitem", "tab"]);
const ICON_COMPONENTS = new Set(["Icon", "svg", "IntentIcon"]);
const UNCONDITIONAL_UI_GLYPHS = /[↩↪⋯‹›↳✓✔✕✖✗✘▾▸▴◂▼▲◀▶←→↑↓↗↘↖↙«»]/u;

export interface UiContractViolation {
  file: string;
  line: number;
  rule:
    "icon-class-bare-text" | "control-unicode-glyph" | "icon-button-metadata" | "icon-button-class";
  message: string;
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function jsxTagName(name: ESTree.JSXOpeningElement["name"]): string {
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXMemberExpression")
    return `${jsxTagName(name.object)}.${name.property.name}`;
  return `${name.namespace.name}:${name.name.name}`;
}

function findAttr(
  opening: ESTree.JSXOpeningElement,
  attrName: string,
): ESTree.JSXAttribute | undefined {
  for (const attr of opening.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === attrName
    ) {
      return attr;
    }
  }
  return undefined;
}

function hasNonEmptyAttr(opening: ESTree.JSXOpeningElement, attrName: string): boolean {
  const attr = findAttr(opening, attrName);
  if (!attr || !attr.value) return false;
  if (attr.value.type === "Literal") {
    return typeof attr.value.value === "string" && attr.value.value.trim().length > 0;
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const expr = attr.value.expression;
    if (expr.type === "JSXEmptyExpression") return false;
    if (expr.type === "Literal") {
      return typeof expr.value === "string" && expr.value.trim().length > 0;
    }
    if (expr.type === "Identifier" && expr.name === "undefined") return false;
    return true;
  }
  return false;
}

function stringAttrValue(opening: ESTree.JSXOpeningElement, attrName: string): string | undefined {
  const attr = findAttr(opening, attrName);
  if (!attr?.value) return undefined;
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") {
    return attr.value.value;
  }
  if (
    attr.value.type === "JSXExpressionContainer" &&
    attr.value.expression.type === "Literal" &&
    typeof attr.value.expression.value === "string"
  ) {
    return attr.value.expression.value;
  }
  return undefined;
}

function extractStringFragments(expr: ESTree.Expression | ESTree.JSXEmptyExpression): string[] {
  switch (expr.type) {
    case "Literal":
      return typeof expr.value === "string" ? [expr.value] : [];
    case "TemplateLiteral":
      return [
        ...expr.quasis.map((q) => q.value.cooked ?? q.value.raw),
        ...expr.expressions.flatMap((e) => extractStringFragments(e)),
      ];
    case "ConditionalExpression":
      return [
        ...extractStringFragments(expr.consequent),
        ...extractStringFragments(expr.alternate),
      ];
    case "LogicalExpression":
      return [...extractStringFragments(expr.left), ...extractStringFragments(expr.right)];
    case "BinaryExpression":
      return expr.operator === "+"
        ? [...extractStringFragments(expr.left), ...extractStringFragments(expr.right)]
        : [];
    case "ParenthesizedExpression":
      return extractStringFragments(expr.expression);
    default:
      return [];
  }
}

function classTokens(opening: ESTree.JSXOpeningElement): string[] {
  const attr = findAttr(opening, "className");
  if (!attr?.value) return [];
  const raw: string[] = [];
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") {
    raw.push(attr.value.value);
  } else if (attr.value.type === "JSXExpressionContainer") {
    raw.push(...extractStringFragments(attr.value.expression));
  }
  return raw
    .flatMap((chunk) => chunk.split(/\s+/))
    .map((token) => token.trim())
    .filter(Boolean);
}

interface ChildAnalysis {
  hasIcon: boolean;
  hasVisibleLabel: boolean;
  staticTexts: { text: string; offset: number }[];
}

function analyzeExpr(
  expr: ESTree.Expression | ESTree.JSXEmptyExpression,
  out: ChildAnalysis,
): void {
  switch (expr.type) {
    case "JSXEmptyExpression":
      return;
    case "Literal":
      if (typeof expr.value === "string" && expr.value.trim()) {
        out.hasVisibleLabel = true;
        out.staticTexts.push({ text: expr.value, offset: expr.start });
      } else if (typeof expr.value === "number") {
        out.hasVisibleLabel = true;
      }
      return;
    case "TemplateLiteral": {
      const joined = expr.quasis.map((q) => q.value.cooked ?? q.value.raw).join("");
      if (joined.trim()) {
        out.hasVisibleLabel = true;
        out.staticTexts.push({ text: joined, offset: expr.start });
      } else if (expr.expressions.length > 0) {
        out.hasVisibleLabel = true;
      }
      for (const sub of expr.expressions) {
        for (const fragment of extractStringFragments(sub)) {
          if (fragment.trim()) out.staticTexts.push({ text: fragment, offset: sub.start });
        }
      }
      return;
    }
    case "JSXElement":
      analyzeElement(expr, out);
      return;
    case "JSXFragment":
      for (const child of expr.children) analyzeChild(child, out);
      return;
    case "ConditionalExpression":
      analyzeExpr(expr.consequent, out);
      analyzeExpr(expr.alternate, out);
      return;
    case "LogicalExpression":
      // In `cond && <El />`, only the RHS renders; for `a || b` / `a ?? b`, either side may render.
      if (expr.operator === "&&") {
        analyzeExpr(expr.right, out);
      } else {
        analyzeExpr(expr.left, out);
        analyzeExpr(expr.right, out);
      }
      return;
    case "ParenthesizedExpression":
      analyzeExpr(expr.expression, out);
      return;
    case "BinaryExpression":
      if (expr.operator === "+") {
        analyzeExpr(expr.left, out);
        analyzeExpr(expr.right, out);
      } else {
        out.hasVisibleLabel = true;
      }
      return;
    default:
      // Any other dynamic expression (identifier, member access, call) renders non-icon content.
      out.hasVisibleLabel = true;
      return;
  }
}

function analyzeElement(el: ESTree.JSXElement, out: ChildAnalysis): void {
  const tag = jsxTagName(el.openingElement.name);
  if (ICON_COMPONENTS.has(tag)) {
    out.hasIcon = true;
    return;
  }
  // Empty decorative spans (status dots, swatches, grip bars) are not text labels.
  if (el.children.length === 0) {
    if (tag !== "span" && tag !== "i" && tag !== "div") {
      out.hasVisibleLabel = true;
    }
    return;
  }
  for (const child of el.children) analyzeChild(child, out);
}

function analyzeChild(child: ESTree.JSXChild, out: ChildAnalysis): void {
  switch (child.type) {
    case "JSXText":
      if (child.value.trim()) {
        out.hasVisibleLabel = true;
        out.staticTexts.push({ text: child.value, offset: child.start });
      }
      return;
    case "JSXExpressionContainer":
      analyzeExpr(child.expression, out);
      return;
    case "JSXElement":
      analyzeElement(child, out);
      return;
    case "JSXFragment":
      for (const grand of child.children) analyzeChild(grand, out);
      return;
    case "JSXSpreadChild":
      out.hasVisibleLabel = true;
      return;
  }
}

function findDisallowedGlyph(text: string): string | null {
  const match = UNCONDITIONAL_UI_GLYPHS.exec(text);
  if (match) return match[0];
  // Allow dimension/multiplier notation like "1920 × 1080" or "2×", reject standalone/label "×".
  const strippedTimes = text.replace(/\d+\s*×\s*\d+/gu, "").replace(/\d+×/gu, "");
  if (strippedTimes.includes("×")) return "×";
  // Allow mathematical/timezone minus like "UTC−5" or "−42", reject standalone zoom-out "−".
  if (text.trim() === "−") return "−";
  return null;
}

export function auditUiContractsSource(file: string, source: string): UiContractViolation[] {
  const violations: UiContractViolation[] = [];
  const parsed = parseSource(file, source);

  new Visitor({
    JSXElement(node) {
      const opening = node.openingElement;
      const tag = jsxTagName(opening.name);
      const classes = classTokens(opening);
      const role = stringAttrValue(opening, "role");

      const isNativeButton = tag === "button";
      const isActionLink = tag === "a" && classes.some((cls) => ACTION_LINK_CLASSES.has(cls));
      const isPanelButton = tag === "PanelButton";
      const isControl =
        isNativeButton ||
        isActionLink ||
        isPanelButton ||
        (role !== undefined && CONTROL_ROLES.has(role));

      if (!isControl) return;

      const analysis: ChildAnalysis = {
        hasIcon: false,
        hasVisibleLabel: false,
        staticTexts: [],
      };
      for (const child of node.children) analyzeChild(child, analysis);

      // 1. Bare text (or non-icon dynamic label) inside dedicated icon-only button classes.
      const iconClass = classes.find((cls) => ICON_ONLY_BUTTON_CLASSES.has(cls));
      if (iconClass && analysis.hasVisibleLabel) {
        const sample = analysis.staticTexts[0];
        violations.push({
          file,
          line: lineOf(source, sample?.offset ?? opening.start),
          rule: "icon-class-bare-text",
          message: sample
            ? `Bare text ${JSON.stringify(sample.text.trim())} inside icon-only button class "${iconClass}" — use <Icon> or a text button class`
            : `Dynamic non-icon content inside icon-only button class "${iconClass}" — use <Icon> or a text button class`,
        });
      }

      // 2. Disallowed Unicode UI glyphs inside button/control labels.
      for (const item of analysis.staticTexts) {
        const glyph = findDisallowedGlyph(item.text);
        if (glyph) {
          violations.push({
            file,
            line: lineOf(source, item.offset),
            rule: "control-unicode-glyph",
            message: `Disallowed Unicode UI glyph ${JSON.stringify(glyph)} inside <${tag}> control label — use <Icon>`,
          });
        }
      }

      // 3. Icon-only <button>, action <a>, or <PanelButton> must have both aria-label and title.
      if (
        (isNativeButton || isActionLink || isPanelButton) &&
        analysis.hasIcon &&
        !analysis.hasVisibleLabel
      ) {
        const fileAction = classes.includes("fp-btn");
        if (
          !classes.includes("icon-btn") &&
          (fileAction || (classes.includes("btn-inline") && !classes.includes("btn-quiet")))
        ) {
          violations.push({
            file,
            line: lineOf(source, opening.start),
            rule: "icon-button-class",
            message: fileAction
              ? `Icon-only <${tag}> with fp-btn needs icon-btn`
              : `Icon-only <${tag}> needs icon-btn for a glyph or btn-quiet for a compound disclosure`,
          });
        }
        const missing: string[] = [];
        if (!hasNonEmptyAttr(opening, "aria-label")) missing.push("aria-label");
        if (!hasNonEmptyAttr(opening, "title")) missing.push("title");
        if (missing.length > 0) {
          violations.push({
            file,
            line: lineOf(source, opening.start),
            rule: "icon-button-metadata",
            message: `Icon-only <${tag}> is missing ${missing.join(" and ")}`,
          });
        }
      }
    },
  }).visit(parsed.program);

  return violations;
}

export function checkUiContracts(repoRoot: string): void {
  const webviewSrc = resolve(repoRoot, "webview/src");
  const files = globSync("**/*.tsx", { cwd: webviewSrc }).sort();
  const violations: UiContractViolation[] = [];
  for (const rel of files) {
    const abs = resolve(webviewSrc, rel);
    const displayPath = relative(repoRoot, abs).replaceAll("\\", "/");
    violations.push(...auditUiContractsSource(displayPath, readFileSync(abs, "utf8")));
  }
  if (violations.length > 0) {
    const report = violations
      .map((v) => `  ${v.file}:${v.line} [${v.rule}] ${v.message}`)
      .join("\n");
    throw new Error(`UI button/icon contract violations (${violations.length}):\n${report}`);
  }
}
