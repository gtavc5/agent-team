import { readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";

const extensions = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".jsx"]);
const generated = new Set(["dist", "node_modules"]);
const testData = new Set(["fixtures", "corpus"]);
const caps = { webview: 67, service: 105 };

function scan(repo, path, isTest) {
  const files = [];
  function walk(directory) {
    for (const entry of readdirSync(join(repo, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!generated.has(entry.name) && !(isTest && testData.has(entry.name))) walk(path);
      } else if (entry.isFile() && extensions.has(extname(entry.name))) {
        // Use the audit's physical LOC metric: count LF bytes, including comments and blanks.
        const source = readFileSync(join(repo, path));
        let loc = 0;
        for (let i = 0; i < source.length; i++) if (source[i] === 10) loc++;
        files.push({ path, loc });
      }
    }
  }
  walk(path);
  return files;
}

const total = (files) => files.reduce((sum, { loc }) => sum + loc, 0);

export function measureTestLoc(repo) {
  return Object.entries(caps).map(([workspace, cap]) => {
    const testFiles = scan(repo, `${workspace}/tests`, true);
    return {
      workspace,
      cap,
      testFiles,
      test: total(testFiles),
      prod: total(scan(repo, `${workspace}/src`, false)),
    };
  });
}

export function formatTestLocFailure(measurements) {
  const failures = measurements.filter(
    ({ test, prod, cap }) => prod === 0 || test * 100 > prod * cap,
  );
  if (!failures.length) return "";
  const details = failures.map(({ workspace, test, prod, cap, testFiles }) => {
    const ratio = prod ? `${(test / prod).toFixed(6)}:1` : "undefined (no production LOC)";
    const largest = testFiles
      .toSorted((a, b) => b.loc - a.loc || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .slice(0, 5)
      .map(({ path, loc }) => `  ${loc} LOC  ${path}`);
    return [
      `${workspace}: ${test} test LOC / ${prod} production LOC = ${ratio}; cap ${(cap / 100).toFixed(2)}:1`,
      "Largest test files (up to 5):",
      ...largest,
    ].join("\n");
  });
  return [
    "Test-to-production code LOC ratio guard failed:",
    ...details,
    "This cap is an intentional engineering design constraint. Do not silently raise it or exclude real tests.",
    "Redesign the tests, consolidate duplicate harnesses, or remove low-signal permutations instead.",
  ].join("\n");
}
