import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { Visitor } from "rolldown/utils";
import { parseSource } from "./source-syntax.ts";

const extensions = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".jsx"]);
const jsxExtensions = new Set([".tsx", ".jsx"]);
const generated = new Set(["dist", "node_modules"]);
const testData = new Set(["fixtures", "corpus"]);

export function countCodeLines(source, file = "file.mts") {
  const text = typeof source === "string" ? source : source.toString("utf8");
  const { program, comments } = parseSource(file, text);
  const ignored = [...comments];
  if (program.hashbang) ignored.push(program.hashbang);
  if (jsxExtensions.has(extname(file))) {
    new Visitor({
      JSXExpressionContainer(node) {
        if (node.expression.type === "JSXEmptyExpression") ignored.push(node);
      },
    }).visit(program);
  }

  // Remove comments and empty JSX containers without collapsing line boundaries.
  const chunks = [];
  let cursor = 0;
  for (const { start, end } of ignored.sort((a, b) => a.start - b.start)) {
    if (end <= cursor) continue;
    if (start > cursor) chunks.push(text.slice(cursor, start));
    chunks.push(text.slice(Math.max(cursor, start), end).replace(/[^\r\n\u2028\u2029]/g, ""));
    cursor = end;
  }
  chunks.push(text.slice(cursor));
  return chunks
    .join("")
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .filter((line) => /\S/.test(line)).length;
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
          files.push({ path, loc: countCodeLines(source, path) });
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
