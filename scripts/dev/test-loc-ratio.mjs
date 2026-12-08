import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import ts from "typescript";

const extensions = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".jsx"]);
const jsxExtensions = new Set([".tsx", ".jsx"]);
const generated = new Set(["dist", "node_modules"]);
const testData = new Set(["fixtures", "corpus"]);
// ECMA-262 Table 36 LineTerminator code points.
function isLineBreak(c) {
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

// ECMA-262 Table 35 WhiteSpace code points (including Unicode Space_Separator).
function isSpace(c) {
  if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0x00a0 || c === 0xfeff) return true;
  return (
    c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x202f || c === 0x205f || c === 0x3000
  );
}

export function countCodeLines(source, isJsx = false) {
  const text = typeof source === "string" ? source : source.toString("utf8");
  const n = text.length;
  if (n === 0) return 0;

  // Parse with TypeScript so regex vs division, JSX tags vs generics, JSX quote rules, and
  // nested template/JSX expressions use real grammar context rather than lexical heuristics.
  const sf = ts.createSourceFile(
    isJsx ? "file.tsx" : "file.ts",
    text,
    ts.ScriptTarget.Latest,
    false,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  // Source-ordered [start, end, isCodeLiteral] spans where `//` and `/*` are literal content
  // (`1`) or where an empty JSX `{/* ... */}` expression must not count its braces as code (`0`).
  const spans = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);

  function visit(node) {
    if (node.pos >= node.end) return;
    const k = node.kind;
    if (
      k === ts.SyntaxKind.StringLiteral ||
      k === ts.SyntaxKind.RegularExpressionLiteral ||
      k === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
      k === ts.SyntaxKind.TemplateHead
    ) {
      scanner.setTextPos(node.pos);
      scanner.scan();
      const start = scanner.getTokenStart();
      if (start < node.end) spans.push(start, node.end, 1);
      return;
    }
    if (
      k === ts.SyntaxKind.TemplateMiddle ||
      k === ts.SyntaxKind.TemplateTail ||
      k === ts.SyntaxKind.JsxText
    ) {
      spans.push(node.pos, node.end, 1);
      return;
    }
    if (k === ts.SyntaxKind.JsxExpression && !node.expression && !node.dotDotDotToken) {
      scanner.setTextPos(node.pos);
      scanner.scan();
      const start = scanner.getTokenStart();
      if (start < node.end) spans.push(start, node.end, 0);
      return;
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(sf, visit);

  let loc = 0;
  let lineHasCode = false;
  let i = 0;
  let sIdx = 0;

  if (n >= 2 && text.charCodeAt(0) === 35 && text.charCodeAt(1) === 33) {
    while (i < n && !isLineBreak(text.charCodeAt(i))) i++;
  }

  while (i < n) {
    if (sIdx < spans.length && i === spans[sIdx]) {
      const end = spans[sIdx + 1];
      const isCodeLiteral = spans[sIdx + 2] === 1;
      sIdx += 3;
      while (i < end) {
        const c = text.charCodeAt(i);
        if (isLineBreak(c)) {
          if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
          if (lineHasCode) {
            loc++;
            lineHasCode = false;
          }
        } else if (isCodeLiteral && !isSpace(c)) {
          lineHasCode = true;
        }
        i++;
      }
      continue;
    }

    const nextSpanStart = sIdx < spans.length ? spans[sIdx] : n;
    const c = text.charCodeAt(i);
    if (isLineBreak(c)) {
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      if (lineHasCode) {
        loc++;
        lineHasCode = false;
      }
      i++;
      continue;
    }
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === 47 && i + 1 < nextSpanStart) {
      const c2 = text.charCodeAt(i + 1);
      if (c2 === 47) {
        i += 2;
        while (i < nextSpanStart && !isLineBreak(text.charCodeAt(i))) i++;
        continue;
      }
      if (c2 === 42) {
        i += 2;
        while (i < nextSpanStart && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) {
          const bc = text.charCodeAt(i);
          if (isLineBreak(bc)) {
            if (bc === 13 && text.charCodeAt(i + 1) === 10) i++;
            if (lineHasCode) {
              loc++;
              lineHasCode = false;
            }
          }
          i++;
        }
        if (i < nextSpanStart) i += 2;
        continue;
      }
    }
    lineHasCode = true;
    i++;
  }

  if (lineHasCode) loc++;
  return loc;
}

function scan(repo, path, isTest) {
  const files = [];
  function walk(directory) {
    for (const entry of readdirSync(join(repo, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!generated.has(entry.name) && !(isTest && testData.has(entry.name))) walk(path);
      } else if (entry.isFile()) {
        const ext = extname(entry.name);
        if (extensions.has(ext)) {
          const source = readFileSync(join(repo, path), "utf8");
          files.push({ path, loc: countCodeLines(source, jsxExtensions.has(ext)) });
        }
      }
    }
  }
  walk(path);
  return files;
}

const total = (files) => files.reduce((sum, { loc }) => sum + loc, 0);

export function measureTestLoc(repo) {
  return ["webview", "service", "shared"].map((workspace) => {
    const shared = workspace === "shared";
    const testFiles = shared ? [] : scan(repo, workspace + "/tests", true);
    return {
      workspace,
      testFiles,
      test: total(testFiles),
      prod: total(scan(repo, shared ? workspace : workspace + "/src", false)),
    };
  });
}

export function assessTestLoc(measurements) {
  const test = measurements.reduce((sum, row) => sum + row.test, 0);
  const prod = measurements.reduce((sum, row) => sum + row.prod, 0);
  const error = prod === 0 || test >= 1.5 * prod;
  const thresholds = { webview: 1, service: 1.5 };
  const reasons = [];
  if (error) {
    reasons.push(prod === 0 ? "Total production LOC is zero" : "Total >= 1.5:1");
  } else {
    for (const row of measurements) {
      const threshold = thresholds[row.workspace];
      if (threshold !== undefined && row.test > 0 && row.test >= threshold * row.prod)
        reasons.push(`${row.workspace} >= ${threshold}:1`);
    }
  }
  if (!reasons.length) return { level: "ok", message: "" };
  const level = error ? "error" : "warn";
  const format = ({ workspace, test, prod }) =>
    `${workspace}: ${test} test LOC / ${prod} production LOC = ${prod ? (test / prod).toFixed(4) + ":1" : "undefined"}`;
  const largest = measurements
    .flatMap((row) => row.testFiles)
    .toSorted((a, b) => b.loc - a.loc || a.path.localeCompare(b.path))
    .slice(0, 5);
  return {
    level,
    message: [
      `Test LOC ratio ${level} (${reasons.join(", ")})`,
      format({ workspace: "Total", test, prod }),
      ...measurements.map(format),
      "Largest test files (up to 5):",
      ...largest.map(({ path, loc }) => `  ${loc} LOC  ${path}`),
    ].join("\n"),
  };
}
