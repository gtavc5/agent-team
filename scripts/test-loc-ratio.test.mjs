import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { formatTestLocFailure, measureTestLoc } from "./test-loc-ratio.mjs";

test("scans physical code lines, including code that drives snapshot tests", () => {
  using sandbox = mkdtempDisposableSync(join(tmpdir(), "yaat-test-loc-"));
  const files = {
    "webview/src/view.tsx": "// comment\r\n\r\nexport {};\r\n",
    "webview/src/styles.css": "body {}\n",
    "webview/tests/view.test.jsx": "test();\n",
    "webview/tests/fixtures/tape.js": "fixture();\n",
    "service/src/main.mts": "export {};\n",
    "service/src/node_modules/dependency.cjs": "dep();\n",
    "service/tests/snap/replay.test.ts": "test();\n",
    "service/tests/snap/input.snap.md": "# snapshot\n",
    "service/tests/snap/replay.jsonl": "{}\n",
    "service/tests/snap/metadata.json": "{}\n",
    "service/tests/corpus/generated.ts": "fixture();\n",
    "service/tests/dist/replay.test.js": "test();\n",
  };
  for (const [file, content] of Object.entries(files)) {
    const target = join(sandbox.path, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  assert.deepEqual(measureTestLoc(sandbox.path), [
    {
      workspace: "webview",
      cap: 67,
      test: 1,
      prod: 3,
      testFiles: [{ path: "webview/tests/view.test.jsx", loc: 1 }],
    },
    {
      workspace: "service",
      cap: 105,
      test: 1,
      prod: 1,
      testFiles: [{ path: "service/tests/snap/replay.test.ts", loc: 1 }],
    },
  ]);
});

test("accepts both workspaces at or below their exact caps", () => {
  assert.equal(
    formatTestLocFailure([
      { workspace: "webview", test: 67, prod: 100, cap: 67 },
      { workspace: "service", test: 104, prod: 100, cap: 105 },
    ]),
    "",
  );
});

test("reports each violation with exact totals and its five biggest files in stable order", () => {
  const testFiles = ["f", "b", "e", "c", "d", "a"].map((name) => ({
    path: `webview/tests/${name}.ts`,
    loc: name === "a" ? 18 : 10,
  }));
  assert.equal(
    formatTestLocFailure([
      { workspace: "webview", test: 68, prod: 100, cap: 67, testFiles },
      {
        workspace: "service",
        test: 106,
        prod: 100,
        cap: 105,
        testFiles: [{ path: "service/tests/a.mjs", loc: 106 }],
      },
    ]),
    [
      "Test-to-production code LOC ratio guard failed:",
      "webview: 68 test LOC / 100 production LOC = 0.680000:1; cap 0.67:1",
      "Largest test files (up to 5):",
      "  18 LOC  webview/tests/a.ts",
      "  10 LOC  webview/tests/b.ts",
      "  10 LOC  webview/tests/c.ts",
      "  10 LOC  webview/tests/d.ts",
      "  10 LOC  webview/tests/e.ts",
      "service: 106 test LOC / 100 production LOC = 1.060000:1; cap 1.05:1",
      "Largest test files (up to 5):",
      "  106 LOC  service/tests/a.mjs",
      "This cap is an intentional engineering design constraint. Do not silently raise it or exclude real tests.",
      "Redesign the tests, consolidate duplicate harnesses, or remove low-signal permutations instead.",
    ].join("\n"),
  );
});

test("fails closed when the production denominator is zero", () => {
  const failure = formatTestLocFailure([
    { workspace: "service", test: 0, prod: 0, cap: 105, testFiles: [] },
  ]);
  assert.match(failure, /0 test LOC \/ 0 production LOC = undefined .*; cap 1\.05:1/);
});
